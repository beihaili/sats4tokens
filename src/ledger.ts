// Order ledger. Pure logic + one durable save(); no network here.
//
// Exactly-once crediting rests on three rules:
//   * out_trade_no is the idempotency key: a resubmit with the same money returns the same order,
//     with different money it is rejected.
//   * Write-ahead: before ANY request that makes the mint sign for us, the order records the
//     deterministic counter range it will use (settle.counter/count), and the cursor moves past it.
//     That save happens BEFORE the mint call.
//   * Recovery only goes through decideSettle(): NUT-09 restore of that exact counter range tells us
//     whether the mint already signed. Either we find the proofs, or it is safe to retry with the same
//     counter (identical blinded messages, so at most one signing can ever count).
// Notify is at-least-once with backoff; new-api's RechargeEpay is idempotent on its side.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { Params } from './epay.ts';
import type { ApiKey } from './keyshop.ts';
import type { AutoSend, AutoTopup } from './autotopup.ts';
import { isPrivateOrReservedIp, isReservedHostName } from './nwc.ts';

export type OrderState = 'PENDING' | 'SETTLING' | 'PAID' | 'EXPIRED';
/** Paid through the mint (sats). These go through Settle's write-ahead; stablecoins never touch the mint. */
export type MintVia = 'lightning' | 'cashu';
/** Paid on chain: a rail id from chain.ts, e.g. 'tron-usdt', 'base-usdc', 'solana-usdc'. */
export type StableVia = `${string}-usdt` | `${string}-usdc`;
/** 'proof': a free trial key for a signed bitcoin address (btcproof.ts), nothing received. */
export type Via = MintVia | StableVia | 'bitcoin' | 'proof';

export interface Settle {
  via: MintVia;
  keysetId: string;
  counter: number; // first deterministic counter of our outputs
  count: number; // how many outputs
  token?: string; // cashu path only: the customer's token (bearer until our swap lands)
  startedAt: number;
}

export interface Order {
  id: string; // our trade_no
  outTradeNo: string; // merchant's order id (new-api: USR{uid}NO…)
  pid: string;
  type: string;
  name: string;
  money: string; // fiat, exactly as the merchant sent it ("73.00")
  notifyUrl: string;
  returnUrl: string;
  fiat: string;
  purchase?: { currency: string; amount: string; accountRate: number }; // customer denomination, locked at creation
  btcPrice: number; // fiat per BTC, locked at creation
  sats: number; // amount due
  createdAt: number;
  expiresAt: number;
  quote?: { id: string; request: string };
  state: OrderState;
  settle?: Settle;
  lastError?: string; // shown on the checkout page (e.g. "token already spent")
  // stablecoin payments: sats 0 and `amount` = USD received (all transfers), `token`, the last `tx`
  paid?: { at: number; via: Via; sats: number; fee: number; amount?: string; token?: string; tx?: string };
  tokenHash?: string; // cashu path: tokenFingerprint() of the token that paid, so a retried POST gets the same answer
  notify: { done: boolean; attempts: number; nextAt: number; lastError?: string; doneAt?: number };
  // Key shop orders (no merchant): "notify" is the step that creates the API key in new-api ('key') or adds the paid
  // quota to a key sold earlier ('keytopup').
  kind?: 'key' | 'keytopup';
  bonus?: number; // key shop: extra quota in percent of `money` (KEY_BONUS tier), locked when the order is made
  ref?: string; // key shop: where the buyer came from (`?ref=` on the homepage, cleanRef), 'auto' for auto top-ups
  apiKey?: ApiKey; // BEARER: whoever has it spends the quota; shown only to the order's own page
  topup?: Topup;
  auto?: AutoTopup; // key orders: auto top-up over Nostr Wallet Connect (holds a BEARER connection string)
  bitcoin?: { address: string; need: number; received: number; confirmations: number; review?: string };
  stable?: StableOrder; // USDT/USDC on chain (stable.ts): created when the buyer picks a network
}

/** An amount to send on one rail, locked when the buyer picked it. Amounts are unique per rail among waiting orders. */
export interface StableQuote {
  rail: string; // chain.ts Rail id
  amount: string; // "5.42" (USD, 2 decimals): what the page tells the buyer to send
  units: string; // the same in the token's smallest unit (bigint as a string)
  decimals: number;
  address: string; // where to (our receiving address on that network, public)
  at: number;
}

/** A confirmed transfer to us, counted once (by `key`): on an order, or in LedgerData.stable.unmatched. */
export interface StablePayment {
  rail: string;
  key: string; // tx (+ log index on EVM): never counted twice
  tx: string;
  units: string;
  decimals: number;
  at: number; // block time
  from?: string;
  countedAt: number;
}

export interface StableOrder {
  usdPerFiat: number; // locked at the first quote: amount = money × this, rounded up to the cent
  quotes: StableQuote[];
  payments: StablePayment[];
  seen?: { rail: string; tx: string; amount: string; confirmations: number; need: number }; // waiting for confirmations
  credited?: string; // micro-USD this order was settled for (min(received, due)), set when it turned PAID
  ratio?: number; // underpaid key shop order: the share of its credit it gets (received / due)
  overpaid?: string; // USD received beyond what was credited (a human refunds it)
  hold?: string; // needs a human: a merchant (console) order paid short is NOT notified
}
/**
 * A top-up of a key sold earlier. Its page never shows the key (only `keyHint`), so the link can be sent to someone
 * else to pay. Exactly once rests on new-api keeping `remain_quota + used_quota` = all quota ever given to the token
 * (calls move quota from one to the other): `base` is that total before this top-up, saved together with `add`
 * before anything is changed in new-api, so a retry after a crash adds only what is still missing (decideTopup).
 */
export interface Topup {
  of: string; // id of the key order (a capability: never sent to this order's page)
  tokenId: number;
  keyHint: string; // "sk-…a1b2"
  base?: number; // token's remain + used before this top-up (write-ahead, with `add`)
  add?: number; // quota this top-up adds
  applied?: { at: number; remaining: number }; // the key's balance (FIAT) right after
  needsRefund?: string; // couldn't be applied (key deleted in new-api): paid, credited nowhere; a human refunds
  auto?: AutoSend; // made by auto top-up: was its invoice sent to the customer's wallet, and what it said
}

export interface LedgerData {
  version: 1;
  nextCounter: number; // next unused deterministic counter (positive: 0 means "auto" in cashu-ts)
  orders: Order[];
  proofs: string[]; // serializeProofs() output — BEARER MONEY, never commit data/
  stable?: {
    cursors: Record<string, number>; // EVM rails: next block to scan
    unmatched: StablePayment[]; // confirmed transfers no order could claim (wrong network, odd amount): a human sorts them out
  };
  // trial keys for bitcoin holders (btcproof.ts): `secret` keys the challenge HMAC and the address tags; claims hold
  // addressTag() only (never the address), so the ledger can't say which address got which key
  proof?: { secret: string; claims: { tag: string; at: number }[] };
  // free chat (free.ts): the UTC day its token was last reset to the daily budget, so a restart doesn't reset it again
  free?: { day?: string };
}

export const emptyLedger = (): LedgerData => ({ version: 1, nextCounter: 1, orders: [], proofs: [] });

const STALE_CORRUPT_LOCK_MS = 5_000;
const LOCK_MAX_ATTEMPTS = 3;
const SAVE_MAX_ATTEMPTS = 3;
const LOCK_MAX_BYTES = 4_096;
const activeDataDirLocks = new Set<DataDirLock>();
let exitHookRegistered = false;

/** Fail-closed lookup for O_NOFOLLOW; never silently downgrades to 0. */
export function requireNoFollowFlag(constants: { O_NOFOLLOW?: unknown } = fs.constants): number {
  if (typeof constants.O_NOFOLLOW !== 'number' || constants.O_NOFOLLOW === 0) {
    throw new Error('Platform does not support fs.constants.O_NOFOLLOW; refusing unsafe file open');
  }
  return constants.O_NOFOLLOW;
}

function registerLockExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.on('exit', () => {
    for (const lock of [...activeDataDirLocks]) lock.release();
  });
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

interface LockFileRecord {
  pid: number;
  token: string;
  acquiredAt: number;
}

function parseLockRecord(raw: string): LockFileRecord | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<LockFileRecord>;
    if (
      parsed
      && typeof parsed.pid === 'number'
      && Number.isSafeInteger(parsed.pid)
      && parsed.pid > 0
      && typeof parsed.token === 'string'
      && parsed.token.length > 0
    ) {
      return {
        pid: parsed.pid,
        token: parsed.token,
        acquiredAt: typeof parsed.acquiredAt === 'number' ? parsed.acquiredAt : 0,
      };
    }
  } catch {
    // Corrupt or half-written lockfile.
  }
  return undefined;
}

/** Open and read an existing lockfile without following symlinks or blocking on FIFOs. */
function readRegularLockFile(lockPath: string): { raw: string; stat: fs.Stats } | undefined {
  const flags = fs.constants.O_RDONLY | requireNoFollowFlag() | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(lockPath, flags);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    if (code === 'ELOOP') {
      throw new Error(`DATA_DIR lock path must not be a symlink (${lockPath})`);
    }
    throw e;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`DATA_DIR lock path must be a regular file (${lockPath})`);
    }
    if (stat.size > LOCK_MAX_BYTES) {
      throw new Error(`DATA_DIR lock file unexpectedly large (${lockPath})`);
    }
    const buf = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = fs.readSync(fd, buf, offset, stat.size - offset, offset);
      if (!(n > 0)) break;
      offset += n;
    }
    return { raw: buf.subarray(0, offset).toString('utf8'), stat };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

function acquireReclaimGate(reclaimPath: string): string | undefined {
  const token = randomBytes(8).toString('hex');
  const payload = Buffer.from(JSON.stringify({ pid: process.pid, token, acquiredAt: Date.now() }) + '\n', 'utf8');
  const createFlags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | requireNoFollowFlag();
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(reclaimPath, createFlags, 0o600);
      try {
        let offset = 0;
        while (offset < payload.length) {
          const n = fs.writeSync(fd, payload, offset, payload.length - offset);
          if (!(n > 0)) throw new Error('short write creating reclaim gate');
          offset += n;
        }
      } finally {
        try { fs.closeSync(fd); } catch {}
      }
      return token;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const existing = readRegularLockFile(reclaimPath);
      if (!existing) continue;
      const rec = parseLockRecord(existing.raw);
      const stale = rec ? !isPidAlive(rec.pid) : Date.now() - existing.stat.mtimeMs > STALE_CORRUPT_LOCK_MS;
      if (!stale) return undefined;
      try { fs.rmSync(reclaimPath, { force: true }); } catch {}
    }
  }
  return undefined;
}

function releaseReclaimGate(reclaimPath: string, token: string): void {
  try {
    const cur = readRegularLockFile(reclaimPath);
    if (cur && parseLockRecord(cur.raw)?.token === token) {
      fs.rmSync(reclaimPath, { force: true });
    }
  } catch {
    // Best-effort cleanup.
  }
}

function cleanupOrphanStaleLocks(lockPath: string): void {
  const dir = path.dirname(lockPath);
  const prefix = `${path.basename(lockPath)}.stale.`;
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const full = path.join(dir, name);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    const pidPart = name.slice(prefix.length).split('.')[0] ?? '';
    const pid = /^\d+$/.test(pidPart) ? Number(pidPart) : Number.NaN;
    if (pid === process.pid || !isPidAlive(pid) || now - st.mtimeMs > STALE_CORRUPT_LOCK_MS) {
      try {
        fs.unlinkSync(full);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
          console.warn(`⚠️ failed to remove orphan stale lock marker ${full}: ${(e as Error).message}`);
        }
      }
    }
  }
}

export function reclaimStaleLock(lockPath: string, expectedRaw: string, expectedStat: fs.Stats): boolean {
  const reclaimPath = `${lockPath}.reclaim`;
  const gateToken = acquireReclaimGate(reclaimPath);
  if (!gateToken) return false;
  try {
    const current = readRegularLockFile(lockPath);
    if (!current) return false;
    if (
      current.stat.ino !== expectedStat.ino
      || current.stat.dev !== expectedStat.dev
      || current.raw !== expectedRaw
    ) {
      return false;
    }
    const stalePath = `${lockPath}.stale.${process.pid}.${randomBytes(4).toString('hex')}`;
    try {
      fs.renameSync(lockPath, stalePath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw e;
    }
    try {
      fs.unlinkSync(stalePath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`⚠️ failed to remove stale lock marker ${stalePath}: ${(e as Error).message}`);
      }
    }
    cleanupOrphanStaleLocks(lockPath);
    return true;
  } finally {
    releaseReclaimGate(reclaimPath, gateToken);
  }
}

/** Single-writer cross-process O_CREAT|O_EXCL lockfile with stale-PID detection and clean release. */
export class DataDirLock {
  readonly lockPath: string;
  readonly token: string;
  released = false;

  private constructor(lockPath: string, token: string) {
    this.lockPath = lockPath;
    this.token = token;
    registerLockExitHook();
    activeDataDirLocks.add(this);
  }

  static acquire(lockPath: string): DataDirLock {
    const absPath = path.resolve(lockPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    const token = randomBytes(16).toString('hex');
    const payload = Buffer.from(JSON.stringify({ pid: process.pid, token, acquiredAt: Date.now() }) + '\n', 'utf8');
    const flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | requireNoFollowFlag();

    for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt++) {
      try {
        const fd = fs.openSync(absPath, flags, 0o600);
        let closed = false;
        try {
          let offset = 0;
          while (offset < payload.length) {
            const n = fs.writeSync(fd, payload, offset, payload.length - offset);
            if (!(n > 0)) throw new Error('short write creating lockfile');
            offset += n;
          }
          fs.fsyncSync(fd);
          closed = true;
          fs.closeSync(fd);
          return new DataDirLock(absPath, token);
        } catch (err) {
          if (!closed) {
            try { fs.closeSync(fd); } catch {}
          }
          try { fs.rmSync(absPath, { force: true }); } catch {}
          throw err;
        }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        const existing = readRegularLockFile(absPath);
        if (!existing) continue;
        const rec = parseLockRecord(existing.raw);
        if (rec) {
          if (isPidAlive(rec.pid)) {
            throw new Error(`DATA_DIR lock already held by active process (pid ${rec.pid}, lock ${absPath})`);
          }
          reclaimStaleLock(absPath, existing.raw, existing.stat);
          continue;
        }
        if (Date.now() - existing.stat.mtimeMs > STALE_CORRUPT_LOCK_MS) {
          reclaimStaleLock(absPath, existing.raw, existing.stat);
          continue;
        }
        throw new Error(`DATA_DIR lock is held/initializing (${absPath})`);
      }
    }
    throw new Error(`DATA_DIR lock already held (${absPath})`);
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    activeDataDirLocks.delete(this);
    try {
      const cur = readRegularLockFile(this.lockPath);
      if (cur && parseLockRecord(cur.raw)?.token === this.token) {
        fs.rmSync(this.lockPath, { force: true });
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Ignore cleanup errors on shutdown if directory already removed.
      }
    }
  }
}

interface OrdersIndex {
  len: number;
  first: Order | undefined;
  byId: Map<string, Order>;
  byPidOut: Map<string, Order>;
  byKey: Map<string, Order>;
  pendingKeyOrders: Order[];
}

const ordersIndexCache = new WeakMap<Order[], OrdersIndex>();

function getOrdersIndex(orders: Order[]): OrdersIndex {
  let idx = ordersIndexCache.get(orders);
  const len = orders.length;
  if (!idx || len < idx.len || (idx.len > 0 && orders[0] !== idx.first)) {
    idx = {
      len: 0,
      first: orders[0],
      byId: new Map(),
      byPidOut: new Map(),
      byKey: new Map(),
      pendingKeyOrders: [],
    };
    ordersIndexCache.set(orders, idx);
  }
  if (idx.len < len) {
    if (idx.len === 0 && len > 0) idx.first = orders[0];
    for (let i = idx.len; i < len; i++) {
      const o = orders[i];
      if (!idx.byId.has(o.id)) idx.byId.set(o.id, o);
      const poKey = `${o.pid}\0${o.outTradeNo}`;
      if (!idx.byPidOut.has(poKey)) idx.byPidOut.set(poKey, o);
      if (o.kind === 'key') {
        if (o.apiKey?.key) {
          if (!idx.byKey.has(o.apiKey.key)) idx.byKey.set(o.apiKey.key, o);
        } else {
          idx.pendingKeyOrders.push(o);
        }
      }
    }
    idx.len = len;
  }
  return idx;
}

export class Ledger {
  file: string;
  data: LedgerData;
  private lock?: DataDirLock;

  constructor(file: string) {
    this.file = file;
    this.data = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as LedgerData) : emptyLedger();
  }

  lockPath(): string {
    return `${path.resolve(this.file)}.lock`;
  }

  isLocked(): boolean {
    return !!this.lock && !this.lock.released;
  }

  /** Acquire the single-writer lockfile for this ledger's DATA_DIR. */
  acquireLock(): DataDirLock {
    if (this.lock && !this.lock.released) return this.lock;
    this.lock = DataDirLock.acquire(this.lockPath());
    return this.lock;
  }

  /** Release the single-writer lockfile if held by this Ledger instance. */
  releaseLock(): void {
    if (!this.lock) return;
    const held = this.lock;
    this.lock = undefined;
    held.release();
  }

  close(): void {
    this.releaseLock();
  }

  /** Durable write: unpredictable O_CREAT|O_EXCL|O_NOFOLLOW tmp file + fsync + pre-rename inode/parent verification + atomic rename + parent-dir fsync. */
  save(): void {
    const nofollow = requireNoFollowFlag();
    const dir = path.dirname(this.file);
    const buf = Buffer.from(JSON.stringify(this.data, null, 2), 'utf8');
    fs.mkdirSync(dir, { recursive: true });
    const preDirStat = fs.lstatSync(dir);
    if (preDirStat.isSymbolicLink() || !preDirStat.isDirectory()) {
      throw new Error(`Ledger directory must be a non-symlink directory (${dir})`);
    }
    const openFlags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | nofollow;

    let tmp = '';
    let fd = -1;
    for (let attempt = 1; attempt <= SAVE_MAX_ATTEMPTS; attempt++) {
      const candidate = `${this.file}.${randomBytes(8).toString('hex')}.tmp`;
      try {
        fd = fs.openSync(candidate, openFlags, 0o600);
        tmp = candidate;
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST' && attempt < SAVE_MAX_ATTEMPTS) {
          continue;
        }
        throw e;
      }
    }
    if (fd < 0) {
      throw new Error(`Failed to allocate unique ledger temp file after ${SAVE_MAX_ATTEMPTS} attempts`);
    }

    let closed = false;
    let renamed = false;
    let ownsTmp = true;
    let openStat: fs.Stats | undefined;
    try {
      openStat = fs.fstatSync(fd);
      if (!openStat.isFile()) {
        ownsTmp = false;
        throw new Error(`Ledger temp descriptor is not a regular file (${tmp})`);
      }
      let offset = 0;
      while (offset < buf.length) {
        const n = fs.writeSync(fd, buf, offset, buf.length - offset);
        if (!(n > 0)) throw new Error('short write saving ledger');
        offset += n;
      }
      fs.fsyncSync(fd);
      const fdStat = fs.fstatSync(fd);
      if (!fdStat.isFile() || fdStat.dev !== openStat.dev || fdStat.ino !== openStat.ino) {
        ownsTmp = false;
        throw new Error(`Ledger temp descriptor identity changed before rename (${tmp})`);
      }
      const postTmpStat = fs.lstatSync(tmp);
      if (
        postTmpStat.isSymbolicLink()
        || !postTmpStat.isFile()
        || postTmpStat.dev !== fdStat.dev
        || postTmpStat.ino !== fdStat.ino
      ) {
        ownsTmp = false;
        throw new Error(`Ledger temp file was replaced before rename (${tmp})`);
      }
      const postDirStat = fs.lstatSync(dir);
      if (
        postDirStat.isSymbolicLink()
        || !postDirStat.isDirectory()
        || postDirStat.dev !== preDirStat.dev
        || postDirStat.ino !== preDirStat.ino
      ) {
        ownsTmp = false;
        throw new Error(`Ledger parent directory changed before rename (${dir})`);
      }
      closed = true;
      fs.closeSync(fd);
      fs.renameSync(tmp, this.file);
      renamed = true;
      fsyncDir(dir);
    } finally {
      if (!closed) {
        try { fs.closeSync(fd); } catch {}
      }
      if (!renamed && ownsTmp && openStat) {
        try {
          const cleanupStat = fs.lstatSync(tmp);
          if (
            !cleanupStat.isSymbolicLink()
            && cleanupStat.isFile()
            && cleanupStat.dev === openStat.dev
            && cleanupStat.ino === openStat.ino
          ) {
            fs.rmSync(tmp, { force: true });
          }
        } catch {}
      }
    }
  }

  order(id: string): Order | undefined {
    const idx = getOrdersIndex(this.data.orders);
    const hit = idx.byId.get(id);
    if (hit && hit.id === id) return hit;
    return this.data.orders.find((o) => o.id === id);
  }
}

const IGNORABLE_DIR_FSYNC_CODES = new Set(['EINVAL', 'EISDIR', 'ENOTSUP']);

/** Best-effort parent-directory fsync after atomic rename; ignores only OS-unsupported dir-fsync codes. */
export function fsyncDir(dir: string): void {
  let dirFd: number | undefined;
  try {
    dirFd = fs.openSync(dir, fs.constants.O_RDONLY);
    fs.fsyncSync(dirFd);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code && IGNORABLE_DIR_FSYNC_CODES.has(code)) return;
    throw e;
  } finally {
    if (dirFd !== undefined) {
      try { fs.closeSync(dirFd); } catch {}
    }
  }
}

// ------------------------------------------------------------------ submit

const REQUIRED = ['pid', 'type', 'out_trade_no', 'notify_url', 'name', 'money'] as const;

export type SubmitCheck =
  | { kind: 'existing'; order: Order }
  | { kind: 'new' }
  | { kind: 'reject'; reason: string };

const METADATA_HOSTS = new Set(['metadata', 'metadata.goog', 'metadata.google.internal', 'instance-data']);

export function isLoopbackIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (clean === '::1') return true;
  if (net.isIPv4(clean) && clean.startsWith('127.')) return true;
  return false;
}

function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || isLoopbackIp(host);
}

function isHttpUrl(raw: string): boolean {
  if (!/^https?:\/\//i.test(raw)) return false;
  try {
    const u = new URL(raw);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname.length > 0;
  } catch {
    return false;
  }
}

/**
 * SSRF guard for server-fetched merchant callback URLs (`notify_url`).
 * Rejects loopback, RFC1918, link-local/metadata, unspecified, ULA/link-local IPv6,
 * reserved hostnames (localhost, .local, .internal, …), and embedded credentials.
 * Local unit tests may explicitly pass `{ allowLoopback: true }` to permit loopback only.
 */
export function isSafeNotifyUrl(raw: string, opts?: { allowLoopback?: boolean }): boolean {
  if (!/^https?:\/\//i.test(raw)) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host || host.includes('%')) return false;
  if (opts?.allowLoopback && isLoopbackHost(host)) return true;
  if (METADATA_HOSTS.has(host) || isReservedHostName(host)) return false;
  if (net.isIP(host)) return !isPrivateOrReservedIp(host);
  return true;
}

/** Decide what a (signature-verified) submit means. Pure. */
export function checkSubmit(
  data: LedgerData,
  p: Params,
  pid: string,
  opts?: { allowLoopbackNotify?: boolean },
): SubmitCheck {
  for (const k of REQUIRED) if (!Object.hasOwn(p, k) || !p[k]) return { kind: 'reject', reason: `missing ${k}` };
  if (p.pid !== pid) return { kind: 'reject', reason: 'unknown pid' };
  const amt = Number(p.money);
  if (!/^\d+(\.\d{1,2})?$/.test(p.money) || !Number.isFinite(amt) || amt <= 0 || amt > 1e9) {
    return { kind: 'reject', reason: 'bad money' };
  }
  if (!isSafeNotifyUrl(p.notify_url, { allowLoopback: opts?.allowLoopbackNotify })) return { kind: 'reject', reason: 'bad notify_url' };
  if (p.return_url && !isHttpUrl(p.return_url)) return { kind: 'reject', reason: 'bad return_url' };
  const idx = getOrdersIndex(data.orders);
  const cand = idx.byPidOut.get(`${p.pid}\0${p.out_trade_no}`);
  const prev =
    cand && cand.pid === p.pid && cand.outTradeNo === p.out_trade_no
      ? cand
      : data.orders.find((o) => o.pid === p.pid && o.outTradeNo === p.out_trade_no);
  if (!prev) return { kind: 'new' };
  if (prev.money !== p.money || prev.notifyUrl !== p.notify_url || prev.returnUrl !== (p.return_url ?? '') || prev.type !== p.type) {
    return { kind: 'reject', reason: 'out_trade_no reused with different money/notify_url' };
  }
  return { kind: 'existing', order: prev };
}

/** Fiat → sats, rounded up so the merchant is never short. */
/** "€2", "$1", "¥5" — money with its currency symbol (or "2 CHF" for currencies without one here). */
const SYMBOLS: Record<string, string> = { usd: '$', eur: '€', cny: '¥', gbp: '£' };
export function moneyLabel(money: string, fiat: string): string {
  const key = fiat.toLowerCase();
  const s = Object.hasOwn(SYMBOLS, key) ? SYMBOLS[key] : undefined;
  return s ? s + money : `${money} ${fiat.toUpperCase()}`;
}

/**
 * Bonus tiers from env `KEY_BONUS`, e.g. "5:5,10:10" = a €5 order gets 5% extra quota, €10 gets 10%. Amounts not
 * listed get none. Bad entries are ignored (logged by the caller as an empty table).
 */
export function parseBonusTiers(s: string | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of (s ?? '').split(',')) {
    const m = part.trim().match(/^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/);
    if (!m) continue;
    const tierAmt = Number(m[1]);
    const pct = Number(m[2]);
    if (Number.isFinite(tierAmt) && tierAmt > 0 && Number.isFinite(pct) && pct > 0 && pct <= 50) {
      out[String(tierAmt)] = pct;
    }
  }
  return out;
}

/**
 * What a key shop order puts on a key, in FIAT: what was paid plus its bonus. A stablecoin order paid short gets its
 * share (`stable.ratio` = received / due).
 */
export const creditOf = (o: Pick<Order, 'money' | 'bonus'> & { stable?: Pick<StableOrder, 'ratio'> }): number => {
  const m = Number(o.money);
  const b = Number(o.bonus ?? 0);
  const r = Number(o.stable?.ratio ?? 1);
  if (!Number.isFinite(m) || m <= 0 || !Number.isFinite(b) || b < 0 || !Number.isFinite(r) || r <= 0) return 0;
  return m * (1 + b / 100) * Math.min(1, r);
};

const bonusLabel = (bonus?: number) => (bonus ? ` + ${bonus}% bonus` : '');

const STRICT_POS_DECIMAL_RE = /^\d+(?:\.\d+)?$/;

export function satsFor(money: string, btcPrice: number): number {
  const clean = typeof money === 'string' ? money.trim() : '';
  const m = Number(clean);
  if (!STRICT_POS_DECIMAL_RE.test(clean) || !Number.isFinite(m) || m <= 0 || !Number.isFinite(btcPrice) || btcPrice <= 0) {
    throw new Error('Invalid sats conversion');
  }
  const raw = (m / btcPrice) * 1e8;
  if (!Number.isFinite(raw) || raw > Number.MAX_SAFE_INTEGER) {
    throw new Error('Sats amount overflow');
  }
  // toFixed: 1/100000*1e8 is 1000.0000000000001 in floating point, which must not round up to 1001
  const out = Math.max(1, Math.ceil(Number(raw.toFixed(6))));
  if (!Number.isSafeInteger(out) || out < 1) throw new Error('Invalid sats conversion');
  return out;
}

export function newOrderId(now: number): string {
  return 'CE' + now.toString(36).toUpperCase() + randomBytes(16).toString('hex').toUpperCase();
}

export function makeOrder(p: Params, o: { fiat: string; btcPrice: number; now: number; ttlMs: number }): Order {
  return {
    id: newOrderId(o.now),
    outTradeNo: p.out_trade_no,
    pid: p.pid,
    type: p.type,
    name: p.name,
    money: p.money,
    notifyUrl: p.notify_url,
    returnUrl: p.return_url ?? '',
    fiat: o.fiat,
    btcPrice: o.btcPrice,
    sats: satsFor(p.money, o.btcPrice),
    createdAt: o.now,
    expiresAt: o.now + o.ttlMs,
    state: 'PENDING',
    notify: { done: false, attempts: 0, nextAt: 0 },
  };
}

/**
 * A key shop order: the customer buys an API key directly, no merchant redirect. The id is 128 random bits
 * because the checkout URL (/pay/:id) is the only thing that later shows the key.
 */
export function makeKeyOrder(money: string, o: { fiat: string; btcPrice: number; now: number; ttlMs: number; bonus?: number }): Order {
  const id = 'CK' + randomBytes(16).toString('hex').toUpperCase();
  return {
    id,
    outTradeNo: id,
    pid: '',
    type: 'bitcoin',
    name: `AI API key · ${moneyLabel(money, o.fiat)}${bonusLabel(o.bonus)}`,
    money,
    notifyUrl: '',
    returnUrl: '',
    fiat: o.fiat,
    btcPrice: o.btcPrice,
    sats: o.btcPrice === 0 ? 0 : satsFor(money, o.btcPrice),
    createdAt: o.now,
    expiresAt: o.now + o.ttlMs,
    state: 'PENDING',
    notify: { done: false, attempts: 0, nextAt: 0 },
    kind: 'key',
    ...(o.bonus ? { bonus: o.bonus } : {}),
  };
}

/** A top-up for the key sold by `parent`: same checkout and payment as buying a key, then makeTopupOnce. */
export function makeTopupOrder(parent: Order, money: string, o: { fiat: string; btcPrice: number; now: number; ttlMs: number; bonus?: number }): Order {
  if (parent.kind !== 'key' || !parent.apiKey) throw new Error('not a sold key');
  const keyHint = 'sk-…' + parent.apiKey.key.slice(-4);
  return {
    ...makeKeyOrder(money, o),
    name: `Top-up · ${moneyLabel(money, o.fiat)}${bonusLabel(o.bonus)} for key ${keyHint}`,
    kind: 'keytopup',
    topup: { of: parent.id, tokenId: parent.apiKey.tokenId, keyHint },
  };
}

/**
 * Top-ups of key `tokenId` bought by hand (not auto top-up, which has its own caps) that still wait for payment: the shop
 * hands one of them back instead of making a new invoice for every retry (server.ts buy).
 */
export function openTopups(data: LedgerData, tokenId: number, now: number): Order[] {
  return data.orders.filter((o) => o.kind === 'keytopup' && o.topup?.tokenId === tokenId && !o.topup.auto && o.state === 'PENDING' && o.expiresAt > now);
}

/** The key order that sold `key` ("sk-…", with or without the prefix), if it was sold here. */
export function findKeyOrder(data: LedgerData, key: string): Order | undefined {
  const k = 'sk-' + key.trim().replace(/^sk-/, '');
  if (k.length <= 10) return undefined;
  const idx = getOrdersIndex(data.orders);
  const hit = idx.byKey.get(k);
  if (hit && hit.kind === 'key' && hit.apiKey?.key === k) return hit;
  // Promote any key orders whose apiKey was attached after initial indexing.
  if (idx.pendingKeyOrders.length > 0) {
    let write = 0;
    for (let i = 0; i < idx.pendingKeyOrders.length; i++) {
      const o = idx.pendingKeyOrders[i];
      if (o.apiKey?.key) {
        if (!idx.byKey.has(o.apiKey.key)) idx.byKey.set(o.apiKey.key, o);
      } else {
        idx.pendingKeyOrders[write++] = o;
      }
    }
    idx.pendingKeyOrders.length = write;
    const promoted = idx.byKey.get(k);
    if (promoted && promoted.kind === 'key' && promoted.apiKey?.key === k) return promoted;
  }
  return undefined;
}

/** Quota still missing for a top-up: the token held `base` in total before it, and must hold `base + add` after. */
export const decideTopup = (total: number, base: number, add: number): number => Math.max(0, base + add - total);

/**
 * Another top-up of the same key is half-way (its base is saved, not finished): this one waits, because its own base
 * must be read after that one is fully added (else both would read the same base and one would be lost).
 */
export function topupBlocked(data: LedgerData, o: Order): boolean {
  return data.orders.some(
    (x) => x !== o && x.kind === 'keytopup' && x.topup!.tokenId === o.topup!.tokenId && x.topup!.base !== undefined && !x.notify.done,
  );
}

/**
 * FIAT (bonus included) promised to key shop orders that new-api doesn't hold as token quota yet: open or settling orders (they may
 * still be paid) and paid ones whose key / top-up isn't made yet. The pool check subtracts it from what's left.
 */
export function pendingMoney(data: LedgerData, now: number): number {
  let sum = 0;
  for (const o of data.orders) {
    if (o.kind !== 'key' && o.kind !== 'keytopup') continue;
    // an auto top-up the customer's wallet refused won't be paid: it doesn't hold pool space until it expires
    const refused = o.topup?.auto?.outcome === 'declined';
    const open = (o.state === 'PENDING' && o.expiresAt > now && !refused) || o.state === 'SETTLING' || (o.state === 'PAID' && !o.notify.done);
    const awaitingBitcoin = (o.state === 'EXPIRED' || o.state === 'PENDING') &&
      o.bitcoin?.received === o.sats && !o.bitcoin?.review;
    if (open || awaitingBitcoin) sum += creditOf(o); // what it will put on a key, bonus included
  }
  return sum;
}

// ------------------------------------------------------------------ settle

/**
 * Write-ahead step: claim the counter range [nextCounter, nextCounter+count) for this order.
 * The caller MUST save() before sending anything to the mint.
 */
export function beginSettle(data: LedgerData, order: Order, s: Omit<Settle, 'counter' | 'startedAt'>, now: number): Settle {
  // EXPIRED is allowed for lightning only: an invoice paid after our TTL is still money received.
  const ok = order.state === 'PENDING' || (order.state === 'EXPIRED' && s.via === 'lightning');
  if (!ok) throw new Error(`order ${order.id} is ${order.state}`);
  const settle: Settle = { ...s, counter: data.nextCounter, startedAt: now };
  data.nextCounter += s.count;
  order.state = 'SETTLING';
  order.settle = settle;
  order.lastError = undefined;
  return settle;
}

export function finishSettle(data: LedgerData, order: Order, proofs: string[], sats: number, now: number): void {
  data.proofs.push(...proofs);
  order.state = 'PAID';
  order.paid = { at: now, via: order.settle!.via, sats, fee: Math.max(0, order.sats - sats) };
  if (order.stable?.payments.length) {
    const paidMicro = order.stable.payments.reduce((sum, p) => {
      const units = BigInt(p.units);
      return sum + (p.decimals >= 6 ? units / 10n ** BigInt(p.decimals - 6) : units * 10n ** BigInt(6 - p.decimals));
    }, 0n);
    const over = paidMicro - BigInt(order.stable.credited ?? 0);
    if (over > 0n) {
      let frac = (over % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
      if (frac.length < 2) frac = frac.padEnd(2, '0');
      order.stable.overpaid = `${over / 1_000_000n}.${frac}`;
    }
  }
  if (order.settle) delete order.settle.token; // spent now; no need to keep bearer material
  order.notify.nextAt = now;
}

/** sha256 of a pasted token as the customer sent it (trimmed, no `cashu:` prefix). Not bearer: can't be spent. */
export function tokenFingerprint(token: string): string {
  return createHash('sha256').update(token.trim().replace(/^cashu:/i, '')).digest('hex');
}

/** A token POSTed again for the order it already paid (or is paying): a client retry, answered like the first. */
export function isTokenRetry(order: Order, token: string): boolean {
  return order.state !== 'PENDING' && order.state !== 'EXPIRED' && !!order.tokenHash && order.tokenHash === tokenFingerprint(token);
}

/** Back to PENDING after a cashu attempt that can never succeed (token spent elsewhere). */
export function abortSettle(order: Order, reason: string): void {
  order.state = 'PENDING';
  order.settle = undefined;
  order.tokenHash = undefined;
  order.lastError = reason;
}

export type SettleFacts = {
  restored: number; // proofs found by NUT-09 restore of exactly settle.counter..+count
  quoteState?: 'UNPAID' | 'PAID' | 'ISSUED'; // lightning path
  inputState?: 'UNSPENT' | 'PENDING' | 'SPENT'; // cashu path: state of the customer's proofs
};
export type SettleAction = 'finish' | 'retry' | 'wait' | 'abort' | 'conflict';

/**
 * Recovery table for an order stuck in SETTLING (after a crash or an error), matched in order:
 *   1. restore found our outputs           → finish  (the mint signed; we just lost the reply)
 *   2. lightning, quote PAID               → retry   (same counter → same outputs; safe)
 *   3. lightning, quote ISSUED / UNPAID    → conflict (issued to someone else?? needs a human)
 *   4. cashu, inputs UNSPENT               → retry
 *   5. cashu, inputs PENDING               → wait
 *   6. cashu, inputs SPENT                 → abort   (customer double-spent the token elsewhere)
 */
export function decideSettle(via: MintVia, f: SettleFacts): SettleAction {
  if (f.restored > 0) return 'finish';
  if (via === 'lightning') return f.quoteState === 'PAID' ? 'retry' : 'conflict';
  if (f.inputState === 'UNSPENT') return 'retry';
  if (f.inputState === 'PENDING') return 'wait';
  return 'abort';
}

// ------------------------------------------------------------------ notify

/** 5s, 10s, 20s … capped at 10 min. */
export const notifyBackoffMs = (attempts: number): number => Math.min(5000 * 2 ** attempts, 600_000);

/** The callback new-api's EpayNotify expects (before signing). */
export function notifyParams(o: Order): Params {
  return {
    pid: o.pid,
    trade_no: o.id,
    out_trade_no: o.outTradeNo,
    type: o.type,
    name: o.name,
    money: o.money,
    trade_status: 'TRADE_SUCCESS',
  };
}

// a held order (stablecoin console top-up paid short) waits for a human instead
export const dueForNotify = (o: Order, now: number): boolean =>
  o.state === 'PAID' && !o.notify.done && o.notify.nextAt <= now && !o.stable?.hold;
