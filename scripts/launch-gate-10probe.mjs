#!/usr/bin/env node
// Sats4Tokens 10-Probe Pre-Launch Verification Harness (zero runtime dependencies, Node >= 22).
// Usage:
//   node scripts/launch-gate-10probe.mjs --base-url <url> [--json] [--strict-live] [--admin-key <key>] [--timeout-ms <ms>] [--max-buy-burst <n>]
//
// Exits:
//   0 = all active probes passed
//   1 = one or more probes failed
//   2 = invalid CLI arguments

import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const CJK_OR_FULLWIDTH_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;
const CNY_OR_YEN_RE = /\bCNY\b|\u00a5/i;
const LOCAL_PATH_RE = /(?:^|[\s"'=:(])(?:\/Users|\/home)\/[A-Za-z0-9._-]+/i;
const PLACEHOLDER_RE = /\bsats4tokens\.example\b|\brelayups\b/i;
const STACK_OR_INTERNAL_IP_RE = /(?:at\s+\S+\s+\(|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|127\.0\.0\.1:\d+|ECONNREFUSED)/i;
const MIN_HSTS_MAX_AGE = 15_552_000; // 180 days

export function formatUsage() {
  return [
    'Usage:',
    '  node scripts/launch-gate-10probe.mjs --base-url <url> [options]',
    '',
    'Options:',
    '  --base-url <url>        Target gateway origin (required, http:// or https://)',
    '  --json                  Emit machine-readable JSON summary to stdout',
    '  --strict-live           Enable Probe 10 (HTTPS + HSTS) and require healthy mint',
    '  --admin-key <key>       Optional ADMIN_KEY (or set ADMIN_KEY env) to verify x-admin-key 200',
    '  --order-id <id>         Optional existing PENDING order id for Probe 7 Cashu check',
    '  --timeout-ms <ms>       Per-request timeout in ms (default: 10000)',
    '  --max-buy-burst <n>     Number of $1 /api/buy calls to prove 429 rate cap (default: 5)',
    '  -h, --help              Show this help text',
  ].join('\n');
}

export function parseCliArgs(argv, env = process.env) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        'base-url': { type: 'string' },
        json: { type: 'boolean', default: false },
        'strict-live': { type: 'boolean', default: false },
        'admin-key': { type: 'string' },
        'order-id': { type: 'string' },
        'timeout-ms': { type: 'string' },
        'max-buy-burst': { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    throw new CliUsageError(err instanceof Error ? err.message : String(err));
  }

  const v = parsed.values;
  if (v.help) return { help: true };

  const rawUrl = (v['base-url'] ?? '').trim();
  if (!rawUrl) throw new CliUsageError('--base-url <url> is required');
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new CliUsageError(`Invalid --base-url: ${rawUrl}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new CliUsageError(`--base-url must use http:// or https:// (got ${url.protocol})`);
  }
  if (url.username || url.password) {
    throw new CliUsageError('--base-url must not embed credentials');
  }
  const baseUrl = url.origin + url.pathname.replace(/\/+$/, '');

  const timeoutMs = v['timeout-ms'] !== undefined ? Number(v['timeout-ms']) : 10_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120_000) {
    throw new CliUsageError('--timeout-ms must be an integer between 100 and 120000');
  }

  const maxBuyBurst = v['max-buy-burst'] !== undefined ? Number(v['max-buy-burst']) : 5;
  if (!Number.isInteger(maxBuyBurst) || maxBuyBurst < 2 || maxBuyBurst > 25) {
    throw new CliUsageError('--max-buy-burst must be an integer between 2 and 25');
  }

  const adminKey = (v['admin-key'] ?? env.ADMIN_KEY ?? '').trim() || undefined;
  const orderId = (v['order-id'] ?? '').trim() || undefined;
  const extraDenylist = (env.LAUNCH_GATE_DENYLIST ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  return {
    help: false,
    baseUrl,
    json: Boolean(v.json),
    strictLive: Boolean(v['strict-live']),
    adminKey,
    orderId,
    timeoutMs,
    maxBuyBurst,
    extraDenylist,
  };
}

export class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliUsageError';
  }
}

function isNonNegInt(n) {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0;
}

function redactSecret(text, secret) {
  if (!secret) return text;
  return text.split(secret).join('[REDACTED]');
}

function extractMetaMap(html) {
  const metas = new Map();
  for (const match of html.matchAll(/<meta\b([^>]+)>/gi)) {
    const attrs = match[1];
    const kv = {};
    for (const a of attrs.matchAll(/([a-zA-Z0-9:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)) {
      kv[a[1].toLowerCase()] = a[2] ?? a[3] ?? a[4] ?? '';
    }
    const key = (kv.property || kv.name || '').toLowerCase();
    if (key && kv.content !== undefined && !metas.has(key)) {
      metas.set(key, kv.content.trim());
    }
  }
  return metas;
}

function extractTitle(html) {
  const m = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  return m ? m[1].trim() : '';
}

function checkCleanText(label, text, extraDenylist = []) {
  const issues = [];
  if (CJK_OR_FULLWIDTH_RE.test(text)) issues.push(`${label} contains CJK or fullwidth characters`);
  if (CNY_OR_YEN_RE.test(text)) issues.push(`${label} contains CNY or yen symbol`);
  if (LOCAL_PATH_RE.test(text)) issues.push(`${label} contains local home directory path`);
  if (PLACEHOLDER_RE.test(text)) issues.push(`${label} contains placeholder/legacy domain reference`);
  const lower = text.toLowerCase();
  for (const term of extraDenylist) {
    if (term && lower.includes(term)) issues.push(`${label} contains denylisted term`);
  }
  return issues;
}

async function httpReq(fetchImpl, baseUrl, pathname, opts = {}) {
  const target = new URL(pathname, baseUrl + '/').toString();
  const res = await fetchImpl(target, {
    method: opts.method ?? 'GET',
    headers: opts.headers,
    body: opts.body,
    redirect: opts.redirect ?? 'manual',
    signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
  });
  let buf;
  if (opts.binary) {
    buf = Buffer.from(await res.arrayBuffer());
  }
  const text = opts.binary ? '' : await res.text();
  let json = null;
  if (!opts.binary && text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: res.status, headers: res.headers, text, json, buf, url: target };
}

async function runProbe(id, name, fn, secretToRedact) {
  const t0 = Date.now();
  try {
    const out = await fn();
    const status = out.status ?? 'pass';
    return {
      id,
      name,
      status,
      durationMs: Date.now() - t0,
      detail: redactSecret(String(out.detail ?? ''), secretToRedact),
      evidence: out.evidence ?? {},
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      id,
      name,
      status: 'fail',
      durationMs: Date.now() - t0,
      detail: redactSecret(msg, secretToRedact),
      evidence: {},
    };
  }
}

export async function runLaunchGate(options) {
  const {
    baseUrl,
    strictLive = false,
    adminKey,
    orderId: explicitOrderId,
    timeoutMs = 10_000,
    maxBuyBurst = 5,
    extraDenylist = [],
    fetchImpl = globalThis.fetch,
  } = options;

  const startedAt = Date.now();
  const req = (pathname, opts = {}) => httpReq(fetchImpl, baseUrl, pathname, { timeoutMs, ...opts });
  const ctx = {
    createdOrderId: undefined,
    existingPendingOrderId: undefined,
    healthz: undefined,
  };

  const probes = [];

  // Probe 1: /healthz 200 + JSON sanity
  probes.push(
    await runProbe(
      1,
      'healthz',
      async () => {
        const r = await req('/healthz');
        if (r.status !== 200) throw new Error(`Expected HTTP 200, got ${r.status}`);
        const d = r.json;
        if (!d || typeof d !== 'object' || Array.isArray(d)) {
          throw new Error('Expected JSON object body from /healthz');
        }
        if (d.status !== 'ok') throw new Error(`Expected status="ok", got ${JSON.stringify(d.status)}`);
        if (typeof d.degraded !== 'boolean' || typeof d.mintReady !== 'boolean') {
          throw new Error('Missing boolean degraded/mintReady fields');
        }
        if (!isNonNegInt(d.stableRails)) throw new Error('stableRails must be a non-negative integer');
        const oo = d.openOrders;
        if (
          !oo ||
          typeof oo !== 'object' ||
          !isNonNegInt(oo.pending) ||
          !isNonNegInt(oo.settling) ||
          !isNonNegInt(oo.paidWithoutDelivery) ||
          !isNonNegInt(oo.needsRefund)
        ) {
          throw new Error('openOrders missing valid non-negative integer counters');
        }
        if (strictLive && (d.degraded || !d.mintReady)) {
          throw new Error(`--strict-live requires mintReady=true and degraded=false (got degraded=${d.degraded}, mintReady=${d.mintReady})`);
        }
        ctx.healthz = d;
        return {
          status: 'pass',
          detail: `HTTP 200 ok (degraded=${d.degraded}, mintReady=${d.mintReady}, stableRails=${d.stableRails}, pending=${oo.pending}, settling=${oo.settling})`,
          evidence: { status: r.status, degraded: d.degraded, mintReady: d.mintReady, stableRails: d.stableRails, openOrders: oo },
        };
      },
      adminKey,
    ),
  );

  // Probe 2: Security & CSP headers
  probes.push(
    await runProbe(
      2,
      'security_headers',
      async () => {
        const checked = {};
        for (const route of ['/', '/buy']) {
          const r = await req(route);
          if (r.status !== 200) throw new Error(`${route} returned HTTP ${r.status}`);
          const csp = (r.headers.get('content-security-policy') ?? '').trim();
          const xcto = (r.headers.get('x-content-type-options') ?? '').trim().toLowerCase();
          const xfo = (r.headers.get('x-frame-options') ?? '').trim().toUpperCase();
          const rp = (r.headers.get('referrer-policy') ?? '').trim().toLowerCase();
          const missing = [];
          if (!csp) missing.push('content-security-policy');
          if (xcto !== 'nosniff') missing.push(`x-content-type-options!=nosniff (${xcto || 'missing'})`);
          if (xfo !== 'DENY' && xfo !== 'SAMEORIGIN') missing.push(`x-frame-options!=DENY|SAMEORIGIN (${xfo || 'missing'})`);
          if (rp !== 'no-referrer') missing.push(`referrer-policy!=no-referrer (${rp || 'missing'})`);
          if (missing.length) throw new Error(`${route} header failure: ${missing.join(', ')}`);
          if (!/default-src\s+[^;]*'self'/i.test(csp)) {
            throw new Error(`${route} CSP missing default-src 'self'`);
          }
          if (!/frame-ancestors\s+'none'/i.test(csp) && !/frame-ancestors\s+'self'/i.test(csp)) {
            throw new Error(`${route} CSP missing strict frame-ancestors ('none' or 'self')`);
          }
          if (/unsafe-eval/i.test(csp)) {
            throw new Error(`${route} CSP must not permit unsafe-eval`);
          }
          checked[route] = { xcto, xfo, rp, cspPresent: true };
        }
        return {
          status: 'pass',
          detail: 'CSP (default-src self + frame-ancestors), X-Content-Type-Options, X-Frame-Options, Referrer-Policy verified on / and /buy',
          evidence: checked,
        };
      },
      adminKey,
    ),
  );

  // Probe 3: /guide/zh -> 302 clean redirect
  probes.push(
    await runProbe(
      3,
      'guide_zh_redirect',
      async () => {
        const r = await req('/guide/zh', { redirect: 'manual' });
        if (r.status !== 302) throw new Error(`Expected HTTP 302 for /guide/zh, got ${r.status}`);
        const location = (r.headers.get('location') ?? '').trim();
        let resolvedPath = location;
        if (/^https?:\/\//i.test(location)) {
          const locUrl = new URL(location);
          const baseOrigin = new URL(baseUrl).origin;
          if (locUrl.origin !== baseOrigin) {
            throw new Error(`/guide/zh redirected off-origin to ${locUrl.origin}`);
          }
          resolvedPath = locUrl.pathname + locUrl.search;
        }
        if (resolvedPath !== '/guide') {
          throw new Error(`Expected Location=/guide, got ${JSON.stringify(location)}`);
        }
        const rp = (r.headers.get('referrer-policy') ?? '').trim().toLowerCase();
        if (rp !== 'no-referrer') {
          throw new Error(`Expected referrer-policy=no-referrer on /guide/zh redirect, got ${rp || 'missing'}`);
        }
        return {
          status: 'pass',
          detail: `HTTP 302 -> ${location} (referrer-policy=no-referrer)`,
          evidence: { status: r.status, location, referrerPolicy: rp },
        };
      },
      adminKey,
    ),
  );

  // Probe 4: /api/shop?currency=cny -> 400 rejection
  probes.push(
    await runProbe(
      4,
      'cny_currency_reject',
      async () => {
        const shopRes = await req('/api/shop?currency=cny');
        if (shopRes.status !== 400) {
          throw new Error(`Expected HTTP 400 for /api/shop?currency=cny, got ${shopRes.status}`);
        }
        if (STACK_OR_INTERNAL_IP_RE.test(shopRes.text)) {
          throw new Error('/api/shop?currency=cny error leaked internal details');
        }
        const buyRes = await req('/api/buy', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ money: '10', currency: 'cny' }),
        });
        if (buyRes.status !== 400) {
          throw new Error(`Expected HTTP 400 for POST /api/buy currency=cny, got ${buyRes.status}`);
        }
        return {
          status: 'pass',
          detail: 'GET /api/shop?currency=cny -> 400 and POST /api/buy currency=cny -> 400',
          evidence: { shopStatus: shopRes.status, buyStatus: buyRes.status },
        };
      },
      adminKey,
    ),
  );

  // Probe 5: /api/buy invalid/oversized/rate-limit rejection without locking pool
  probes.push(
    await runProbe(
      5,
      'buy_abuse_guard',
      async () => {
        const beforeHealth = await req('/healthz');
        const pendingBefore = beforeHealth.json?.openOrders?.pending;
        if (!isNonNegInt(pendingBefore)) {
          throw new Error('Cannot read openOrders.pending from /healthz before /api/buy checks');
        }

        const badTier = await req('/api/buy', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ money: '999999', currency: 'usd' }),
        });
        if (badTier.status !== 400) {
          throw new Error(`Expected HTTP 400 for invalid tier 999999, got ${badTier.status}`);
        }

        const badJson = await req('/api/buy', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{not-valid-json',
        });
        if (badJson.status !== 400) {
          throw new Error(`Expected HTTP 400 for malformed JSON body, got ${badJson.status}`);
        }

        const bigPayload = JSON.stringify({ money: '1', currency: 'usd', pad: 'x'.repeat(70 * 1024) });
        const oversized = await req('/api/buy', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: bigPayload,
        });
        if (oversized.status !== 413) {
          throw new Error(`Expected HTTP 413 for >64 KiB payload, got ${oversized.status}`);
        }

        const afterInvalidHealth = await req('/healthz');
        const pendingAfterInvalid = afterInvalidHealth.json?.openOrders?.pending;
        if (!isNonNegInt(pendingAfterInvalid) || pendingAfterInvalid > pendingBefore) {
          throw new Error(
            `Rejected /api/buy probes locked pool orders (pending ${pendingBefore} -> ${pendingAfterInvalid})`,
          );
        }

        const burstStatuses = [];
        const createdIds = [];
        for (let i = 0; i < maxBuyBurst; i++) {
          const r = await req('/api/buy', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ money: '1', currency: 'usd' }),
          });
          burstStatuses.push(r.status);
          if (r.status === 200 && typeof r.json?.id === 'string' && r.json.id) {
            createdIds.push(r.json.id);
          } else if (r.status >= 500) {
            throw new Error(`Unexpected 5xx (${r.status}) during /api/buy burst check`);
          }
        }
        const rateLimitedCount = burstStatuses.filter((s) => s === 429).length;
        if (rateLimitedCount === 0) {
          throw new Error(
            `Expected per-IP 429 rate-limit during ${maxBuyBurst}x /api/buy burst; got statuses [${burstStatuses.join(', ')}]`,
          );
        }
        const afterBurstHealth = await req('/healthz');
        const pendingAfterBurst = afterBurstHealth.json?.openOrders?.pending;
        if (!isNonNegInt(pendingAfterBurst)) {
          throw new Error('Cannot read openOrders.pending after /api/buy burst');
        }
        if (pendingAfterBurst - pendingBefore > createdIds.length) {
          throw new Error(
            `Pending pool orders jumped by ${pendingAfterBurst - pendingBefore} despite only ${createdIds.length} accepted buys`,
          );
        }
        if (createdIds.length > 0) ctx.createdOrderId = createdIds[0];

        return {
          status: 'pass',
          detail: `invalid=400, badJson=400, oversized=413 (0 pool lock), burst=${burstStatuses.join('/')} (${rateLimitedCount}x 429)`,
          evidence: {
            badTier: badTier.status,
            badJson: badJson.status,
            oversized: oversized.status,
            pendingBefore,
            pendingAfterInvalid,
            pendingAfterBurst,
            burstStatuses,
          },
        };
      },
      adminKey,
    ),
  );

  // Probe 6: /admin rejects ?key= query-param auth and enforces x-admin-key header
  probes.push(
    await runProbe(
      6,
      'admin_header_auth',
      async () => {
        const probeSecret = adminKey || 'synthetic-probe-admin-key-0123456789';
        const noAuth = await req('/admin');
        if (noAuth.status !== 403) {
          throw new Error(`Expected HTTP 403 for unauthenticated /admin, got ${noAuth.status}`);
        }
        const queryOnly = await req(`/admin?key=${encodeURIComponent(probeSecret)}`);
        if (queryOnly.status !== 403) {
          throw new Error(`Expected HTTP 403 rejecting /admin?key=... query-param auth, got ${queryOnly.status}`);
        }
        const wrongHeader = await req('/admin', { headers: { 'x-admin-key': 'wrong-probe-key-invalid' } });
        if (wrongHeader.status !== 403) {
          throw new Error(`Expected HTTP 403 for invalid x-admin-key header, got ${wrongHeader.status}`);
        }
        const withdrawQuery = await req(`/admin/withdraw?key=${encodeURIComponent(probeSecret)}`, { method: 'POST' });
        if (withdrawQuery.status !== 403) {
          throw new Error(`Expected HTTP 403 rejecting /admin/withdraw?key=..., got ${withdrawQuery.status}`);
        }

        let headerVerified = false;
        if (adminKey) {
          const queryPlusHeader = await req(`/admin?key=${encodeURIComponent(adminKey)}`, {
            headers: { 'x-admin-key': adminKey },
          });
          if (queryPlusHeader.status !== 403) {
            throw new Error(`Expected HTTP 403 when ?key= is present alongside x-admin-key, got ${queryPlusHeader.status}`);
          }
          const headerOnly = await req('/admin', { headers: { 'x-admin-key': adminKey } });
          if (headerOnly.status !== 200) {
            throw new Error(`Expected HTTP 200 for valid x-admin-key header on /admin, got ${headerOnly.status}`);
          }
          if (typeof headerOnly.json?.balance !== 'number' || !Array.isArray(headerOnly.json?.orders)) {
            throw new Error('Authenticated /admin response missing balance/orders payload');
          }
          const reusable = headerOnly.json.orders.find((o) => o && o.state === 'PENDING' && typeof o.id === 'string');
          if (reusable) ctx.existingPendingOrderId = reusable.id;
          headerVerified = true;
        }

        return {
          status: 'pass',
          detail: headerVerified
            ? 'Unauth=403, ?key= rejected=403 (alone & with header), valid x-admin-key=200'
            : 'Unauth=403, ?key= rejected=403, wrong x-admin-key=403 (pass --admin-key to also verify 200)',
          evidence: {
            noAuth: noAuth.status,
            queryOnly: queryOnly.status,
            wrongHeader: wrongHeader.status,
            withdrawQuery: withdrawQuery.status,
            headerVerified,
          },
        };
      },
      adminKey,
    ),
  );

  // Probe 7: Cashu malformed proof rejected cleanly without SETTLING pool lock
  probes.push(
    await runProbe(
      7,
      'cashu_malformed_no_settling',
      async () => {
        let orderId = ctx.createdOrderId || explicitOrderId || ctx.existingPendingOrderId;
        if (!orderId) {
          const mk = await req('/api/buy', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ money: '1', currency: 'usd' }),
          });
          if (mk.status === 200 && typeof mk.json?.id === 'string') {
            orderId = mk.json.id;
          }
        }
        if (!orderId) {
          throw new Error('Unable to obtain an open order ID to probe /api/order/:id/token');
        }

        const beforeHealth = await req('/healthz');
        const settlingBefore = beforeHealth.json?.openOrders?.settling;
        if (!isNonNegInt(settlingBefore)) {
          throw new Error('Cannot read openOrders.settling from /healthz before Cashu probe');
        }

        const badTokens = ['cashuBnotatoken', 'cashuAeyJ0b2tlbiI6W119'];
        const statuses = [];
        for (const tok of badTokens) {
          const r = await req(`/api/order/${encodeURIComponent(orderId)}/token`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ token: tok }),
          });
          statuses.push(r.status);
          if (r.status !== 400) {
            throw new Error(`Expected HTTP 400 for malformed Cashu token, got ${r.status}`);
          }
        }

        const ordRes = await req(`/api/order/${encodeURIComponent(orderId)}`);
        if (ordRes.status !== 200) {
          throw new Error(`Expected HTTP 200 reading order ${orderId}, got ${ordRes.status}`);
        }
        if (ordRes.json?.state !== 'PENDING') {
          throw new Error(`Order ${orderId} changed state to ${JSON.stringify(ordRes.json?.state)} after malformed Cashu proof`);
        }

        const afterHealth = await req('/healthz');
        const settlingAfter = afterHealth.json?.openOrders?.settling;
        if (!isNonNegInt(settlingAfter) || settlingAfter !== settlingBefore) {
          throw new Error(`openOrders.settling changed (${settlingBefore} -> ${settlingAfter}) after malformed Cashu proof`);
        }

        return {
          status: 'pass',
          detail: `Malformed Cashu proofs rejected (${statuses.join('/')}), order remained PENDING, settling=${settlingAfter}`,
          evidence: { statuses, orderState: ordRes.json.state, settlingBefore, settlingAfter },
        };
      },
      adminKey,
    ),
  );

  // Probe 8: Homepage HTML/meta/OG clean-domain scan
  probes.push(
    await runProbe(
      8,
      'homepage_clean_domain',
      async () => {
        const home = await req('/');
        if (home.status !== 200) throw new Error(`GET / returned HTTP ${home.status}`);
        if (!(home.headers.get('content-type') ?? '').toLowerCase().includes('text/html')) {
          throw new Error(`GET / expected text/html, got ${home.headers.get('content-type')}`);
        }
        const buy = await req('/buy');
        if (buy.status !== 200) throw new Error(`GET /buy returned HTTP ${buy.status}`);

        const issues = [
          ...checkCleanText('GET /', home.text, extraDenylist),
          ...checkCleanText('GET /buy', buy.text, extraDenylist),
        ];

        const title = extractTitle(home.text);
        if (!title) issues.push('GET / missing non-empty <title>');
        const metas = extractMetaMap(home.text);
        for (const requiredKey of ['description', 'og:title', 'og:description', 'og:url', 'og:image', 'og:type']) {
          if (!metas.get(requiredKey)) issues.push(`GET / missing meta ${requiredKey}`);
        }
        if ((metas.get('twitter:card') ?? '').toLowerCase() !== 'summary_large_image') {
          issues.push(`GET / twitter:card must be summary_large_image (got ${metas.get('twitter:card') || 'missing'})`);
        }

        let ogImagePath = '';
        for (const urlKey of ['og:url', 'og:image']) {
          const val = metas.get(urlKey);
          if (val) {
            try {
              const parsed = new URL(val);
              if (parsed.protocol !== 'https:') issues.push(`${urlKey} must use https:// (${val})`);
              if (parsed.hostname.endsWith('.example')) issues.push(`${urlKey} uses .example host (${val})`);
              if (urlKey === 'og:image') ogImagePath = parsed.pathname;
            } catch {
              issues.push(`${urlKey} is not a valid absolute URL (${val})`);
            }
          }
        }

        if (ogImagePath) {
          const imgRes = await req(ogImagePath, { binary: true });
          const ctype = (imgRes.headers.get('content-type') ?? '').toLowerCase();
          if (imgRes.status !== 200 || !ctype.startsWith('image/') || !imgRes.buf || imgRes.buf.length < 100) {
            issues.push(`og:image asset ${ogImagePath} unhealthy (status=${imgRes.status}, type=${ctype}, bytes=${imgRes.buf?.length ?? 0})`);
          }
        }

        if (issues.length) throw new Error(issues.join('; '));
        return {
          status: 'pass',
          detail: `Clean-domain HTML & OG verified (title="${title.slice(0, 48)}", og:image=${ogImagePath} 200 OK)`,
          evidence: {
            title,
            ogUrl: metas.get('og:url'),
            ogImage: metas.get('og:image'),
            twitterCard: metas.get('twitter:card'),
          },
        };
      },
      adminKey,
    ),
  );

  // Probe 9: robots.txt & sitemap.xml / public asset integrity
  probes.push(
    await runProbe(
      9,
      'robots_sitemap_assets',
      async () => {
        const issues = [];

        const robots = await req('/robots.txt');
        const robotsType = (robots.headers.get('content-type') ?? '').toLowerCase();
        if (robots.status !== 200) issues.push(`/robots.txt returned HTTP ${robots.status}`);
        else {
          if (!robotsType.includes('text/plain')) issues.push(`/robots.txt unexpected content-type ${robotsType}`);
          if (!/user-agent:\s*\*/i.test(robots.text)) issues.push('/robots.txt missing User-agent: *');
          if (!/disallow:\s*\/admin/i.test(robots.text)) issues.push('/robots.txt missing Disallow: /admin');
          if (!/disallow:\s*\/pay\//i.test(robots.text)) issues.push('/robots.txt missing Disallow: /pay/');
          issues.push(...checkCleanText('/robots.txt', robots.text, extraDenylist));
        }

        const sitemap = await req('/sitemap.xml');
        const sitemapType = (sitemap.headers.get('content-type') ?? '').toLowerCase();
        if (sitemap.status !== 200) issues.push(`/sitemap.xml returned HTTP ${sitemap.status}`);
        else {
          if (!sitemapType.includes('xml')) issues.push(`/sitemap.xml unexpected content-type ${sitemapType}`);
          if (!/<urlset\b/i.test(sitemap.text) || !/<loc>https?:\/\//i.test(sitemap.text)) {
            issues.push('/sitemap.xml missing valid <urlset>/<loc> entries');
          }
          if (/<loc>[^<]*(\/admin|\/pay\/)/i.test(sitemap.text)) {
            issues.push('/sitemap.xml must not expose /admin or /pay/ URLs');
          }
          issues.push(...checkCleanText('/sitemap.xml', sitemap.text, extraDenylist));
        }

        const assets = [
          { path: '/og-card.png', prefix: 'image/' },
          { path: '/favicon.svg', prefix: 'image/svg+xml' },
          { path: '/mark.svg', prefix: 'image/svg+xml' },
          { path: '/style.css', prefix: 'text/css' },
          { path: '/chat.css', prefix: 'text/css' },
        ];
        const assetResults = {};
        for (const a of assets) {
          const r = await req(a.path, { binary: true });
          const ct = (r.headers.get('content-type') ?? '').toLowerCase();
          const bytes = r.buf?.length ?? 0;
          assetResults[a.path] = { status: r.status, contentType: ct, bytes };
          if (r.status !== 200 || !ct.startsWith(a.prefix) || bytes === 0) {
            issues.push(`asset ${a.path} failed (status=${r.status}, type=${ct}, bytes=${bytes})`);
          }
        }

        if (issues.length) throw new Error(issues.join('; '));
        return {
          status: 'pass',
          detail: `robots.txt, sitemap.xml, and ${assets.length} public assets verified HTTP 200`,
          evidence: { robotsStatus: robots.status, sitemapStatus: sitemap.status, assets: assetResults },
        };
      },
      adminKey,
    ),
  );

  // Probe 10: Optional --strict-live TLS/HSTS check
  probes.push(
    await runProbe(
      10,
      'strict_live_tls_hsts',
      async () => {
        if (!strictLive) {
          return {
            status: 'skip',
            detail: 'Skipped (pass --strict-live to enforce HTTPS + HSTS)',
            evidence: { strictLive: false },
          };
        }
        const parsed = new URL(baseUrl);
        if (parsed.protocol !== 'https:') {
          throw new Error(`--strict-live requires https:// base-url (got ${parsed.protocol})`);
        }
        const r = await req('/');
        if (r.status !== 200) throw new Error(`HTTPS GET / returned HTTP ${r.status}`);
        const hsts = (r.headers.get('strict-transport-security') ?? '').trim();
        if (!hsts) throw new Error('Missing Strict-Transport-Security header under --strict-live');
        const m = hsts.match(/max-age=(\d+)/i);
        const maxAge = m ? Number(m[1]) : 0;
        if (!Number.isFinite(maxAge) || maxAge < MIN_HSTS_MAX_AGE) {
          throw new Error(`Strict-Transport-Security max-age (${maxAge}) must be >= ${MIN_HSTS_MAX_AGE}`);
        }
        return {
          status: 'pass',
          detail: `HTTPS verified with Strict-Transport-Security: ${hsts}`,
          evidence: { protocol: parsed.protocol, hsts, maxAge },
        };
      },
      adminKey,
    ),
  );

  const passed = probes.filter((p) => p.status === 'pass').length;
  const failed = probes.filter((p) => p.status === 'fail').length;
  const skipped = probes.filter((p) => p.status === 'skip').length;

  return {
    ok: failed === 0,
    baseUrl,
    strictLive,
    passed,
    failed,
    skipped,
    durationMs: Date.now() - startedAt,
    probes,
  };
}

function formatTextReport(report) {
  const lines = [
    `Sats4Tokens 10-Probe Pre-Launch Gate — ${report.baseUrl}${report.strictLive ? ' [strict-live]' : ''}`,
    '',
  ];
  for (const p of report.probes) {
    const icon = p.status === 'pass' ? 'PASS' : p.status === 'skip' ? 'SKIP' : 'FAIL';
    lines.push(`[${icon}] #${String(p.id).padStart(2, '0')} ${p.name.padEnd(28)} (${p.durationMs}ms) ${p.detail}`);
  }
  lines.push('');
  lines.push(
    `Result: ${report.ok ? 'LAUNCH_GATE_PASS' : 'LAUNCH_GATE_FAIL'} (${report.passed} passed, ${report.failed} failed, ${report.skipped} skipped, ${report.durationMs}ms)`,
  );
  return lines.join('\n') + '\n';
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  let opts;
  try {
    opts = parseCliArgs(argv, env);
  } catch (err) {
    if (err instanceof CliUsageError) {
      process.stderr.write(`Error: ${err.message}\n\n${formatUsage()}\n`);
      return 2;
    }
    throw err;
  }
  if (opts.help) {
    process.stdout.write(`${formatUsage()}\n`);
    return 0;
  }
  const report = await runLaunchGate(opts);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatTextReport(report));
  }
  return report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const code = await main(process.argv.slice(2), process.env);
  process.exit(code);
}
