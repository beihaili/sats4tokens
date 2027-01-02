import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net, { type Socket } from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import { signed, type Params } from './epay.ts';
import {
  Ledger, checkSubmit, isLoopbackIp, isSafeNotifyUrl, makeOrder, makeKeyOrder, makeTopupOrder, findKeyOrder, openTopups, topupBlocked, pendingMoney, moneyLabel, satsFor,
  parseBonusTiers, creditOf,
  notifyParams, dueForNotify, notifyBackoffMs, type Order,
} from './ledger.ts';
import { isProdEnv, merchantsFromEnv, submitMerchant, merchantKey, relayCheckout, relayRails } from './merchants.ts';
import { Gateway, QuoteRateLimitError, loadSeed } from './gateway.ts';
import { btcPrice, fiat, usdPerFiat, accountRate } from './price.ts';
import { tiers, bonuses, enabledCurrencies, accountPrincipal } from './shop-pricing.ts';
import { KeyShop, PoolContendedError } from './keyshop.ts';
import { Network } from './upstreams.ts';
import { AutoTopups, checkNwc, checkSettings, openAutoOrder, publicAuto, type AutoTopup } from './autotopup.ts';
import { isPrivateOrReservedIp, payInvoice, walletInfo } from './nwc.ts';
import { compare } from './compare.ts';
import { loadCanonicalCatalog } from './catalog.ts';
import {
  renderBuyCompareFallback,
  renderBuyModelsFallbackTable,
  renderCalculatorRowsFallback,
  renderDataPackageJson,
  renderPricingCsv,
  renderPricingFallbackFragment,
  renderPricingJson,
  renderPricingPageHtml,
} from './pricing-geo.ts';
import { Funnel, cleanRef } from './funnel.ts';
import { bitcoinFromEnv, recordBitcoin, type BitcoinWallet } from './bitcoin.ts';
import { railsFromEnv } from './chain.ts';
import { StableWatcher, publicStable, quoteStable } from './stable.ts';
import { ProofDesk, Esplora, ClaimError, proofFromEnv } from './btcproof.ts';
import { FreeDesk, VisitorCounts, freeFromEnv, trimMessages, freeError } from './free.ts';
import {
  PresenceStore,
  MAX_PRESENCE_PAYLOAD_BYTES,
  isAllowedPresenceOrigin,
  sanitizeVisitorId,
} from './presence.ts';

export type GatewayLike = Pick<
  Gateway,
  | 'mintUrl'
  | 'mintReady'
  | 'mintError'
  | 'balance'
  | 'watch'
  | 'serial'
  | 'ensureQuote'
  | 'payWithToken'
  | 'withdrawAsToken'
  | 'checkSoon'
  | 'tick'
> & {
  close?: () => void;
};

export type ShopLike = Pick<
  KeyShop,
  | 'url'
  | 'pool'
  | 'balance'
  | 'models'
  | 'usage'
  | 'createKey'
  | 'topUp'
  | 'remaining'
  | 'freeToken'
  | 'resetFreeToken'
  | 'recentCalls'
>;

export interface GatewayServerIntervals {
  gwTickMs?: number;
  notifyMs?: number;
  bitcoinScanMs?: number;
  stableTickMs?: number;
  autoTopupMs?: number;
  funnelFlushMs?: number;
  poolCheckMs?: number;
}

export type NotifyLookupFn = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<Array<{ address: string; family?: number }>>;

export interface PinnedNotifyTarget {
  url: URL;
  host: string;
  address: string;
  family: 4 | 6;
  addresses: Array<{ address: string; family: 4 | 6 }>;
  servername?: string;
  allowLoopback?: boolean;
}

export { isProdEnv };

export interface GatewayServerOptions {
  env?: NodeJS.ProcessEnv;
  ledger?: Ledger;
  gateway?: GatewayLike;
  shop?: ShopLike | null;
  bitcoin?: BitcoinWallet | null;
  btcPrice?: (currency?: string) => Promise<number>;
  usdPerFiat?: (f?: string) => Promise<number>;
  accountRate?: (currency: string) => Promise<number>;
  intervals?: GatewayServerIntervals;
  closeGraceMs?: number;
  webRoot?: string;
  /** Local-test opt-in: permit loopback (127.x / ::1 / localhost) merchant notify_url callbacks. Default false. */
  allowLoopbackNotify?: boolean;
  /** Optional DNS lookup override for merchant notify_url SSRF validation (default: dns.promises.lookup). */
  notifyLookup?: NotifyLookupFn;
}

export interface GatewayServer {
  server: http.Server;
  ledger: Ledger;
  gateway: GatewayLike;
  listen: (port?: number, host?: string) => Promise<{ port: number; url: string }>;
  close: () => Promise<void>;
  flush: () => void;
  startupBanner: (port: number) => string;
}

export type JsonBodyResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; status: 400 | 413; error: string };

type ShopOrderResult =
  | { kind: 'created'; order: Order }
  | { kind: 'reused'; order: Order }
  | { kind: 'capped'; open: number }
  | { kind: 'unavailable'; error: string };

class BodyTooLargeError extends Error {
  constructor() {
    super('body too large');
  }
}

class BodyTimeoutError extends Error {
  constructor() {
    super('request body timeout');
  }
}

class ShutdownAbortError extends Error {
  constructor() {
    super('server shutting down');
  }
}

class ClientAbortedError extends Error {
  constructor() {
    super('request aborted');
  }
}

export interface ReadBodyOptions {
  signal?: AbortSignal;
  shutdownSignal?: AbortSignal;
  timeoutMs?: number;
}

const MAX_BODY_BYTES = 64 * 1024;
export const MAX_UPSTREAM_ERROR_BYTES = 16 * 1024;
const BODY_TIMEOUT_MS = 10_000;
const CLOSE_GRACE_MS = 250;
const DRAIN_413_MS = 200;
const MAX_OPEN_TOPUPS = 3;
const DEFAULT_MAX_OPEN_NEW_KEYS = 3;
const MAX_TRACKED_BUY_IPS = 10_000;
const DEFAULT_QUOTE_RATE_PER_MIN = 6;
const QUOTE_RATE_WINDOW_MS = 60_000;
const MAX_TRACKED_QUOTE_IPS = 10_000;
const AUTO_AMOUNTS = ['1', '2', '5', '10'];
const WEB_ROOT = path.resolve(import.meta.dirname, '..', 'web');
const WEB_ROOT_REAL = fs.existsSync(WEB_ROOT) ? fs.realpathSync(WEB_ROOT) : WEB_ROOT;

function isClientAbortError(e: unknown, req?: http.IncomingMessage, res?: http.ServerResponse): boolean {
  if (e instanceof ClientAbortedError) return true;
  if (!e || typeof e !== 'object') return false;
  const err = e as NodeJS.ErrnoException;
  if (err.message === 'aborted' && err.code === 'ECONNRESET') return true;
  if (req?.destroyed || res?.destroyed) {
    return err.code === 'ECONNRESET' || err.code === 'EPIPE' || err.code === 'ERR_STREAM_PREMATURE_CLOSE';
  }
  return false;
}

function raceAbort<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) {
    p.catch(() => {});
    return Promise.reject(new ClientAbortedError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new ClientAbortedError());
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

async function readBody(req: AsyncIterable<string | Uint8Array>, opts?: ReadBodyOptions): Promise<string> {
  if (opts?.shutdownSignal?.aborted) throw new ShutdownAbortError();
  if (opts?.signal?.aborted) throw new ClientAbortedError();
  const clHeader = (req as Partial<http.IncomingMessage>).headers?.['content-length'];
  if (clHeader !== undefined) {
    const raw = Array.isArray(clHeader) ? clHeader[0] : clHeader;
    const declared = Number(raw);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw new BodyTooLargeError();
  }
  if (typeof (req as Partial<http.IncomingMessage>).on === 'function') {
    const stream = req as http.IncomingMessage;
    if (stream.readableEnded) return '';
    if (stream.destroyed && !stream.complete) throw new ClientAbortedError();
    return new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;
      const finish = (err?: unknown, value?: string) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        stream.off('data', onData);
        stream.off('end', onEnd);
        stream.off('error', onError);
        stream.off('aborted', onAborted);
        stream.off('close', onClose);
        opts?.signal?.removeEventListener('abort', onSignalAbort);
        opts?.shutdownSignal?.removeEventListener('abort', onShutdownAbort);
        if (err !== undefined) reject(err);
        else resolve(value ?? '');
      };
      const onData = (chunk: string | Uint8Array) => {
        const buf = typeof chunk === 'string'
          ? Buffer.from(chunk)
          : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        total += buf.length;
        if (total > MAX_BODY_BYTES) {
          finish(new BodyTooLargeError());
          return;
        }
        chunks.push(buf);
      };
      const onEnd = () => finish(undefined, Buffer.concat(chunks, total).toString('utf8'));
      const onError = (e: Error) => finish(e);
      const onAborted = () => finish(new ClientAbortedError());
      const onClose = () => {
        if (!settled && !stream.readableEnded && !stream.complete) finish(new ClientAbortedError());
      };
      const onSignalAbort = () => finish(new ClientAbortedError());
      const onShutdownAbort = () => finish(new ShutdownAbortError());

      const timeoutMs = opts?.timeoutMs ?? BODY_TIMEOUT_MS;
      const timer = timeoutMs > 0 ? setTimeout(() => finish(new BodyTimeoutError()), timeoutMs) : undefined;

      stream.on('data', onData);
      stream.on('end', onEnd);
      stream.on('error', onError);
      stream.on('aborted', onAborted);
      stream.on('close', onClose);
      opts?.signal?.addEventListener('abort', onSignalAbort, { once: true });
      opts?.shutdownSignal?.addEventListener('abort', onShutdownAbort, { once: true });
    });
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    if (opts?.shutdownSignal?.aborted) throw new ShutdownAbortError();
    if (opts?.signal?.aborted) throw new ClientAbortedError();
    const buf = typeof chunk === 'string'
      ? Buffer.from(chunk)
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new BodyTooLargeError();
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

export async function parseJsonBody(req: AsyncIterable<string | Uint8Array>, opts?: ReadBodyOptions): Promise<JsonBodyResult> {
  let raw: string;
  try {
    raw = await readBody(req, opts);
  } catch (e) {
    if (e instanceof BodyTooLargeError) return { ok: false, status: 413, error: e.message };
    throw e;
  }
  if (raw === '') return { ok: true, value: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, status: 400, error: 'bad JSON' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: 'JSON body must be an object' };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

async function epayParams(req: http.IncomingMessage, url: URL, opts?: ReadBodyOptions): Promise<Params> {
  const src = req.method === 'POST' ? new URLSearchParams(await readBody(req, opts)) : url.searchParams;
  return Object.fromEntries(src.entries());
}

function within<T>(ms: number, p: Promise<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
    timer.unref();
  });
  return Promise.race([p, timeout])
    .catch(() => undefined)
    .finally(() => clearTimeout(timer));
}

const BASE_SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
};

function originIfAllowed(raw: string | undefined, requireHttpsOrLoopback = false): string | undefined {
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return undefined;
    if (requireHttpsOrLoopback && u.protocol !== 'https:' && u.hostname !== '127.0.0.1' && u.hostname !== 'localhost' && u.hostname !== '[::1]') {
      return undefined;
    }
    return u.origin;
  } catch {
    return undefined;
  }
}

function buildCsp(connectOrigins: Iterable<string>): string {
  const connect = ["'self'", ...new Set(connectOrigins)].join(' ');
  return `default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src ${connect}; base-uri 'none'; frame-ancestors 'none'`;
}

const DEFAULT_SECURITY_HEADERS: Record<string, string> = {
  ...BASE_SECURITY_HEADERS,
  'content-security-policy': buildCsp([]),
};
const CORS_OPEN_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, OPTIONS',
  'access-control-allow-headers': 'Content-Type',
};

/**
 * Sliding-window per-key rate limiter with deterministic LRU eviction.
 * Map insertion order tracks recency (head = least-recently-used, tail = most-recently-used):
 * every active hit (allowed or capped) promotes the key to the MRU tail so active abusers
 * are never evicted ahead of expired or idle entries when `maxTracked` is reached.
 */
export function takeQuoteRateSlot(
  hits: Map<string, number[]>,
  key: string,
  now: number,
  limit: number,
  windowMs = QUOTE_RATE_WINDOW_MS,
  maxTracked = MAX_TRACKED_QUOTE_IPS,
): boolean {
  const cutoff = now - windowMs;
  const prev = hits.get(key);
  const recent = prev ? prev.filter((ts) => ts > cutoff) : [];
  if (recent.length >= limit) {
    if (recent.length > 0) {
      // Keep active capped key at the MRU tail so table pressure evicts idle keys first.
      hits.delete(key);
      hits.set(key, recent);
    } else if (prev !== undefined) {
      hits.delete(key);
    }
    return false;
  }
  if (prev !== undefined) {
    // Move existing key to MRU tail on refresh.
    hits.delete(key);
  } else if (hits.size >= maxTracked) {
    // 1. Sweep all fully expired buckets first.
    for (const [k, timestamps] of hits) {
      if (!timestamps.some((ts) => ts > cutoff)) hits.delete(k);
    }
    // 2. If still at/over capacity, deterministically evict oldest/LRU keys from Map head.
    while (hits.size >= maxTracked) {
      const lruKey = hits.keys().next().value;
      if (lruKey === undefined) break;
      hits.delete(lruKey);
    }
  }
  recent.push(now);
  if (maxTracked > 0) hits.set(key, recent);
  return true;
}

function visitorIp(req: http.IncomingMessage, trustProxy = false): string {
  if (trustProxy) {
    const cf = String(req.headers['cf-connecting-ip'] ?? '').trim();
    if (cf) return cf;
    const fwd = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim();
    if (fwd) return fwd;
  }
  return req.socket.remoteAddress || '?';
}

/** Read at most `maxBytes` UTF-8 bytes from an upstream Response body and cancel any remainder to prevent OOM. */
export async function readBoundedText(r: Response, maxBytes = MAX_UPSTREAM_ERROR_BYTES): Promise<string> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError('readBoundedText: maxBytes must be a positive safe integer');
  }
  if (!r.body) {
    const raw = await r.text();
    const boundedRaw = raw.length > maxBytes ? raw.slice(0, maxBytes) : raw;
    const buf = Buffer.from(boundedRaw, 'utf8');
    return (buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf).toString('utf8');
  }
  const reader = r.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (value.byteLength >= remaining) {
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

/**
 * Resolve and validate a merchant notify_url hostname via DNS, rejecting any loopback/private/link-local/
 * CGNAT/multicast/reserved A or AAAA record, and return a pinned target so the subsequent connect cannot
 * rebind DNS to an internal address.
 */
export async function resolveSafeNotifyTarget(
  rawUrl: string,
  opts?: { allowLoopback?: boolean; lookup?: NotifyLookupFn },
): Promise<PinnedNotifyTarget> {
  const allowLoopback = opts?.allowLoopback === true;
  if (!isSafeNotifyUrl(rawUrl, { allowLoopback })) {
    throw new Error('Refusing unsafe notify_url host');
  }
  const u = new URL(rawUrl);
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  const ipVer = net.isIP(host);
  if (ipVer === 4 || ipVer === 6) {
    if (allowLoopback && isLoopbackIp(host)) {
      return { url: u, host, address: host, family: ipVer, addresses: [{ address: host, family: ipVer }], allowLoopback: true };
    }
    if (isPrivateOrReservedIp(host)) {
      throw new Error('Refusing unsafe notify_url host');
    }
    return { url: u, host, address: host, family: ipVer, addresses: [{ address: host, family: ipVer }] };
  }

  const lookupFn: NotifyLookupFn = opts?.lookup ?? ((h, o) => dns.lookup(h, o));
  const records = await lookupFn(host, { all: true, verbatim: true });
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('Refusing notify_url: DNS lookup returned no addresses');
  }

  const allowLoopbackThisHost = allowLoopback && host === 'localhost';
  const validated: Array<{ address: string; family: 4 | 6 }> = [];
  for (const rec of records) {
    const addr = typeof rec?.address === 'string' ? rec.address.trim().toLowerCase().replace(/^\[|\]$/g, '') : '';
    const fam = net.isIP(addr);
    if (fam !== 4 && fam !== 6) {
      throw new Error('Refusing unsafe notify_url resolved address');
    }
    if (allowLoopbackThisHost) {
      if (!isLoopbackIp(addr)) {
        throw new Error('Refusing unsafe notify_url resolved address');
      }
    } else if (isPrivateOrReservedIp(addr)) {
      throw new Error('Refusing unsafe notify_url resolved address');
    }
    validated.push({ address: addr, family: fam });
  }

  return {
    url: u,
    host,
    address: validated[0].address,
    family: validated[0].family,
    addresses: validated,
    servername: host,
    ...(allowLoopbackThisHost ? { allowLoopback: true } : {}),
  };
}

/** Build pinned http/https request options whose custom `lookup` returns ONLY the pre-validated IP(s). */
export function buildPinnedNotifyRequestOptions(
  target: PinnedNotifyTarget,
  opts?: { signal?: AbortSignal },
): https.RequestOptions {
  if (target.url.protocol !== 'http:' && target.url.protocol !== 'https:') {
    throw new Error('Refusing unsafe notify_url protocol');
  }
  if (!Array.isArray(target.addresses) || target.addresses.length === 0) {
    throw new Error('Refusing notify_url without pre-validated address');
  }
  const allowLoopback = target.allowLoopback === true;
  const pinnedAddresses = target.addresses.map((a) => {
    const addr = typeof a?.address === 'string' ? a.address.trim().toLowerCase().replace(/^\[|\]$/g, '') : '';
    const fam = net.isIP(addr);
    if (fam !== 4 && fam !== 6) throw new Error('Refusing invalid pinned notify address');
    if (allowLoopback ? (!isLoopbackIp(addr) && isPrivateOrReservedIp(addr)) : isPrivateOrReservedIp(addr)) {
      throw new Error('Refusing unsafe pinned notify address');
    }
    return { address: addr, family: fam as 4 | 6 };
  });

  const pinnedLookup: NonNullable<http.RequestOptions['lookup']> = (_hostname, lookupOpts, cb) => {
    if (typeof lookupOpts === 'function') {
      (lookupOpts as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
        null,
        pinnedAddresses[0].address,
        pinnedAddresses[0].family,
      );
      return;
    }
    const optsObj = typeof lookupOpts === 'object' && lookupOpts !== null ? lookupOpts : undefined;
    const reqFamily = typeof lookupOpts === 'number' ? lookupOpts : optsObj?.family;
    const candidates =
      reqFamily === 4 || reqFamily === 6
        ? pinnedAddresses.filter((a) => a.family === reqFamily)
        : pinnedAddresses;
    if (candidates.length === 0) {
      const err = Object.assign(new Error(`No pre-validated IPv${reqFamily} address for notify host`), {
        code: 'ENOTFOUND',
      }) as NodeJS.ErrnoException;
      (cb as (err: NodeJS.ErrnoException | null, address?: unknown, family?: number) => void)(err);
      return;
    }
    if (optsObj?.all) {
      (cb as (err: NodeJS.ErrnoException | null, addresses: Array<{ address: string; family: number }>) => void)(
        null,
        candidates.map((a) => ({ address: a.address, family: a.family })),
      );
      return;
    }
    (cb as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
      null,
      candidates[0].address,
      candidates[0].family,
    );
  };

  const isHttps = target.url.protocol === 'https:';
  const port = target.url.port ? Number(target.url.port) : (isHttps ? 443 : 80);
  const reqOpts: https.RequestOptions = {
    protocol: target.url.protocol,
    hostname: target.host,
    port,
    path: target.url.pathname + target.url.search,
    method: 'GET',
    headers: { host: target.url.host },
    agent: false,
    lookup: pinnedLookup,
    ...(opts?.signal ? { signal: opts.signal } : {}),
    ...(isHttps && target.servername ? { servername: target.servername } : {}),
  };
  return reqOpts;
}

/**
 * Send an outbound merchant notify GET pinned to the pre-validated IP(s), with TLS SNI preserved,
 * HTTP redirects strictly rejected, response body bounded to `maxBytes`, and timeout enforced.
 */
export async function sendPinnedNotifyRequest(
  target: PinnedNotifyTarget,
  opts?: { maxBytes?: number; timeoutMs?: number },
): Promise<{ status: number; body: string }> {
  const maxBytes = opts?.maxBytes ?? MAX_UPSTREAM_ERROR_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError('sendPinnedNotifyRequest: maxBytes must be a positive safe integer');
  }
  const timeoutMs = opts?.timeoutMs ?? 10_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('sendPinnedNotifyRequest: timeoutMs must be a positive safe integer');
  }

  const ac = new AbortController();
  const reqOpts = buildPinnedNotifyRequestOptions(target, { signal: ac.signal });
  const transport = target.url.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    let settled = false;
    let req: http.ClientRequest | undefined;
    const timer = setTimeout(() => {
      fail(new Error('notify request timeout'));
      ac.abort();
      req?.destroy();
    }, timeoutMs);
    timer.unref?.();

    const cleanup = () => {
      clearTimeout(timer);
    };
    const finish = (resVal: { status: number; body: string }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(resVal);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    req = transport.request(reqOpts, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        fail(new Error(`Refusing HTTP redirect (${status})`));
        res.destroy();
        req?.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (chunk: Buffer | string) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (buf.length === 0) return;
        const remaining = maxBytes - total;
        if (buf.length >= remaining) {
          if (remaining > 0) {
            chunks.push(buf.subarray(0, remaining));
            total += remaining;
          }
          finish({ status, body: Buffer.concat(chunks, total).toString('utf8') });
          res.destroy();
          req?.destroy();
          return;
        }
        chunks.push(buf);
        total += buf.length;
      });
      res.on('end', () => {
        finish({ status, body: Buffer.concat(chunks, total).toString('utf8') });
      });
      res.on('aborted', () => {
        fail(new Error('notify response aborted'));
      });
      res.on('close', () => {
        if (!settled && !res.complete) {
          fail(new Error('notify response closed prematurely'));
        }
      });
      res.on('error', (err) => {
        fail(err);
      });
    });
    req.on('error', (err) => {
      fail(err);
    });
    req.end();
  });
}

const LOG_SECRET_RULES: Array<[RegExp, string]> = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, '$1 [REDACTED]'],
  [/\bsk-[A-Za-z0-9._-]{4,}/g, '[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g, '[REDACTED]'],
  [/\b(?:cashu[AB][A-Za-z0-9_-]{8,}|nostr\+?walletconnect:\/\/\S+)/gi, '[REDACTED]'],
  [/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|password|passwd|token|sign|key)\b(["']?\s*[:=]\s*["']?)([^"'\s&,;}{]+)/gi, '$1$2[REDACTED]'],
];

/** Redact credentials/tokens and strip control characters before logging an upstream error snippet. */
export function sanitizeLogSnippet(raw: string, maxChars = 80): string {
  let clean = raw;
  for (const [re, replacement] of LOG_SECRET_RULES) {
    clean = clean.replace(re, replacement);
  }
  clean = clean.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim();
  return clean.slice(0, maxChars);
}

/**
 * Resolve and validate MINT_URL.
 * In production (`NODE_ENV` matching `production`, `prod`, or `live`, case-insensitive), requires an explicit
 * `https://` URL and refuses `testnut.cashu.space` unless `ALLOW_TESTNUT_IN_PROD=1` is set for staging.
 */
export function resolveMintUrl(env: NodeJS.ProcessEnv): string {
  const isProduction = isProdEnv(env);
  const rawMintUrl = (env.MINT_URL ?? '').trim();
  const allowTestnutInProd = env.ALLOW_TESTNUT_IN_PROD === '1';
  if (isProduction) {
    if (!rawMintUrl) {
      if (!allowTestnutInProd) {
        throw new Error('MINT_URL is required in production (refusing default testnut.cashu.space; set ALLOW_TESTNUT_IN_PROD=1 for staging)');
      }
    } else {
      let parsedMint: URL;
      try {
        parsedMint = new URL(rawMintUrl);
      } catch {
        throw new Error('MINT_URL must be a valid https:// URL in production');
      }
      if (parsedMint.protocol !== 'https:') {
        throw new Error('MINT_URL must use https:// in production');
      }
      const mintHost = parsedMint.hostname.toLowerCase().replace(/\.+$/, '');
      const isTestnut = mintHost === 'testnut.cashu.space' || mintHost.endsWith('.testnut.cashu.space');
      if (isTestnut && !allowTestnutInProd) {
        throw new Error('MINT_URL must not point to testnut.cashu.space in production (set ALLOW_TESTNUT_IN_PROD=1 for staging)');
      }
    }
  }
  return rawMintUrl || 'https://testnut.cashu.space';
}

export async function createGatewayServer(options: GatewayServerOptions = {}): Promise<GatewayServer> {
  const env = options.env ?? process.env;
  const closeGraceMs = options.closeGraceMs ?? CLOSE_GRACE_MS;
  const allowLoopbackNotify = options.allowLoopbackNotify === true;
  const notifyLookup = options.notifyLookup;
  const PORT = Number(env.PORT ?? 8090);
  const PID = env.EPAY_PID ?? '1001';
  const KEY = env.EPAY_KEY ?? '';
  if (!KEY.trim()) throw new Error('EPAY_KEY is required (the same merchant key you put into new-api)');

  const DATA_DIR = env.DATA_DIR ?? 'data';
  const TTL_MS = Number(env.ORDER_TTL_MIN ?? 30) * 60_000;
  const ENABLED_CURRENCIES = enabledCurrencies(env);
  const TRUST_PROXY = env.TRUST_PROXY === '1';
  const CHECKOUT_TAB = env.CHECKOUT_TAB === 'cashu' ? 'cashu'
    : env.CHECKOUT_TAB === 'stable' ? 'stable'
    : env.CHECKOUT_TAB === 'ln' ? 'ln'
    : 'stable';
  const SUPPORT_URL = /^https:\/\/[^\s"'<>]+$/.test(env.SUPPORT_URL ?? '') ? env.SUPPORT_URL! : '';
  const TOKEN_OVER_HTTP = env.WITHDRAW_TOKEN_OVER_HTTP === '1';
  const IS_PRODUCTION = isProdEnv(env);
  const hasAdminKeyEnv = env.ADMIN_KEY !== undefined && env.ADMIN_KEY.length > 0;
  const rawAdminKey = (env.ADMIN_KEY ?? '').trim();
  if (hasAdminKeyEnv && !rawAdminKey) {
    throw new Error('ADMIN_KEY must not be whitespace-only');
  }
  if (IS_PRODUCTION && !rawAdminKey) {
    throw new Error('ADMIN_KEY is required in production (must not fall back to EPAY_KEY)');
  }
  if (rawAdminKey && (KEY === rawAdminKey || KEY.trim() === rawAdminKey)) {
    throw new Error('ADMIN_KEY must be distinct from EPAY_KEY and merchant keys');
  }
  const MERCHANTS = merchantsFromEnv(env);
  if (rawAdminKey && [...MERCHANTS.values()].some((m) => m.key === rawAdminKey || m.key.trim() === rawAdminKey)) {
    throw new Error('ADMIN_KEY must be distinct from EPAY_KEY and merchant keys');
  }
  const MINT_URL = resolveMintUrl(env);
  const ADMIN_KEY = rawAdminKey;
  const ADMIN_KEY_HASH = ADMIN_KEY ? crypto.createHash('sha256').update(ADMIN_KEY).digest() : undefined;
  const legacyBonus = parseBonusTiers(env.KEY_BONUS);
  const POOL_RESERVE = Number(env.POOL_RESERVE ?? 10);
  const POOL_ALERT = Number(env.POOL_ALERT ?? 30);
  const rawMaxOpenNewKeys = Number(env.MAX_OPEN_NEW_KEYS ?? DEFAULT_MAX_OPEN_NEW_KEYS);
  const MAX_OPEN_NEW_KEYS = Number.isInteger(rawMaxOpenNewKeys) && rawMaxOpenNewKeys > 0 ? rawMaxOpenNewKeys : DEFAULT_MAX_OPEN_NEW_KEYS;
  const rawQuoteRatePerMin = Number(env.QUOTE_RATE_PER_MIN ?? DEFAULT_QUOTE_RATE_PER_MIN);
  const QUOTE_RATE_PER_MIN = Number.isInteger(rawQuoteRatePerMin) && rawQuoteRatePerMin > 0 ? rawQuoteRatePerMin : DEFAULT_QUOTE_RATE_PER_MIN;
  const buyIpSecret = crypto.randomBytes(32);
  const openNewKeysByIp = new Map<string, string[]>();
  const quoteHitsByIp = new Map<string, number[]>();
  const webRoot = path.resolve(options.webRoot ?? WEB_ROOT);
  const webRootReal = fs.existsSync(webRoot) ? fs.realpathSync(webRoot) : webRoot;
  const AUTO_EVERY_MS = Number(env.AUTO_TOPUP_EVERY_S ?? 60) * 1000;
  const STABLE_LATE_MS = Number(env.STABLE_LATE_HOURS || 24) * 3600_000;

  const baseFiat = () => fiat(env);
  const getBtcPrice = options.btcPrice ?? ((currency?: string) => btcPrice(currency, env));
  const getUsdPerFiat = options.usdPerFiat ?? ((f?: string) => usdPerFiat(f, env));
  const getAccountRate = options.accountRate ?? ((currency: string) => accountRate(currency, env, getUsdPerFiat));

  const shop = options.shop !== undefined ? (options.shop ?? undefined) : KeyShop.fromEnv(env);
  const network = Network.fromEnv(shop, env);
  const bitcoin = options.bitcoin !== undefined ? (options.bitcoin ?? undefined) : bitcoinFromEnv(env);
  const RAILS = railsFromEnv(env);
  const ledger = options.ledger ?? new Ledger(path.join(DATA_DIR, 'ledger.json'));
  const ownsLedgerLock = !ledger.isLocked();
  if (ownsLedgerLock) ledger.acquireLock();
  let gw: GatewayLike;
  let funnel: Funnel;
  let FREE: ReturnType<typeof freeFromEnv>;
  let freeDesk: FreeDesk | undefined;
  let visitors: VisitorCounts | undefined;
  let PROOF: ReturnType<typeof proofFromEnv>;
  try {
    FREE = freeFromEnv(env);
    freeDesk = shop && FREE ? new FreeDesk(FREE, shop, () => (ledger.data.free ??= {}), () => ledger.save()) : undefined;
    visitors = FREE ? new VisitorCounts(FREE.perDay) : undefined;
    const MINT_ALLOW_DEGRADED = env.MINT_ALLOW_DEGRADED !== '0' && (RAILS.length > 0 || !!bitcoin || !!shop);
    gw =
      options.gateway ?? (await Gateway.open(ledger, MINT_URL, loadSeed(DATA_DIR, env), { allowDegraded: MINT_ALLOW_DEGRADED }));
    funnel = new Funnel(path.join(DATA_DIR, 'funnel.json'));
    PROOF = proofFromEnv(env);
  } catch (e) {
    if (ownsLedgerLock) ledger.releaseLock();
    throw e;
  }
  const presence = new PresenceStore();

  const timers: NodeJS.Timeout[] = [];
  const inFlight = new Set<Promise<unknown>>();
  const activeSse = new Set<AbortController>();
  const shutdownCtrl = new AbortController();
  const forceCloseCtrl = new AbortController();
  const closingSockets = new WeakSet<Socket>();
  let closed = false;
  let closePromise: Promise<void> | undefined;
  let binding: Promise<void> | undefined;
  let listenInProgress = false;
  let loopsStarted = false;

  const bodyOpts = (signal?: AbortSignal): ReadBodyOptions => ({ signal, shutdownSignal: shutdownCtrl.signal });

  const configuredKeyBaseUrl = (env.KEY_BASE_URL ?? '').trim() || undefined;
  const configuredKeyOrigin = originIfAllowed(configuredKeyBaseUrl);
  const configuredSecurityHeaders = configuredKeyOrigin
    ? { ...BASE_SECURITY_HEADERS, 'content-security-policy': buildCsp([configuredKeyOrigin]) }
    : undefined;
  const securityHeaders = (): Record<string, string> => {
    if (configuredSecurityHeaders) return configuredSecurityHeaders;
    const origins: string[] = [];
    for (const o of ledger.data.orders) {
      const origin = originIfAllowed(o.apiKey?.baseUrl, true);
      if (origin) origins.push(origin);
    }
    if (!origins.length) return DEFAULT_SECURITY_HEADERS;
    return { ...BASE_SECURITY_HEADERS, 'content-security-policy': buildCsp(origins) };
  };

  function sendSsrOrDataset(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    payload: string,
    contentType: string,
    corsOpen = false,
  ): void {
    if (corsOpen && req.method === 'OPTIONS') {
      const headers: http.OutgoingHttpHeaders = { ...securityHeaders(), ...CORS_OPEN_HEADERS, 'cache-control': 'public, max-age=300' };
      if (closed) {
        headers.connection = 'close';
        closeSocketOnFinish(res);
      }
      res.writeHead(204, headers);
      res.end();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return send(res, 405, { error: 'GET or HEAD only' });
    }
    const headers: http.OutgoingHttpHeaders = {
      ...securityHeaders(),
      ...(corsOpen ? CORS_OPEN_HEADERS : {}),
      'content-type': contentType,
      'content-length': Buffer.byteLength(payload),
      'cache-control': 'no-cache',
    };
    if (closed) {
      headers.connection = 'close';
      closeSocketOnFinish(res);
    }
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : payload);
  }

  const ssrCache = new Map<string, string>();

  function getCachedSsr(key: string, build: () => string): string {
    let hit = ssrCache.get(key);
    if (hit === undefined) {
      hit = build();
      ssrCache.set(key, hit);
    }
    return hit;
  }

  function hydrateSsrHtml(templatePath: string, pathname: string): string | undefined {
    if (pathname === '/' || pathname === '/chat') {
      return getCachedSsr('chat', () =>
        fs.readFileSync(templatePath, 'utf8').replace('<!--SSR_THREAD_FALLBACK-->', () => renderPricingFallbackFragment()),
      );
    }
    if (pathname === '/buy') {
      return getCachedSsr('buy', () => {
        const cmp = renderBuyCompareFallback();
        return fs
          .readFileSync(templatePath, 'utf8')
          .replace('<!--SSR_BUY_MODELS-->', () => renderBuyModelsFallbackTable())
          .replace('<!--SSR_BUY_COMPARE_ROWS-->', () => cmp.tbodyHtml)
          .replace('<!--SSR_BUY_COMPARE_NOTE-->', () => cmp.noteHtml);
      });
    }
    if (pathname === '/calculator' || pathname === '/calc') {
      return getCachedSsr('calc', () =>
        fs.readFileSync(templatePath, 'utf8').replace('<!--SSR_CALC_ROWS-->', () => renderCalculatorRowsFallback()),
      );
    }
    return undefined;
  }

  function closeSocketOnFinish(res: http.ServerResponse): void {
    const socket = res.socket;
    if (socket) closingSockets.add(socket);
    res.once('finish', () => {
      if (socket && !socket.destroyed) socket.destroySoon();
    });
  }

  function send(res: http.ServerResponse, code: number, body: unknown, type = 'application/json'): void {
    if (res.writableEnded || res.destroyed) return;
    const payload = typeof body === 'string' ? body : JSON.stringify(body);
    const shouldClose = code === 413 || code === 408 || closed;
    const headers: http.OutgoingHttpHeaders = { ...securityHeaders(), 'content-type': type, 'cache-control': 'no-store' };
    if (code !== 204 && code !== 304) headers['content-length'] = Buffer.byteLength(payload);
    if (shouldClose) headers.connection = 'close';
    res.writeHead(code, headers);
    if (code === 413) {
      const req = res.req;
      const socket = res.socket;
      if (socket) closingSockets.add(socket);
      res.write(payload);
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        req?.off('end', finish);
        req?.off('close', finish);
        res.off('close', finish);
        shutdownCtrl.signal.removeEventListener('abort', finish);
        if (!res.writableEnded) {
          res.end(() => {
            if (socket && !socket.destroyed) socket.destroySoon();
          });
        } else if (socket && !socket.destroyed) {
          socket.destroySoon();
        }
      };
      const timer = setTimeout(finish, DRAIN_413_MS);
      timer.unref();
      if (!req || req.complete || req.destroyed || closed) {
        finish();
      } else {
        req.once('end', finish);
        req.once('close', finish);
        res.once('close', finish);
        shutdownCtrl.signal.addEventListener('abort', finish, { once: true });
        req.resume();
      }
      return;
    }
    if (shouldClose) closeSocketOnFinish(res);
    res.end(payload);
  }

  let submitQueue: Promise<unknown> = Promise.resolve();
  function submitSerial<T>(fn: () => Promise<T>): Promise<T> {
    const run = submitQueue.then(fn, fn);
    submitQueue = run.catch(() => {});
    return run;
  }

  let poolQueue: Promise<unknown> = Promise.resolve();
  function poolSerial<T>(fn: () => Promise<T>): Promise<T> {
    const run = poolQueue.then(fn, fn);
    poolQueue = run.catch(() => {});
    return run;
  }

  let poolAlertAt = 0;
  async function poolLeft(): Promise<number | undefined> {
    if (!shop) return undefined;
    try {
      const p = await shop.pool();
      if (p.available < POOL_ALERT && Date.now() - poolAlertAt > 3600_000) {
        poolAlertAt = Date.now();
        console.warn(`⚠️ key pool low: ${p.available.toFixed(2)} ${baseFiat()} left to sell (alert below ${POOL_ALERT}): add quota to the pool user`);
      }
      return p.available - pendingMoney(ledger.data, Date.now());
    } catch (e) {
      if (e instanceof PoolContendedError) {
        console.warn(`key pool contended (pausing sales): ${e.message}`);
        return 0;
      }
      console.warn(`key pool unknown (pausing sales): ${(e as Error).message}`);
      return undefined;
    }
  }

  function fits(_amount: string, principal: string, bonus: number | undefined, left: number | undefined) {
    if (left === undefined) return false;
    return creditOf({ money: principal, bonus }) + POOL_RESERVE <= left;
  }

  function adminKeyFromReq(req: http.IncomingMessage, url: URL): string | null {
    // Reject ?key= query-param auth so admin secrets never leak into URLs, proxies, or access logs.
    if (url.searchParams.has('key')) return null;
    const hdr = req.headers['x-admin-key'];
    if (typeof hdr === 'string' && hdr.trim()) return hdr.trim();
    if (Array.isArray(hdr) && hdr.length === 1 && hdr[0]?.trim()) return hdr[0].trim();
    return null;
  }

  function adminKeyMatch(candidate: string | null): boolean {
    if (!candidate || !ADMIN_KEY_HASH) return false;
    const a = crypto.createHash('sha256').update(candidate).digest();
    return crypto.timingSafeEqual(a, ADMIN_KEY_HASH);
  }

  function takeQuoteSlot(ipKey: string, now: number): boolean {
    return takeQuoteRateSlot(quoteHitsByIp, ipKey, now, QUOTE_RATE_PER_MIN, QUOTE_RATE_WINDOW_MS, MAX_TRACKED_QUOTE_IPS);
  }

  function ipBucketKey(ip: string): string {
    return crypto.createHmac('sha256', buyIpSecret).update(ip).digest('base64url').slice(0, 16);
  }

  function pruneOpenNewKeys(ipKey: string, now: number): string[] {
    const ids = openNewKeysByIp.get(ipKey);
    if (!ids) return [];
    const alive = ids.filter((id) => {
      const o = ledger.order(id);
      return !!o && o.state === 'PENDING' && o.expiresAt > now;
    });
    if (alive.length) openNewKeysByIp.set(ipKey, alive);
    else openNewKeysByIp.delete(ipKey);
    return alive;
  }

  function checkAnonymousBuySlot(ipKey: string, now: number): ShopOrderResult | undefined {
    const alive = pruneOpenNewKeys(ipKey, now);
    if (alive.length >= MAX_OPEN_NEW_KEYS) return { kind: 'capped', open: alive.length };
    return undefined;
  }

  function recordAnonymousBuyOrder(ipKey: string, orderId: string, now: number): void {
    const alive = pruneOpenNewKeys(ipKey, now);
    if (!openNewKeysByIp.has(ipKey) && openNewKeysByIp.size >= MAX_TRACKED_BUY_IPS) {
      const oldest = openNewKeysByIp.keys().next().value;
      if (oldest !== undefined) openNewKeysByIp.delete(oldest);
    }
    alive.push(orderId);
    openNewKeysByIp.set(ipKey, alive);
  }

  const desk = PROOF && shop ? new ProofDesk({
    settings: PROOF,
    data: () => ledger.data,
    save: () => ledger.save(),
    esplora: new Esplora(PROOF.esplora),
    now: () => Date.now(),
    usdPerFiat: () => getUsdPerFiat(baseFiat()),
    makeKey: (money, commit) => poolSerial(async () => {
      if (closed) return 'trial keys are paused right now: try again later';
      const left = await raceAbort(poolLeft(), forceCloseCtrl.signal);
      if (!fits(money, money, undefined, left)) return 'trial keys are paused right now: try again later';
      const order = makeKeyOrder(money, { fiat: baseFiat(), btcPrice: 0, now: Date.now(), ttlMs: TTL_MS });
      const claimsBefore = ledger.data.proof?.claims.length ?? 0;
      commit(order);
      ledger.data.orders.push(order);
      try {
        ledger.save();
      } catch (e) {
        ledger.data.orders.pop();
        if (ledger.data.proof) ledger.data.proof.claims.length = claimsBefore;
        throw e;
      }
      return order;
    }),
  }) : undefined;

  function topupsOf(key: Order) {
    return ledger.data.orders
      .filter((x) => x.kind === 'keytopup' && x.topup!.of === key.id && x.state === 'PAID')
      .map((x) => ({ at: x.paid!.at, money: x.money, bonus: x.bonus, fiat: x.fiat, applied: !!x.topup!.applied, needsRefund: !!x.topup!.needsRefund, auto: !!x.topup!.auto }));
  }

  function publicOrder(o: Order) {
    let returnUrl = '';
    if (o.state === 'PAID' && o.returnUrl && !o.stable?.hold) {
      const u = new URL(o.returnUrl);
      for (const [k, v] of Object.entries(signed(notifyParams(o), merchantKey(MERCHANTS, o)))) u.searchParams.set(k, v);
      returnUrl = u.toString();
    }
    const rails = RAILS.filter((r) => !relayCheckout(o) || relayRails.includes(r.id)).map((r) => ({ id: r.id, token: r.token, net: r.netName }));
    const defaultTab = relayCheckout(o)
      ? (o.type === 'usdc' ? 'stable' : (!gw.mintReady && !o.quote && rails.length ? 'stable' : 'ln'))
      : (CHECKOUT_TAB === 'stable' ? (rails.length ? 'stable' : (gw.mintReady || o.quote ? 'ln' : 'cashu'))
        : (!gw.mintReady && !o.quote && rails.length ? 'stable' : CHECKOUT_TAB));
    return {
      id: o.id,
      name: o.name,
      money: o.money,
      support: SUPPORT_URL || undefined,
      purchase: o.purchase,
      fiat: o.fiat,
      sats: o.sats,
      btcPrice: o.btcPrice,
      state: o.state,
      invoice: o.state === 'PENDING' || o.state === 'SETTLING' ? o.quote?.request : undefined,
      mint: gw.mintUrl,
      mintReady: gw.mintReady,
      tab: defaultTab,
      cashuEnabled: !relayCheckout(o),
      expiresAt: o.expiresAt,
      lastError: o.lastError,
      paid: o.paid,
      returnUrl,
      kind: o.kind,
      bonus: o.bonus,
      apiKey: o.state === 'PAID' && o.apiKey
        ? (configuredKeyBaseUrl ? { ...o.apiKey, baseUrl: configuredKeyBaseUrl } : o.apiKey)
        : undefined,
      keyError: (o.kind === 'key' && !o.apiKey) || (o.kind === 'keytopup' && !o.notify.done) ? o.notify.lastError : undefined,
      topup: o.topup && { key: o.topup.keyHint, applied: o.topup.applied, needsRefund: !!o.topup.needsRefund },
      topups: o.kind === 'key' && o.apiKey ? topupsOf(o) : undefined,
      auto: o.kind === 'key' && o.apiKey ? (publicAuto(ledger.data, o, Date.now()) ?? null) : undefined,
      bitcoinEnabled: !relayCheckout(o) && !!bitcoin && o.sats >= 330,
      bitcoin: o.bitcoin,
      rails,
      stable: publicStable(o, RAILS),
    };
  }

  async function submit(req: http.IncomingMessage, res: http.ServerResponse, url: URL, signal?: AbortSignal): Promise<void> {
    const p = await epayParams(req, url, bodyOpts(signal));
    const merchant = submitMerchant(MERCHANTS, p);
    if (!merchant) return send(res, 400, 'invalid merchant, signature or callback', 'text/plain');
    if (p.type === 'usdc' && !RAILS.some((r) => relayRails.includes(r.id))) return send(res, 503, 'USDC unavailable', 'text/plain');
    const pre = checkSubmit(ledger.data, p, merchant.pid, { allowLoopbackNotify });
    if (pre.kind === 'reject') return send(res, 400, pre.reason, 'text/plain');
    if (pre.kind === 'existing') {
      const headers: http.OutgoingHttpHeaders = { ...securityHeaders(), location: `/pay/${pre.order.id}` };
      if (closed) {
        headers.connection = 'close';
        closeSocketOnFinish(res);
      }
      res.writeHead(302, headers);
      return void res.end();
    }
    const price = await raceAbort(getBtcPrice(merchant.fiat), signal);
    const r = await submitSerial(async (): Promise<Order | string> => {
      if (signal?.aborted) throw new ClientAbortedError();
      const c = checkSubmit(ledger.data, p, merchant.pid, { allowLoopbackNotify });
      if (c.kind === 'reject') return c.reason;
      if (c.kind === 'existing') return c.order;
      const order = makeOrder(p, { fiat: merchant.fiat, btcPrice: price, now: Date.now(), ttlMs: TTL_MS });
      ledger.data.orders.push(order);
      try {
        ledger.save();
      } catch (e) {
        ledger.data.orders.pop();
        throw e;
      }
      console.log(`🧾 ${order.id} ← ${order.outTradeNo}: ${order.money} ${order.fiat} = ${order.sats} sat`);
      return order;
    });
    if (typeof r === 'string') return send(res, 400, r, 'text/plain');
    const headers: http.OutgoingHttpHeaders = { ...securityHeaders(), location: `/pay/${r.id}` };
    if (closed) {
      headers.connection = 'close';
      closeSocketOnFinish(res);
    }
    res.writeHead(302, headers);
    res.end();
  }

  async function buy(req: http.IncomingMessage, res: http.ServerResponse, signal?: AbortSignal): Promise<void> {
    if (!shop) return send(res, 404, { error: 'key shop not enabled' });
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
    const parsed = await parseJsonBody(req, bodyOpts(signal));
    if (!parsed.ok) return send(res, parsed.status, { error: parsed.error });
    const { money, key, ref, currency } = parsed.value;
    const selected = currency === undefined ? baseFiat() : String(currency).toLowerCase();
    if (selected !== baseFiat() && !ENABLED_CURRENCIES.includes(selected)) return send(res, 400, { error: 'unsupported currency' });
    const legacy = currency === undefined && ['2', '5'].includes(String(money));
    if (!legacy && !tiers.includes(String(money))) return send(res, 400, { error: 'amount must be one of ' + tiers.join(', ') });
    const parent = key === undefined ? undefined : findKeyOrder(ledger.data, String(key));
    if (key !== undefined && !parent) return send(res, 404, { error: 'unknown key' });
    const ipKey = parent ? undefined : ipBucketKey(visitorIp(req, TRUST_PROXY));
    const result = await createShopOrder(String(money), parent, cleanRef(ref), selected, false, undefined, signal, ipKey);
    switch (result.kind) {
      case 'created':
        return send(res, 200, { id: result.order.id });
      case 'reused':
        return send(res, 200, { id: result.order.id, reused: true });
      case 'capped':
        return send(res, 429, {
          error: parent
            ? `This key already has ${result.open} unpaid top-ups. Pay one of them, or wait until they expire (${TTL_MS / 60_000} minutes).`
            : `Too many unpaid orders (${result.open}). Pay an existing order, or wait until it expires (${TTL_MS / 60_000} minutes).`,
        });
      case 'unavailable':
        return send(res, 503, { error: result.error });
      default: {
        const _exhaustive: never = result;
        throw new Error(`Unhandled shop order result: ${String(_exhaustive)}`);
      }
    }
  }

  function checkManualTopupSlot(parent: Order, currency: string, amount: string): ShopOrderResult | undefined {
    if (!parent.apiKey) return undefined;
    const open = openTopups(ledger.data, parent.apiKey.tokenId, Date.now());
    const same = open.find((o) => (o.purchase?.currency ?? baseFiat()) === currency && Number(o.purchase?.amount ?? o.money) === Number(amount));
    if (same) return { kind: 'reused', order: same };
    if (open.length >= MAX_OPEN_TOPUPS) return { kind: 'capped', open: open.length };
    return undefined;
  }

  async function createShopOrder(
    amount: string,
    parent?: Order,
    ref = 'direct',
    currency = baseFiat(),
    isAuto = false,
    expectedAuto?: AutoTopup,
    signal?: AbortSignal,
    ipKey?: string,
  ): Promise<ShopOrderResult> {
    const autoStale = () =>
      isAuto && (closed || !parent?.auto || !!parent.auto.pausedAt || (expectedAuto !== undefined && parent.auto !== expectedAuto));
    if (autoStale()) return { kind: 'unavailable', error: 'auto top-up cancelled' };
    if (!isAuto && parent) {
      const existing = checkManualTopupSlot(parent, currency, amount);
      if (existing) return existing;
    } else if (!isAuto && !parent && ipKey) {
      const capped = checkAnonymousBuySlot(ipKey, Date.now());
      if (capped) return capped;
    }
    let price: number, rate: number;
    try {
      [price, rate] = await raceAbort(Promise.all([getBtcPrice(), getAccountRate(currency)]), signal);
      if (!(price > 0) || !Number.isFinite(price) || !(rate > 0) || !Number.isFinite(rate)) {
        throw new Error('Invalid quote');
      }
    } catch (e) {
      if (e instanceof ClientAbortedError) throw e;
      return { kind: 'unavailable', error: 'Quote unavailable. Please try again.' };
    }
    const orderSignal = signal ?? forceCloseCtrl.signal;
    return poolSerial(async (): Promise<ShopOrderResult> => {
      if (orderSignal.aborted) throw new ClientAbortedError();
      if (autoStale()) return { kind: 'unavailable', error: 'auto top-up cancelled' };
      if (!isAuto && parent) {
        const existing = checkManualTopupSlot(parent, currency, amount);
        if (existing) return existing;
      } else if (!isAuto && !parent && ipKey) {
        const capped = checkAnonymousBuySlot(ipKey, Date.now());
        if (capped) return capped;
      }
      const principal = accountPrincipal(amount, rate);
      const bonus = !isAuto && tiers.includes(amount)
        ? (Object.hasOwn(bonuses, amount) ? bonuses[amount] : undefined)
        : (Object.hasOwn(legacyBonus, amount) ? legacyBonus[amount] : undefined);
      const left = await raceAbort(poolLeft(), orderSignal);
      if (orderSignal.aborted) throw new ClientAbortedError();
      if (autoStale()) return { kind: 'unavailable', error: 'auto top-up cancelled' };
      if (!fits(amount, principal, bonus, left)) {
        return { kind: 'unavailable', error: 'This amount is currently unavailable. Try a smaller amount or retry later.' };
      }
      const now = Date.now();
      const opts = { fiat: baseFiat(), btcPrice: price, now, ttlMs: TTL_MS, bonus };
      const order = parent ? makeTopupOrder(parent, principal, opts) : makeKeyOrder(principal, opts);
      if (isAuto && order.topup) order.topup.auto = {};
      if (currency !== baseFiat()) {
        order.purchase = { currency, amount, accountRate: rate };
        order.name = order.name.replace(moneyLabel(principal, baseFiat()), moneyLabel(amount, currency));
      }
      order.ref = ref;
      ledger.data.orders.push(order);
      try {
        ledger.save();
      } catch (e) {
        ledger.data.orders.pop();
        throw e;
      }
      if (!isAuto && !parent && ipKey) recordAnonymousBuyOrder(ipKey, order.id, now);
      return { kind: 'created', order };
    });
  }

  async function keyInfo(req: http.IncomingMessage, res: http.ServerResponse, signal?: AbortSignal): Promise<void> {
    if (!shop) return send(res, 404, { error: 'key shop not enabled' });
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
    const parsed = await parseJsonBody(req, bodyOpts(signal));
    if (!parsed.ok) return send(res, parsed.status, { error: parsed.error });
    const b = parsed.value;
    const k = b.key === undefined ? undefined : findKeyOrder(ledger.data, String(b.key));
    if (!k?.apiKey) return send(res, 404, { error: 'unknown key' });
    try {
      const bal = await raceAbort(shop.balance(k.apiKey.tokenId), signal);
      if (!bal) return send(res, 410, { error: 'this key no longer exists' });
      return send(res, 200, { ...bal, fiat: baseFiat(), baseUrl: configuredKeyBaseUrl || k.apiKey.baseUrl });
    } catch (e) {
      if (e instanceof ClientAbortedError) throw e;
      console.warn(`keyInfo upstream error: ${(e as Error).message}`);
      return send(res, 502, { error: 'upstream unavailable' });
    }
  }

  function freeInfo(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (!freeDesk || !visitors) return send(res, 200, { enabled: false });
    const now = Date.now();
    const c = freeDesk.cfg;
    return send(res, 200, {
      enabled: true, models: c.models, perDay: c.perDay, left: visitors.left(visitorIp(req, TRUST_PROXY), now),
      maxTokens: c.maxTokens, spent: freeDesk.spent(now),
    });
  }

  async function freeChat(req: http.IncomingMessage, res: http.ServerResponse, signal?: AbortSignal): Promise<void> {
    if (!freeDesk || !visitors || !shop) return send(res, 404, { kind: 'off', error: 'free chat is off' });
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
    const parsed = await parseJsonBody(req, bodyOpts(signal));
    if (!parsed.ok) return send(res, parsed.status, { kind: 'input', error: parsed.error });
    const b = parsed.value;
    const cfg = freeDesk.cfg;
    if (!cfg.models.includes(String(b.model))) return send(res, 403, { kind: 'paid', error: 'This model needs a key.' });
    const messages = trimMessages(b.messages, cfg);
    if (typeof messages === 'string') return send(res, 400, { kind: 'input', error: messages });
    const ip = visitorIp(req, TRUST_PROXY);
    const now = Date.now();
    const spent = () => {
      const e = freeError(401, '');
      return send(res, e.status, { kind: e.kind, error: e.error, left: visitors.left(ip, now) });
    };
    if (freeDesk.spent(now)) return spent();
    if (signal?.aborted) throw new ClientAbortedError();
    if (!visitors.take(ip, now)) {
      return send(res, 429, {
        kind: 'limit', left: 0,
        error: `That's your ${cfg.perDay} free messages for today. Get a key to keep chatting (no account), or come back tomorrow.`,
      });
    }
    const readyCtrl = new AbortController();
    const onReadySignal = () => readyCtrl.abort();
    const onReadyShutdown = () => readyCtrl.abort();
    signal?.addEventListener('abort', onReadySignal, { once: true });
    shutdownCtrl.signal.addEventListener('abort', onReadyShutdown, { once: true });
    if (signal?.aborted || shutdownCtrl.signal.aborted) readyCtrl.abort();
    let key: string;
    try {
      key = await raceAbort(freeDesk.ready(now), readyCtrl.signal);
    } catch (e) {
      visitors.refund(ip, now);
      if (e instanceof ClientAbortedError) {
        if (closed) return send(res, 503, { kind: 'down', error: 'Server shutting down. Please retry.' });
        throw e;
      }
      console.log(`🆓 free chat: ${(e as Error).message}`);
      return send(res, 503, { kind: 'down', error: 'Free chat is unavailable right now. Try again in a minute.' });
    } finally {
      signal?.removeEventListener('abort', onReadySignal);
      shutdownCtrl.signal.removeEventListener('abort', onReadyShutdown);
    }
    if (closed) {
      visitors.refund(ip, now);
      return send(res, 503, { kind: 'down', error: 'Server shutting down. Please retry.' });
    }
    if (signal?.aborted) {
      visitors.refund(ip, now);
      throw new ClientAbortedError();
    }
    const ctrl = new AbortController();
    activeSse.add(ctrl);
    const onResClose = () => { if (!res.writableEnded) ctrl.abort(); };
    res.on('close', onResClose);
    try {
      let r: Response;
      try {
        r = await fetch(shop.url + '/v1/chat/completions', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
          body: JSON.stringify({ model: b.model, messages, stream: true, stream_options: { include_usage: true }, max_tokens: cfg.maxTokens }),
          signal: ctrl.signal,
        });
      } catch {
        visitors.refund(ip, now);
        if (ctrl.signal.aborted) {
          if (closed) send(res, 503, { kind: 'down', error: 'Server shutting down. Please retry.' });
          else if (!res.destroyed) res.destroy();
          return;
        }
        return send(res, 502, { kind: 'upstream', error: "Couldn't reach the model. Retry in a moment." });
      }
      if (!r.ok || !r.body) {
        const text = await readBoundedText(r, MAX_UPSTREAM_ERROR_BYTES).catch(() => '');
        visitors.refund(ip, now);
        const e = freeError(r.status, text);
        if (e.kind === 'budget') {
          freeDesk.markSpent(now);
          freeDesk.forget();
          console.log(`🆓 free chat: budget spent for today (new-api ${r.status})`);
        }
        return send(res, e.status, { kind: e.kind, error: e.error, left: visitors.left(ip, now) });
      }
      const sseHeaders: http.OutgoingHttpHeaders = {
        ...securityHeaders(),
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        'x-free-left': String(visitors.left(ip, now)),
      };
      if (closed) {
        sseHeaders.connection = 'close';
        closeSocketOnFinish(res);
      }
      res.writeHead(200, sseHeaders);
      try {
        for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) res.write(chunk);
      } catch (e) {
        if (!ctrl.signal.aborted && !isClientAbortError(e, req, res)) console.error('freeChat stream:', e);
      }
      const socket = res.socket;
      res.end(() => {
        if (closed && socket && !socket.destroyed) socket.destroySoon();
      });
    } finally {
      res.off('close', onResClose);
      activeSse.delete(ctrl);
    }
  }

  async function autotopup(req: http.IncomingMessage, res: http.ServerResponse, signal?: AbortSignal): Promise<void> {
    if (!shop) return send(res, 404, { error: 'key shop not enabled' });
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
    const parsed = await parseJsonBody(req, bodyOpts(signal));
    if (!parsed.ok) return send(res, parsed.status, { error: parsed.error });
    const b = parsed.value;
    const k = b.key === undefined ? undefined : findKeyOrder(ledger.data, String(b.key));
    if (!k) return send(res, 404, { error: 'unknown key' });
    const view = () => send(res, 200, { auto: publicAuto(ledger.data, k, Date.now()) ?? null });
    const commitAuto = (next: AutoTopup | undefined, declineReason: string, now: number): void => {
      const prevAuto = k.auto;
      const open = openAutoOrder(ledger.data, k, now);
      const unsent = open?.state === 'PENDING' && open.topup?.auto && open.topup.auto.sentAt === undefined ? open.topup.auto : undefined;
      const prevUnsent = unsent ? { outcome: unsent.outcome, error: unsent.error } : undefined;
      if (next) k.auto = next;
      else delete k.auto;
      if (unsent) {
        unsent.outcome = 'declined';
        unsent.error = declineReason;
      }
      try {
        ledger.save();
      } catch (e) {
        if (prevAuto !== undefined) k.auto = prevAuto;
        else delete k.auto;
        if (unsent && prevUnsent) {
          unsent.outcome = prevUnsent.outcome;
          unsent.error = prevUnsent.error;
        }
        throw e;
      }
    };
    if (b.off) {
      commitAuto(undefined, 'auto top-up turned off', Date.now());
      console.log(`🔁 ${k.id.slice(0, 10)}…: auto top-up off`);
      return view();
    }
    if (b.nwc === undefined && b.money === undefined) return view();
    const settings = checkSettings(b, AUTO_AMOUNTS);
    if (typeof settings === 'string') return send(res, 400, { error: settings });
    const uri = b.nwc === undefined ? k.auto?.nwc : String(b.nwc);
    if (!uri) return send(res, 400, { error: 'nwc connection string required' });
    let note: string | undefined;
    let c;
    try {
      c = checkNwc(uri);
    } catch (e) {
      return send(res, 400, { error: (e as Error).message });
    }
    if (b.nwc !== undefined) {
      const info = await raceAbort(walletInfo(c, undefined, signal).catch(() => undefined), signal);
      if (info && !info.methods.includes('pay_invoice')) return send(res, 400, { error: "this connection can't pay invoices: give it the pay_invoice permission" });
      if (!info) note = "couldn't read the wallet's info on its relay; we'll still try when the key runs low";
    }
    const now = Date.now();
    const nextAuto: AutoTopup = { nwc: uri, wallet: c.wallet, relay: new URL(c.relays[0]).host, ...settings, since: now, failures: 0, lastError: note };
    commitAuto(nextAuto, 'auto top-up settings changed', now);
    console.log(`🔁 ${k.id.slice(0, 10)}…: auto top-up on (${settings.money} below ${settings.below}, ≤${settings.perDay}/day, relay ${nextAuto.relay})`);
    if (!closed) track(auto.tick(), 'auto.tick');
    return view();
  }

  async function proof(req: http.IncomingMessage, res: http.ServerResponse, p: string, signal?: AbortSignal): Promise<void> {
    if (!desk) return send(res, p === '/api/proof' ? 200 : 404, p === '/api/proof' ? { enabled: false } : { error: 'trial keys are off' });
    if (p === '/api/proof') return send(res, 200, desk.info());
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
    const parsed = await parseJsonBody(req, bodyOpts(signal));
    if (!parsed.ok) return send(res, parsed.status, { error: parsed.error });
    const b = parsed.value;
    try {
      if (p === '/api/proof/challenge') return send(res, 200, desk.challenge(b.address));
      if (p === '/api/proof/claim') {
        const o = await desk.claim(b);
        console.log(`🎁 ${o.id.slice(0, 10)}…: trial key for a bitcoin holder (${desk.info().total - desk.info().left}/${desk.info().total} claimed)`);
        return send(res, 200, { id: o.id });
      }
    } catch (e) {
      if (e instanceof ClaimError) return send(res, e.status, { error: e.message });
      throw e;
    }
    return send(res, 404, { error: 'not found' });
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse, signal?: AbortSignal): Promise<void> {
    if (closed) return send(res, 503, { error: 'Server shutting down. Please retry.' });
    const url = new URL(req.url ?? '/', 'http://x');
    const p = url.pathname;
    if (p === '/submit.php') return submit(req, res, url, signal);
    if (p === '/api/buy') return buy(req, res, signal);
    if (p === '/api/autotopup') return autotopup(req, res, signal);
    if (p === '/api/key') return keyInfo(req, res, signal);
    if (p === '/api/free') return freeInfo(req, res);
    if (p === '/api/free/chat') return freeChat(req, res, signal);
    if (p === '/healthz') {
      const now = Date.now();
      const orders = ledger.data.orders;
      const pending = orders.filter((o) => o.state === 'PENDING' && o.expiresAt > now).length;
      const settling = orders.filter((o) => o.state === 'SETTLING').length;
      const paidWithoutDelivery = orders.filter((o) => o.state === 'PAID' && !o.notify.done).length;
      const needsRefund = orders.filter((o) => !!o.topup?.needsRefund).length;
      return send(res, 200, {
        status: 'ok',
        degraded: !gw.mintReady,
        mintReady: gw.mintReady,
        mintError: gw.mintError ?? null,
        stableRails: RAILS.length,
        openOrders: { pending, settling, paidWithoutDelivery, needsRefund },
      });
    }

    if (p === '/api/proof' || p.startsWith('/api/proof/')) return proof(req, res, p, signal);
    if (p === '/api/shop') {
      const selected = url.searchParams.get('currency')?.toLowerCase() ?? baseFiat();
      if (selected !== baseFiat() && !ENABLED_CURRENCIES.includes(selected)) return send(res, 400, { error: 'unsupported currency' });
      const [price, left, rate] = await raceAbort(
        Promise.all([within(1500, getBtcPrice()), within(1500, poolLeft()), within(12000, getAccountRate(selected))]),
        signal,
      );
      if (!rate) return send(res, 503, { error: 'Currency quote unavailable. Retry or choose another currency.' });
      const amounts = tiers.filter((a) => fits(a, accountPrincipal(a, rate), bonuses[a], left));
      const sats = price ? Object.fromEntries(amounts.map((a) => [a, satsFor(accountPrincipal(a, rate), price)])) : undefined;
      return send(res, 200, {
        enabled: !!shop, amounts, tiers, fiat: selected, accountFiat: baseFiat(), accountRate: rate, sats,
        bitcoinEnabled: !!bitcoin, bonus: bonuses, autoBonus: legacyBonus, soldOut: !!shop && amounts.length === 0,
        support: SUPPORT_URL || undefined,
      });
    }
    if (p === '/api/models') {
      if (!shop) return send(res, 404, { error: 'key shop not enabled' });
      try {
        return send(res, 200, await raceAbort(shop.models(), signal));
      } catch (e) {
        if (e instanceof ClientAbortedError) throw e;
        console.warn(`models upstream error: ${(e as Error).message}`);
        return send(res, 502, { error: 'upstream unavailable' });
      }
    }
    if (p === '/api/catalog') {
      return send(res, 200, loadCanonicalCatalog());
    }

    if (p === '/api/compare') {
      if (!shop) return send(res, 404, { error: 'key shop not enabled' });
      try {
        const [models, rate] = await raceAbort(Promise.all([shop.models(), getUsdPerFiat(baseFiat())]), signal);
        return send(res, 200, compare(models, rate));
      } catch (e) {
        if (e instanceof ClientAbortedError) throw e;
        console.warn(`compare upstream error: ${(e as Error).message}`);
        return send(res, 502, { error: 'upstream unavailable' });
      }
    }
    if (p === '/api/hit') {
      if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
      const parsed = await parseJsonBody(req, bodyOpts(signal));
      if (!parsed.ok) return send(res, parsed.status, { error: parsed.error });
      const b = parsed.value;
      const ref = (b.page === 'claim' ? 'proof-' : '') + cleanRef(b.ref);
      if (!/bot|crawl|spider|preview|headless/i.test(req.headers['user-agent'] ?? '')) {
        if (b.event === 'setup_copied') funnel.setupCopy(ref, Date.now());
        else funnel.hit(ref, b.first === true, Date.now());
      }
      return send(res, 204, '');
    }

    if (p === '/api/presence') {
      if (req.method === 'GET') {
        return send(res, 200, { ok: true, ...presence.snapshot(null) });
      }
      if (req.method !== 'POST') {
        return send(res, 405, { ok: false, error: 'GET or POST only' });
      }
      if (!isAllowedPresenceOrigin(req.headers)) {
        return send(res, 403, { ok: false, error: 'forbidden origin' });
      }
      const clHeader = req.headers['content-length'];
      if (clHeader !== undefined) {
        const declared = Number(Array.isArray(clHeader) ? clHeader[0] : clHeader);
        if (Number.isFinite(declared) && declared > MAX_PRESENCE_PAYLOAD_BYTES) {
          return send(res, 413, { ok: false, error: 'payload too large' });
        }
      }
      const parsed = await parseJsonBody(req, bodyOpts(signal));
      if (!parsed.ok) return send(res, parsed.status, { ok: false, error: parsed.error });
      if (Buffer.byteLength(JSON.stringify(parsed.value)) > MAX_PRESENCE_PAYLOAD_BYTES) {
        return send(res, 413, { ok: false, error: 'payload too large' });
      }
      const id = sanitizeVisitorId(parsed.value.id);
      if (!id) return send(res, 400, { ok: false, error: 'invalid visitor id' });
      const leaving = parsed.value.leaving === true;
      const snap = presence.touch({ id, station: parsed.value.station, leaving });
      return send(res, 200, { ok: true, ...snap });
    }

    if (p === '/api/network') {
      if (!network) return send(res, 404, { error: 'network view not enabled' });
      try {
        return send(res, 200, await raceAbort(network.view(), signal));
      } catch (e) {
        if (e instanceof ClientAbortedError) throw e;
        console.warn(`network upstream error: ${(e as Error).message}`);
        return send(res, 502, { error: 'upstream unavailable' });
      }
    }

    let m = p.match(/^\/api\/order\/(\w+)(\/qr\.svg|\/token|\/invoice|\/usage|\/bitcoin\.svg|\/bitcoin|\/stable\.svg|\/stable)?$/);
    if (m) {
      const o = ledger.order(m[1]);
      if (!o) return send(res, 404, { error: 'unknown order' });
      if (!m[2]) {
        gw.watch(o.id);
        return send(res, 200, publicOrder(o));
      }
      if (m[2] === '/qr.svg') {
        if (!o.quote) return send(res, 404, { error: 'no invoice' });
        const svg = await QRCode.toString('lightning:' + o.quote.request.toUpperCase(), { type: 'svg', margin: 1 });
        return send(res, 200, svg, 'image/svg+xml');
      }
      if (m[2] === '/bitcoin.svg') {
        if (!o.bitcoin) return send(res, 404, { error: 'no Bitcoin address' });
        const uri = 'bitcoin:' + o.bitcoin.address + '?amount=' + (o.sats / 1e8).toFixed(8);
        return send(res, 200, await QRCode.toString(uri, { type: 'svg', margin: 1 }), 'image/svg+xml');
      }
      if (m[2] === '/stable.svg') {
        const q = o.stable?.quotes.find((x) => x.rail === url.searchParams.get('rail'));
        if (!q) return send(res, 404, { error: 'no quote for that network' });
        return send(res, 200, await QRCode.toString(q.address, { type: 'svg', margin: 1 }), 'image/svg+xml');
      }
      if (m[2] === '/usage') {
        if (!shop || !o.apiKey) return send(res, 404, { error: 'no key yet' });
        try {
          return send(res, 200, { ...(await raceAbort(shop.usage(o), signal)), fiat: baseFiat() });
        } catch (e) {
          if (e instanceof ClientAbortedError) throw e;
          console.warn(`usage upstream error: ${(e as Error).message}`);
          return send(res, 502, { error: 'upstream unavailable' });
        }
      }
      if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
      if (m[2] === '/bitcoin') {
        if (relayCheckout(o) || !bitcoin || o.sats < 330) return send(res, 400, { error: 'Bitcoin on-chain unavailable for this order' });
        try {
          await gw.serial(async () => {
            if (signal?.aborted) throw new ClientAbortedError();
            if (closed) throw new ShutdownAbortError();
            if (o.state !== 'PENDING' || Date.now() >= o.expiresAt) throw new Error('Order closed');
            if (o.bitcoin) return;
            const address = await raceAbort(bitcoin.address(), signal);
            if (signal?.aborted) throw new ClientAbortedError();
            if (closed) throw new ShutdownAbortError();
            if (Date.now() >= o.expiresAt || o.state !== 'PENDING') throw new Error('Order closed');
            o.bitcoin = { address, need: bitcoin.need, received: 0, confirmations: 0 };
            try { ledger.save(); }
            catch (e) { delete o.bitcoin; throw e; }
          });
          return send(res, 200, publicOrder(o));
        } catch (e) {
          if (e instanceof ClientAbortedError || e instanceof ShutdownAbortError) throw e;
          return send(res, 503, { error: 'Could not issue a Bitcoin address. Refresh to check the order or retry.' });
        }
      }
      if (m[2] === '/stable') {
        const parsed = await parseJsonBody(req, bodyOpts(signal));
        if (!parsed.ok) return send(res, parsed.status, { error: parsed.error });
        const { rail } = parsed.value;
        const r = RAILS.find((x) => x.id === rail && (!relayCheckout(o) || relayRails.includes(x.id)));
        if (!r) return send(res, 400, { error: 'unknown network' });
        let q;
        let fresh = false;
        let hadStable = false;
        let quotesBefore = 0;
        try {
          const rate = o.stable?.usdPerFiat ?? (await raceAbort(getUsdPerFiat(o.fiat), signal));
          fresh = !o.stable?.quotes.some((x) => x.rail === r.id);
          hadStable = o.stable !== undefined;
          quotesBefore = o.stable?.quotes.length ?? 0;
          q = quoteStable(ledger.data, o, r, rate, Date.now(), STABLE_LATE_MS);
        } catch (e) {
          if (e instanceof ClientAbortedError) throw e;
          const msg = (e as Error).message;
          if (/^order (expired|is )/i.test(msg)) return send(res, 400, { error: msg });
          console.warn(`stable quote error: ${msg}`);
          return send(res, 503, { error: 'quote unavailable' });
        }
        if (fresh) {
          try {
            ledger.save();
          } catch (e) {
            if (!hadStable) delete o.stable;
            else if (o.stable) o.stable.quotes.length = quotesBefore;
            throw e;
          }
          console.log(`💵 ${o.kind ? o.id.slice(0, 10) + '…' : o.id}: ${q.amount} ${r.token} on ${r.netName} (${o.money} ${o.fiat} × ${o.stable!.usdPerFiat})`);
        }
        return send(res, 200, publicOrder(o));
      }
      if (m[2] === '/invoice') {
        const needsNewQuote = !o.quote && o.state === 'PENDING' && Date.now() <= o.expiresAt;
        if (needsNewQuote && !takeQuoteSlot(ipBucketKey(visitorIp(req, TRUST_PROXY)), Date.now())) {
          return send(res, 429, { error: 'Too many invoice requests. Please wait a minute and retry.' });
        }
        try {
          return send(res, 200, publicOrder(await gw.ensureQuote(o.id)));
        } catch (e) {
          if (e instanceof QuoteRateLimitError) {
            return send(res, 429, { error: e.message });
          }
          const msg = (e as Error).message;
          return send(res, !gw.mintReady || /temporarily unavailable|fetch failed|timed? ?out|404|502|503|429/i.test(msg) ? 503 : 400, { error: msg });
        }
      }
      if (relayCheckout(o)) return send(res, 400, { error: 'Cashu unavailable for this order' });
      const parsed = await parseJsonBody(req, bodyOpts(signal));
      if (!parsed.ok) return send(res, parsed.status, { error: parsed.error });
      try {
        const paid = await gw.payWithToken(o.id, String(parsed.value.token ?? ''));
        return send(res, 200, publicOrder(paid));
      } catch (e) {
        const msg = (e as Error).message;
        return send(res, !gw.mintReady ? 503 : 400, { error: msg });
      }
    }

    if (p === '/admin/withdraw') {
      if (!adminKeyMatch(adminKeyFromReq(req, url))) return send(res, 403, 'forbidden', 'text/plain');
      if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
      try {
        const w = await gw.withdrawAsToken(path.join(DATA_DIR, 'withdrawals'));
        return send(res, 200, TOKEN_OVER_HTTP ? { ...w, token: fs.readFileSync(w.file, 'utf8').trim() } : w);
      } catch (e) {
        return send(res, 400, { error: (e as Error).message });
      }
    }

    if (p === '/admin') {
      if (!adminKeyMatch(adminKeyFromReq(req, url))) return send(res, 403, 'forbidden', 'text/plain');
      const orders = ledger.data.orders.map(({ settle, apiKey, auto: orderAuto, ...o }) => ({
        ...o,
        settle: settle && { ...settle, token: undefined },
        apiKey: apiKey && { ...apiKey, key: apiKey.key.slice(0, 7) + '…' },
        auto: orderAuto && { ...orderAuto, nwc: undefined },
      }));
      const pool = shop ? await raceAbort(within(5000, shop.pool()), signal) : undefined;
      const pending = pendingMoney(ledger.data, Date.now());
      return send(res, 200, {
        balance: gw.balance(), nextCounter: ledger.data.nextCounter, mint: gw.mintUrl, mintReady: gw.mintReady, mintError: gw.mintError ?? null, tokenOverHttp: TOKEN_OVER_HTTP, orders,
        fiat: baseFiat(), pool: pool && { ...pool, pending, reserve: POOL_RESERVE, alert: POOL_ALERT },
        funnel: funnel.report(ledger.data.orders, 14, Date.now()),
        methods: funnel.methods(ledger.data.orders, 14, Date.now()),
        proof: desk?.info(),
        stable: RAILS.length || ledger.data.stable ? {
          lateHours: STABLE_LATE_MS / 3600_000,
          rails: RAILS.map((r) => ({ id: r.id, net: r.netName, token: r.token, address: r.address, confirmations: r.confirmations, explorer: r.explorer, rpcHost: new URL(r.rpc).host, ...stable?.status.get(r.id) })),
          unmatched: ledger.data.stable?.unmatched ?? [],
        } : undefined,
      });
    }

    if (p === '/guide/zh' || p === '/apps/zh' || p === '/guide-zh.html') {
      res.writeHead(302, { ...securityHeaders(), location: '/guide', 'cache-control': 'no-cache' });
      res.end();
      return;
    }

    if (p === '/pricing' || p === '/rates') {
      return sendSsrOrDataset(req, res, renderPricingPageHtml(), 'text/html; charset=utf-8');
    }
    if (p === '/pricing.json') {
      return sendSsrOrDataset(req, res, renderPricingJson(), 'application/json; charset=utf-8', true);
    }
    if (p === '/pricing.csv') {
      return sendSsrOrDataset(req, res, renderPricingCsv(), 'text/csv; charset=utf-8', true);
    }
    if (p === '/datapackage.json') {
      return sendSsrOrDataset(req, res, renderDataPackageJson(), 'application/json; charset=utf-8', true);
    }
    if (p === '/llms.txt') {
      const llmsPath = path.join(webRoot, 'llms.txt');
      let realLlms: string;
      try {
        realLlms = fs.realpathSync(llmsPath);
      } catch {
        return send(res, 404, 'not found', 'text/plain');
      }
      if (!realLlms.startsWith(webRootReal + path.sep)) {
        return send(res, 404, 'not found', 'text/plain');
      }
      let fd: number;
      try {
        fd = fs.openSync(realLlms, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
      } catch {
        return send(res, 404, 'not found', 'text/plain');
      }
      try {
        const llmsStat = fs.fstatSync(fd);
        if (!llmsStat.isFile()) return send(res, 404, 'not found', 'text/plain');
        return sendSsrOrDataset(req, res, fs.readFileSync(fd, 'utf8'), 'text/plain; charset=utf-8', true);
      } catch {
        return send(res, 404, 'not found', 'text/plain');
      } finally {
        try { fs.closeSync(fd); } catch {}
      }
    }

    m = p.match(/^\/pay\/\w+$/);
    const file = path.join(webRoot, m ? 'checkout.html'
      : p === '/' || p === '/chat' ? 'chat.html'
      : p === '/buy' ? 'index.html'
      : p === '/calculator' || p === '/calc' ? 'calculator.html'
      : p === '/playground' ? 'playground.html'
      : p === '/guide' || p === '/apps' ? 'guide.html'
      : p === '/network' ? 'network.html'
      : p === '/claude-code-bitcoin' ? 'claude-code-bitcoin.html'
      : p === '/claim' ? 'claim.html'
      : p);
    if (/(?:^|\/)\./.test(p) || !file.startsWith(webRoot + path.sep) || !fs.existsSync(file)) {
      return send(res, 404, 'not found', 'text/plain');
    }
    let realFile: string;
    try {
      realFile = fs.realpathSync(file);
    } catch {
      return send(res, 404, 'not found', 'text/plain');
    }
    if (!realFile.startsWith(webRootReal + path.sep)) {
      return send(res, 404, 'not found', 'text/plain');
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(realFile);
    } catch {
      return send(res, 404, 'not found', 'text/plain');
    }
    if (!stat.isFile()) {
      return send(res, 404, 'not found', 'text/plain');
    }
    const hydrated = hydrateSsrHtml(realFile, p);
    if (hydrated !== undefined) {
      return sendSsrOrDataset(req, res, hydrated, 'text/html; charset=utf-8');
    }
    let fd: number;
    try {
      fd = fs.openSync(realFile, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
    } catch {
      return send(res, 404, 'not found', 'text/plain');
    }
    let fdOwned = true;
    const closeOwnedFd = () => {
      if (!fdOwned) return;
      fdOwned = false;
      try { fs.closeSync(fd); } catch {}
    };
    try {
      let fstat: fs.Stats;
      try {
        fstat = fs.fstatSync(fd);
      } catch {
        return send(res, 404, 'not found', 'text/plain');
      }
      if (!fstat.isFile()) {
        return send(res, 404, 'not found', 'text/plain');
      }
      const u = '; charset=utf-8';
      const types: Record<string, string> = {
        '.html': 'text/html' + u, '.js': 'text/javascript' + u, '.css': 'text/css' + u,
        '.json': 'application/json' + u,
        '.txt': 'text/plain' + u, '.xml': 'application/xml' + u,
        '.svg': 'image/svg+xml' + u, '.png': 'image/png', '.jpg': 'image/jpeg', '.mp4': 'video/mp4',
      };
      const staticHeaders: http.OutgoingHttpHeaders = {
        ...securityHeaders(),
        'content-type': types[path.extname(file)] ?? 'application/octet-stream',
        'content-length': fstat.size,
        'cache-control': 'no-cache',
      };
      if (closed) {
        staticHeaders.connection = 'close';
        closeSocketOnFinish(res);
      }
      res.writeHead(200, staticHeaders);
      if (req.method === 'HEAD' || res.destroyed || res.writableEnded) {
        if (!res.destroyed && !res.writableEnded) res.end();
        return;
      }
      await new Promise<void>((resolveStream) => {
        let stream: fs.ReadStream;
        try {
          stream = fs.createReadStream(realFile, { fd, autoClose: true });
          fdOwned = false;
        } catch {
          if (!res.writableEnded) res.end();
          resolveStream();
          return;
        }
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolveStream();
        };
        stream.once('error', () => {
          if (!res.writableEnded) res.end();
          finish();
        });
        res.once('finish', () => {
          if (closed && res.socket && !res.socket.destroyed) res.socket.destroySoon();
          finish();
        });
        res.once('close', () => {
          stream.destroy();
          finish();
        });
        stream.pipe(res);
      });
    } finally {
      closeOwnedFd();
    }
  }

  const saveBackoff = new Map<string, { attempts: number; nextAt: number }>();
  function saveOrderUpdate(o: Order, rollback: () => void, label: string): boolean {
    try {
      ledger.save();
      saveBackoff.delete(o.id);
      return true;
    } catch (e) {
      rollback();
      const prev = saveBackoff.get(o.id)?.attempts ?? 0;
      const delay = Math.min(30 * 2 ** prev, 30_000);
      saveBackoff.set(o.id, { attempts: prev + 1, nextAt: Date.now() + delay });
      console.warn(`${label}: ledger save failed: ${(e as Error).message}`);
      return false;
    }
  }

  function recordNotifyFailure(o: Order, err: string, prefix: string): void {
    const label = `${prefix} ${o.kind ? o.id.slice(0, 10) + '…' : o.id}`;
    const prevNotify = { ...o.notify };
    o.notify.attempts++;
    o.notify.nextAt = Date.now() + notifyBackoffMs(o.notify.attempts);
    o.notify.lastError = err;
    if (!saveOrderUpdate(o, () => { o.notify = prevNotify; }, label)) return;
    console.warn(`${label}: failed (#${o.notify.attempts}): ${o.notify.lastError}`);
  }

  async function notifyOnce(o: Order): Promise<void> {
    if (o.kind === 'key') return makeKeyOnce(o);
    if (o.kind === 'keytopup') return makeTopupOnce(o);
    let err = '';
    try {
      const key = merchantKey(MERCHANTS, o);
      const target = await resolveSafeNotifyTarget(o.notifyUrl, {
        allowLoopback: allowLoopbackNotify,
        lookup: notifyLookup,
      });
      for (const [k, v] of Object.entries(signed(notifyParams(o), key))) {
        target.url.searchParams.set(k, v);
      }
      const r = await sendPinnedNotifyRequest(target, {
        maxBytes: MAX_UPSTREAM_ERROR_BYTES,
        timeoutMs: 10_000,
      });
      const body = r.body.trim();
      if (r.status >= 200 && r.status < 300 && body === 'success') {
        const prevNotify = { ...o.notify };
        o.notify = { ...o.notify, done: true, doneAt: Date.now(), lastError: undefined };
        if (!saveOrderUpdate(o, () => { o.notify = prevNotify; }, `📨 ${o.id} → merchant`)) return;
        console.log(`📨 ${o.id} → merchant: success`);
        return;
      }
      err = `HTTP ${r.status}: ${sanitizeLogSnippet(body, 80)}`;
    } catch (e) {
      err = sanitizeLogSnippet((e as Error).message, 200);
    }
    recordNotifyFailure(o, err, '📨');
  }

  async function makeKeyOnce(o: Order): Promise<void> {
    let created: NonNullable<Order['apiKey']>;
    try {
      if (!shop) throw new Error('key shop not configured (NEWAPI_*)');
      created = await shop.createKey(o);
    } catch (e) {
      recordNotifyFailure(o, (e as Error).message, '🔑');
      return;
    }
    const prevApiKey = o.apiKey;
    const prevNotify = { ...o.notify };
    o.apiKey = created;
    o.notify = { ...o.notify, done: true, doneAt: Date.now(), lastError: undefined };
    const label = `🔑 ${o.id.slice(0, 10)}…`;
    if (!saveOrderUpdate(o, () => { o.apiKey = prevApiKey; o.notify = prevNotify; }, `${label}: key created`)) return;
    console.log(`${label}: key created (new-api token #${o.apiKey.tokenId}, ${moneyLabel(o.money, o.fiat)})`);
  }

  async function makeTopupOnce(o: Order): Promise<void> {
    const tp = o.topup!;
    if (topupBlocked(ledger.data, o)) return;
    let applied: { remaining: number } | undefined;
    try {
      if (!shop) throw new Error('key shop not configured (NEWAPI_*)');
      applied = await shop.topUp(o, () => ledger.save());
    } catch (e) {
      recordNotifyFailure(o, (e as Error).message, '🔋');
      return;
    }
    const prevApplied = tp.applied;
    const prevNeedsRefund = tp.needsRefund;
    const prevNotify = { ...o.notify };
    if (applied) tp.applied = { at: Date.now(), remaining: applied.remaining };
    else tp.needsRefund = 'key no longer exists in new-api';
    o.notify = { ...o.notify, done: true, doneAt: Date.now(), lastError: undefined };
    const label = `🔋 ${o.id.slice(0, 10)}…`;
    if (!saveOrderUpdate(o, () => {
      tp.applied = prevApplied;
      tp.needsRefund = prevNeedsRefund;
      o.notify = prevNotify;
    }, `${label}: top-up applied`)) return;
    if (applied) console.log(`${label}: top-up added to token #${tp.tokenId} (${moneyLabel(o.money, o.fiat)}, now ${applied.remaining.toFixed(2)})`);
    else console.warn(`${label}: token #${tp.tokenId} is gone — top-up paid but NOT applied, needs a refund`);
  }

  let notifying = false;
  async function notifyLoop(): Promise<void> {
    if (notifying) return;
    notifying = true;
    try {
      const now = Date.now();
      for (const o of ledger.data.orders.filter((x) => dueForNotify(x, now) && (saveBackoff.get(x.id)?.nextAt ?? 0) <= now)) {
        if (closed) return;
        await notifyOnce(o);
      }
    } finally {
      notifying = false;
    }
  }

  const auto = new AutoTopups({
    data: () => ledger.data,
    save: () => ledger.save(),
    remaining: (tokenId) => shop!.remaining(tokenId),
    newTopup: async (key, money, expectedAuto) => {
      const r = await createShopOrder(money, key, 'auto', baseFiat(), true, expectedAuto);
      if (r.kind === 'created' || r.kind === 'reused') return r.order;
      return r.kind === 'unavailable' ? r.error : 'Too many open top-ups.';
    },
    invoice: async (id) => (await gw.ensureQuote(id)).quote!.request,
    checkSoon: (id) => gw.checkSoon(id),
    pay: (c, invoice) => payInvoice(c, invoice),
    now: () => Date.now(),
    log: (line) => console.log(line),
    isClosed: () => closed,
  });

  const stable = RAILS.length
    ? new StableWatcher({ data: () => ledger.data, save: () => ledger.save(), now: () => Date.now(), log: (l) => console.log(l), rails: RAILS, lateMs: STABLE_LATE_MS })
    : undefined;

  const gwTickMs = options.intervals?.gwTickMs ?? 2_000;
  const notifyMs = options.intervals?.notifyMs ?? 2_000;
  const bitcoinScanMs = options.intervals?.bitcoinScanMs ?? 15_000;
  const stableTickMs = options.intervals?.stableTickMs ?? 5_000;
  const autoTopupMs = options.intervals?.autoTopupMs ?? AUTO_EVERY_MS;
  const funnelFlushMs = options.intervals?.funnelFlushMs ?? 60_000;
  const poolCheckMs = options.intervals?.poolCheckMs ?? 10 * 60_000;

  function track(p: Promise<unknown>, label?: string): void {
    const done = p.then(
      () => { inFlight.delete(done); },
      (err) => {
        inFlight.delete(done);
        if (label) console.error(`${label}:`, err);
      },
    );
    inFlight.add(done);
  }

  function schedule(ms: number, fn: () => void): void {
    if (!(ms > 0)) return;
    timers.push(setInterval(() => {
      if (!closed) fn();
    }, ms));
  }

  function startLoops(): void {
    if (loopsStarted || closed) return;
    loopsStarted = true;
    let ticking = false;
    schedule(gwTickMs, () => {
      if (ticking) return;
      ticking = true;
      track(gw.tick().finally(() => { ticking = false; }), 'gw.tick');
    });
    schedule(notifyMs, () => {
      track(notifyLoop(), 'notify');
    });
    let bitcoinScanning = false;
    if (bitcoin) {
      schedule(bitcoinScanMs, () => {
        if (bitcoinScanning) return;
        bitcoinScanning = true;
        track((async () => {
          try {
            await bitcoin.scan(ledger.data.orders, (order, receipt, late) => gw.serial(async () => {
              if (closed) return;
              const prevBitcoin = order.bitcoin ? { ...order.bitcoin } : undefined;
              const prevState = order.state;
              const prevPaid = order.paid;
              const prevNextAt = order.notify.nextAt;
              const prevLastError = order.lastError;
              recordBitcoin(order, receipt, late, Date.now());
              try {
                ledger.save();
              } catch (e) {
                order.bitcoin = prevBitcoin;
                order.state = prevState;
                order.paid = prevPaid;
                order.notify.nextAt = prevNextAt;
                order.lastError = prevLastError;
                throw e;
              }
            }));
          } catch {
            console.warn('Bitcoin wallet scan failed; retrying');
          } finally {
            bitcoinScanning = false;
          }
        })(), 'bitcoin.scan');
      });
    }
    let stableTicking = false;
    if (stable) {
      schedule(stableTickMs, () => {
        if (stableTicking) return;
        stableTicking = true;
        track(stable.tick().finally(() => { stableTicking = false; }), 'stable tick');
      });
    }
    if (shop) schedule(autoTopupMs, () => { track(auto.tick(), 'auto.tick'); });
    schedule(funnelFlushMs, () => funnel.flush());
    if (poolCheckMs > 0) {
      const checkPool = () => raceAbort(poolLeft(), forceCloseCtrl.signal).catch(() => {});
      track(checkPool(), 'poolLeft');
      schedule(poolCheckMs, () => { track(checkPool(), 'poolLeft'); });
    }
  }

  const server = http.createServer((req, res) => {
    if (req.socket && closingSockets.has(req.socket)) {
      req.socket.destroy();
      return;
    }
    const reqCtrl = new AbortController();
    const onAbort = () => {
      if (!res.writableEnded) reqCtrl.abort();
    };
    const onForceClose = () => reqCtrl.abort();
    res.once('close', onAbort);
    forceCloseCtrl.signal.addEventListener('abort', onForceClose, { once: true });
    if (forceCloseCtrl.signal.aborted) reqCtrl.abort();

    const p = handle(req, res, reqCtrl.signal)
      .catch((e) => {
        if (e instanceof BodyTooLargeError) {
          if (!res.headersSent) send(res, 413, { error: e.message });
          else {
            req.resume();
            if (res.socket && !res.socket.destroyed) res.socket.destroySoon();
          }
          return;
        }
        if (e instanceof BodyTimeoutError) {
          if (!res.headersSent) send(res, 408, { error: e.message });
          else if (res.socket && !res.socket.destroyed) res.socket.destroySoon();
          return;
        }
        if (e instanceof ShutdownAbortError) {
          if (!res.headersSent && !res.destroyed) send(res, 503, { error: 'Server shutting down. Please retry.' });
          else if (res.socket && !res.socket.destroyed) res.socket.destroySoon();
          return;
        }
        if (isClientAbortError(e, req, res)) return;
        console.error(e);
        if (!res.headersSent && !res.destroyed) send(res, 500, { error: 'internal server error' });
      })
      .finally(() => {
        res.off('close', onAbort);
        forceCloseCtrl.signal.removeEventListener('abort', onForceClose);
      });
    track(p, 'http');
  });

  async function listen(port = PORT, host?: string): Promise<{ port: number; url: string }> {
    if (closed) throw new Error('server closed');
    if (server.listening || listenInProgress) throw new Error('server already listening');
    listenInProgress = true;
    try {
      const tick = gw.tick();
      track(tick);
      await tick;
      if (closed) throw new Error('server closed');
      let resolveBind!: () => void;
      let rejectBind!: (err: Error) => void;
      const bind = new Promise<void>((resolve, reject) => {
        resolveBind = resolve;
        rejectBind = reject;
      });
      binding = bind;
      const onError = (err: Error) => {
        server.off('listening', onListening);
        rejectBind(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolveBind();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      try {
        if (host !== undefined) server.listen(port, host);
        else server.listen(port);
      } catch (err) {
        server.off('error', onError);
        server.off('listening', onListening);
        rejectBind(err as Error);
      }
      try {
        await bind;
      } finally {
        if (binding === bind) binding = undefined;
      }
      if (closed) {
        await close();
        throw new Error('server closed');
      }
      startLoops();
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      const rawHost = host ?? '127.0.0.1';
      const urlHost = rawHost.includes(':') && !rawHost.startsWith('[') ? `[${rawHost}]` : rawHost;
      return { port: actualPort, url: `http://${urlHost}:${actualPort}` };
    } finally {
      listenInProgress = false;
    }
  }

  function close(): Promise<void> {
    if (closePromise) return closePromise;
    closed = true;
    shutdownCtrl.abort();
    closePromise = (async () => {
      for (const t of timers) clearInterval(t);
      timers.length = 0;
      for (const ctrl of activeSse) ctrl.abort();
      activeSse.clear();
      if (binding) await binding.catch(() => {});
      if (server.listening) {
        server.closeIdleConnections();
        const graceTimer = setTimeout(() => {
          forceCloseCtrl.abort();
          server.closeAllConnections();
        }, closeGraceMs);
        graceTimer.unref();
        try {
          await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
        } finally {
          clearTimeout(graceTimer);
        }
      } else {
        forceCloseCtrl.abort();
      }
      while (inFlight.size > 0) {
        await Promise.allSettled([...inFlight]);
      }
      funnel.flush();
      gw.close?.();
      if (ownsLedgerLock) ledger.releaseLock();
    })();
    return closePromise;
  }

  function startupBanner(port: number): string {
    return `gateway on http://127.0.0.1:${port}  pid=${PID}  mint=${gw.mintUrl}${gw.mintReady ? '' : ' (degraded)'}  balance=${gw.balance()} sat  keyshop=${shop ? shop.url : 'off'}  network=${network ? network.file : 'off'}  stable=${RAILS.map((r) => r.id).join(',') || 'off'}`;
  }

  return {
    server,
    ledger,
    gateway: gw,
    listen,
    close,
    flush: () => funnel.flush(),
    startupBanner,
  };
}
