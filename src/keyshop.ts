// Key shop: pay in bitcoin, get an AI API key. No signup, no login, no email — the key is the account.
//
// A paid key order becomes a new-api token whose own quota is exactly what was paid (€1 → €1 of quota).
// new-api counts quota in "units" (QuotaPerUnit quota each) and sells a unit for `Price` in the payment currency
// (the gateway's FIAT); the key shop uses that same Price, so a key costs what a console top-up of it would.
// All keys belong to one pool user in new-api; the gateway holds only that user's personal access token,
// so the worst it can do is make keys for that pool (whose total quota the operator sets).
//
//   NEWAPI_URL      new-api base, as the gateway reaches it (demo compose: http://new-api:3000)
//   NEWAPI_USER_ID  the pool user's id
//   NEWAPI_TOKEN    that user's personal access token (new-api → Personal Settings → System Access Token)
//   KEY_BASE_URL    endpoint shown with the key (default: new-api's ServerAddress + /v1)
//
// Exactly once: the token's name is derived from the order id. Before creating, we look it up by name, so
// a crash between "created in new-api" and "saved in our ledger" finds the same token instead of making two.
// Top-ups (topUp) add quota to a sold key; exactly once via the token's remain + used total, see ledger.ts Topup.
// Every sold key spends the pool user's quota too, so pool() tells how much is left to sell.
import { creditOf, decideTopup, type Order } from './ledger.ts';

export interface ApiKey {
  key: string; // sk-…
  baseUrl: string; // https://…/v1
  tokenId: number;
}

// Money amounts are in the payment currency (the gateway's FIAT), converted with new-api's Price.
export interface KeyUsage {
  used: number;
  remaining: number;
  calls: Array<{ time: number; model: string; promptTokens: number; completionTokens: number; cost: number; seconds: number }>;
  totalCalls: number;
}

/** The pool in FIAT: the pool user's quota, what sold keys still hold (owed), and the difference left to sell. */
export interface Pool {
  quota: number;
  owed: number;
  available: number;
}

export class PoolContendedError extends Error {
  constructor() {
    super('key pool changed during read');
  }
}

export interface ModelPrice {
  model: string;
  vendor: string;
  input?: number; // fiat per 1M input tokens
  output?: number; // fiat per 1M output tokens
  cacheRead?: number; // fiat per 1M cached input tokens
  perCall?: number; // fiat per call (image models)
  fastTier: boolean; // service_tier fast/priority costs more
  endpoints: string[]; // 'openai' | 'anthropic'
}

// Upstream new-api compatibility: translate upstream default Chinese vendor labels into English for /api/models.
// Intentionally retained runtime mapping (verified in test/keyshop.test.ts).
export const VENDOR_NAMES: Record<string, string> = { 智谱: 'Zhipu GLM', 字节跳动: 'ByteDance', 阿里巴巴: 'Alibaba Qwen', 讯飞: 'iFlytek' };

export const MAX_ALIAS_SUFFIX_LEN = 256;
const MAX_QUANTIFIER_BOUND = 100;

/**
 * Fail-closed static validator for `MODEL_ALIAS_SUFFIX`: enforces length cap and rejects
 * ReDoS constructs (nested quantifiers, quantified alternations, lookarounds, backreferences,
 * huge repetition bounds, and multi-wildcard backtracking).
 */
export function validateAliasSuffixPattern(raw: string): void {
  if (raw.length > MAX_ALIAS_SUFFIX_LEN) {
    throw new Error(`MODEL_ALIAS_SUFFIX exceeds maximum length (${MAX_ALIAS_SUFFIX_LEN})`);
  }
  type GroupFrame = { hasQuantifier: boolean; hasAlternation: boolean; branchDots: number; maxBranchDots: number };
  const stack: GroupFrame[] = [{ hasQuantifier: false, hasAlternation: false, branchDots: 0, maxBranchDots: 0 }];
  let inClass = false;
  let lastAtom: { kind: 'none' | 'char' | 'dot' | 'group'; group?: GroupFrame } = { kind: 'none' };
  let justQuantified = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inClass) {
      if (ch === '\\') {
        if (i + 1 >= raw.length) throw new Error('Invalid MODEL_ALIAS_SUFFIX regex: trailing escape');
        i++;
        continue;
      }
      if (ch === ']') {
        inClass = false;
        lastAtom = { kind: 'char' };
        justQuantified = false;
      }
      continue;
    }

    if (ch === '\\') {
      if (i + 1 >= raw.length) throw new Error('Invalid MODEL_ALIAS_SUFFIX regex: trailing escape');
      const next = raw[i + 1];
      if ((next >= '1' && next <= '9') || next === 'k') {
        throw new Error('Unsafe MODEL_ALIAS_SUFFIX regex: backreferences are not allowed');
      }
      i++;
      lastAtom = { kind: 'char' };
      justQuantified = false;
      continue;
    }

    if (ch === '[') {
      inClass = true;
      lastAtom = { kind: 'none' };
      justQuantified = false;
      continue;
    }

    if (ch === '(') {
      if (raw[i + 1] === '?') {
        const marker = raw[i + 2];
        if (marker === '=' || marker === '!' || (marker === '<' && (raw[i + 3] === '=' || raw[i + 3] === '!'))) {
          throw new Error('Unsafe MODEL_ALIAS_SUFFIX regex: lookarounds are not allowed');
        }
        if (marker === ':') {
          i += 2;
        } else if (marker === '<') {
          const endName = raw.indexOf('>', i + 3);
          if (endName === -1) throw new Error('Invalid MODEL_ALIAS_SUFFIX regex: unterminated group name');
          i = endName;
        } else {
          const modMatch = raw.slice(i + 2).match(/^[ims]*(?:-[ims]*)?:/);
          if (!modMatch) throw new Error('Invalid MODEL_ALIAS_SUFFIX regex: unsupported group syntax');
          i += 1 + modMatch[0].length;
        }
      }
      stack.push({ hasQuantifier: false, hasAlternation: false, branchDots: 0, maxBranchDots: 0 });
      lastAtom = { kind: 'none' };
      justQuantified = false;
      continue;
    }

    if (ch === ')') {
      if (stack.length <= 1) throw new Error('Invalid MODEL_ALIAS_SUFFIX regex: unbalanced ")"');
      const popped = stack.pop()!;
      const poppedDots = Math.max(popped.maxBranchDots, popped.branchDots);
      const parent = stack[stack.length - 1];
      if (popped.hasQuantifier) parent.hasQuantifier = true;
      if (popped.hasAlternation) parent.hasAlternation = true;
      if (poppedDots > 0) {
        parent.branchDots += poppedDots;
        if (parent.branchDots >= 2) {
          throw new Error('Unsafe MODEL_ALIAS_SUFFIX regex: multiple unbounded wildcards in branch (ReDoS risk)');
        }
      }
      lastAtom = { kind: 'group', group: popped };
      justQuantified = false;
      continue;
    }

    if (ch === '|') {
      const top = stack[stack.length - 1];
      top.hasAlternation = true;
      top.maxBranchDots = Math.max(top.maxBranchDots, top.branchDots);
      top.branchDots = 0;
      lastAtom = { kind: 'none' };
      justQuantified = false;
      continue;
    }

    if (ch === '*' || ch === '+' || ch === '?' || ch === '{') {
      if (ch === '?' && justQuantified) {
        // Lazy modifier (*?, +?, ??, {m,n}?)
        justQuantified = false;
        lastAtom = { kind: 'none' };
        continue;
      }
      let repeating = ch === '*' || ch === '+';
      let unbounded = ch === '*' || ch === '+';
      if (ch === '{') {
        const rest = raw.slice(i);
        const qm = rest.match(/^\{(\d+)(?:,(\d*))?\}/);
        if (!qm) {
          // Literal '{' in JS regex without valid brace quantifier
          lastAtom = { kind: 'char' };
          justQuantified = false;
          continue;
        }
        const min = Number(qm[1]);
        const hasComma = qm[0].includes(',');
        const max = qm[2] ? Number(qm[2]) : (hasComma ? Infinity : min);
        if (min > MAX_QUANTIFIER_BOUND || (Number.isFinite(max) && max > MAX_QUANTIFIER_BOUND) || max < min) {
          throw new Error(`Unsafe MODEL_ALIAS_SUFFIX regex: quantifier bound exceeds ${MAX_QUANTIFIER_BOUND}`);
        }
        repeating = max > 1;
        unbounded = !Number.isFinite(max);
        i += qm[0].length - 1;
      }
      if (justQuantified || lastAtom.kind === 'none') {
        throw new Error('Invalid MODEL_ALIAS_SUFFIX regex: unexpected quantifier');
      }
      if (repeating) {
        if (lastAtom.kind === 'group' && lastAtom.group && (lastAtom.group.hasQuantifier || lastAtom.group.hasAlternation)) {
          throw new Error('Unsafe MODEL_ALIAS_SUFFIX regex: nested quantifier or quantified alternation (ReDoS risk)');
        }
      }
      // Mark ALL quantifiers (including optional `?` and `{0,1}` and lazy variants) so an outer
      // repeating quantifier cannot wrap them into nested exponential backtracking (e.g. `(?:a?)+`).
      for (const frame of stack) frame.hasQuantifier = true;
      if (unbounded && lastAtom.kind === 'dot') {
        const top = stack[stack.length - 1];
        top.branchDots++;
        if (top.branchDots >= 2) {
          throw new Error('Unsafe MODEL_ALIAS_SUFFIX regex: multiple unbounded wildcards in branch (ReDoS risk)');
        }
      }
      justQuantified = true;
      continue;
    }

    lastAtom = { kind: ch === '.' ? 'dot' : 'char' };
    justQuantified = false;
  }

  if (inClass) throw new Error('Invalid MODEL_ALIAS_SUFFIX regex: unterminated character class');
  if (stack.length !== 1) throw new Error('Invalid MODEL_ALIAS_SUFFIX regex: unbalanced "("');
}

// MODEL_ALIAS_SUFFIX: regex of name suffixes the operator gives extra routes of one model (e.g. `-a$|-b$`). Such
// aliases still work with a key, but the public lists (/api/models, /network) leave them out and show their calls
// under the base name: they look like duplicates, and a suffix can name an upstream. Kept in env, not in the code.
export function aliasSuffixFromEnv(env: NodeJS.ProcessEnv = process.env): RegExp | undefined {
  const raw = env.MODEL_ALIAS_SUFFIX;
  if (!raw) return undefined;
  validateAliasSuffixPattern(raw);
  try {
    return new RegExp(raw);
  } catch (e) {
    throw new Error(`Invalid MODEL_ALIAS_SUFFIX regex: ${(e as Error).message}`);
  }
}

/** alias → base name, for every name matching `suffix` whose base name is in the list too (else it isn't hidden). */
export function aliasesOf(names: string[], suffix?: RegExp): Map<string, string> {
  const all = new Set(names);
  const out = new Map<string, string>();
  if (!suffix) return out;
  for (const n of names) {
    const base = n.replace(suffix, '');
    if (base !== n && all.has(base)) out.set(n, base);
  }
  return out;
}

export class KeyShop {
  url: string;
  headers: Record<string, string>;
  baseUrlEnv?: string;
  aliasSuffix?: RegExp;

  constructor(url: string, userId: string, token: string, baseUrl?: string, aliasSuffix?: RegExp) {
    this.url = url.replace(/\/$/, '');
    this.headers = { 'content-type': 'application/json', authorization: token, 'new-api-user': userId };
    this.baseUrlEnv = baseUrl;
    this.aliasSuffix = aliasSuffix;
  }

  /** From env, or undefined when the key shop isn't configured. */
  static fromEnv(env: NodeJS.ProcessEnv = process.env): KeyShop | undefined {
    const { NEWAPI_URL, NEWAPI_USER_ID, NEWAPI_TOKEN, KEY_BASE_URL } = env;
    if (!NEWAPI_URL || !NEWAPI_USER_ID || !NEWAPI_TOKEN) return undefined;
    return new KeyShop(NEWAPI_URL, NEWAPI_USER_ID, NEWAPI_TOKEN, KEY_BASE_URL, aliasSuffixFromEnv(env));
  }

  private async api(method: string, path: string, body?: unknown): Promise<any> {
    const r = await fetch(this.url + path, {
      method,
      headers: this.headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const j = (await r.json().catch(() => ({}))) as { success?: boolean; message?: string; data?: any };
    if (!r.ok || j.success === false) throw new Error(`new-api ${path}: ${j.message || `HTTP ${r.status}`}`);
    return j.data;
  }

  /** new-api's public settings: quota per unit, price of a unit (in FIAT, new-api's Price) and its public address. */
  private async status(): Promise<{ quotaPerUnit: number; price: number; serverAddress: string }> {
    const d = await this.api('GET', '/api/status');
    const quotaPerUnit = Number(d.quota_per_unit);
    const price = Number(d.price);
    if (!(quotaPerUnit > 0 && price > 0)) throw new Error(`new-api status: bad quota_per_unit/price (${d.quota_per_unit}/${d.price})`);
    return { quotaPerUnit, price, serverAddress: String(d.server_address ?? '') };
  }

  private async findToken(name: string): Promise<number | undefined> {
    const d = await this.api('GET', `/api/token/search?keyword=${encodeURIComponent(name)}`);
    const items: Array<{ id: number; name: string }> = Array.isArray(d) ? d : (d?.items ?? []);
    return items.find((t) => t.name === name)?.id;
  }

  /** A token as new-api stores it (all fields: a PUT must send them all back), or undefined if it was deleted. */
  private async token(id: number): Promise<any | undefined> {
    try {
      return await this.api('GET', `/api/token/${id}`);
    } catch (e) {
      if (/record not found/.test((e as Error).message)) return undefined;
      throw e;
    }
  }

  /** A sold key's balance in FIAT, or undefined if its token was deleted (auto top-up reads this). */
  async remaining(tokenId: number): Promise<number | undefined> {
    const t = await this.token(tokenId);
    if (!t) return undefined;
    const { quotaPerUnit, price } = await this.status();
    return (Number(t.remain_quota) / quotaPerUnit) * price;
  }

  /**
   * Add a paid top-up to its key, exactly once. Safe to call again after any crash or error: `o.topup.base/add` are
   * saved (write-ahead) before new-api is changed, and only what is still missing of `base + add` gets added.
   * Returns the key's balance in FIAT after, or undefined if the token no longer exists (needs a refund).
   * The caller runs top-ups of one key one after another (topupBlocked).
   *
   * new-api facts this relies on (checked against rc.22, and again end to end against rc.46 on 2026-11-04, the
   * image the EU relay runs since then):
   *   - PUT /api/token/ writes every editable field from the body (a partial body clears name, group, expiry …),
   *     so we send back the whole GET object with only remain_quota changed;
   *   - a token whose quota ran out has status 4 (exhausted). A PUT with status 1 is refused while it's 4, so the
   *     PUT keeps the status it read, and `?status_only=true` turns it back on once it has quota again;
   *   - PUT sets remain_quota absolutely: a call charged between our GET and PUT is overwritten (a gift of cents).
   */
  async topUp(o: Order, save: () => void): Promise<{ remaining: number } | undefined> {
    const tp = o.topup!;
    const { quotaPerUnit, price } = await this.status();
    let t = await this.token(tp.tokenId);
    if (!t) return undefined;
    const total = (t: any) => Number(t.remain_quota) + Number(t.used_quota);
    if (tp.base === undefined || tp.add === undefined) {
      const prevBase = tp.base;
      const prevAdd = tp.add;
      tp.base = total(t);
      tp.add = Math.round((creditOf(o) / price) * quotaPerUnit); // bonus included
      try {
        save(); // write-ahead: from here on a retry knows what the total was before this top-up
      } catch (e) {
        tp.base = prevBase;
        tp.add = prevAdd;
        throw e;
      }
    }
    const missing = decideTopup(total(t), tp.base, tp.add);
    let usedBefore: number | undefined;
    if (missing > 0) {
      usedBefore = Number(t.used_quota);
      await this.api('PUT', '/api/token/', { ...t, remain_quota: Number(t.remain_quota) + missing });
      this.invalidatePool();
    }
    t = await this.token(tp.tokenId);
    if (!t) return undefined;
    // Close the GET→PUT race against concurrent calls: if used_quota rose and total exceeded base + add,
    // claw back only the overwritten call cost (never exceeding remain_quota or touching manual top-ups).
    if (usedBefore !== undefined) {
      for (let attempt = 0; attempt < 8; attempt++) {
        const over = total(t) - (tp.base + tp.add);
        const racedSpend = Number(t.used_quota) - usedBefore;
        const clawback = over > 0 && racedSpend > 0 ? Math.min(over, racedSpend, Number(t.remain_quota)) : 0;
        if (!(clawback > 0)) break;
        usedBefore = Number(t.used_quota);
        await this.api('PUT', '/api/token/', { ...t, remain_quota: Number(t.remain_quota) - clawback });
        this.invalidatePool();
        t = await this.token(tp.tokenId);
        if (!t) return undefined;
      }
    }
    if (t.status === 4 && t.remain_quota > 0) {
      await this.api('PUT', '/api/token/?status_only=true', { id: tp.tokenId, status: 1 });
      this.invalidatePool();
      t = await this.token(tp.tokenId);
      if (!t) return undefined;
    }
    // a refund of an in-flight call can land between GET and PUT and undo part of it: then retry adds the rest
    if (total(t) < tp.base + tp.add) throw new Error(`top-up not complete yet (${tp.base + tp.add - total(t)} quota missing)`);
    if (t.status === 4) throw new Error('key still marked exhausted');
    this.invalidatePool();
    return { remaining: (Number(t.remain_quota) / quotaPerUnit) * price };
  }

  /**
   * What the pool can still sell (FIAT, cached 30s): the pool user's quota minus what its limited, usable tokens
   * still hold. Every call charges both the token and the user, so this doesn't move when keys are used; it drops
   * when a key is sold or topped up. Selling past it would leave sold keys failing once the user's quota is gone.
   */
  async pool(): Promise<Pool> {
    for (let attempt = 0; ; attempt++) {
      if (this.poolCache && Date.now() - this.poolCache.at < 30_000) return this.poolCache.pool;
      const epoch = this.poolEpoch;
      const { quotaPerUnit, price } = await this.status();
      const self = await this.api('GET', '/api/user/self');
      const selfQuota = Number(self?.quota);
      if (!Number.isFinite(selfQuota)) throw new Error('key pool: invalid user quota');
      let owed = 0;
      const seenIds = new Set<number>();
      const maxPages = 1000;
      let truncated = false;
      for (let p = 1, seen = 0; ; p++) {
        const d = await this.api('GET', `/api/token/?p=${p}&page_size=100`);
        const items: any[] = Array.isArray(d) ? d : (d?.items ?? []);
        // status 1 enabled, 4 exhausted (~0 left; a top-up turns it back on); 2 disabled and 3 expired can't spend
        for (const t of items) {
          if (typeof t?.id === 'number') {
            if (seenIds.has(t.id)) continue;
            seenIds.add(t.id);
          }
          if (!t.unlimited_quota && (t.status === 1 || t.status === 4)) {
            const rem = Number(t.remain_quota);
            if (!Number.isFinite(rem)) throw new Error('key pool: invalid token quota');
            owed += Math.max(0, rem);
          }
        }
        seen += items.length;
        const hasTotal = !Array.isArray(d) && d?.total !== undefined && d?.total !== null && Number.isFinite(Number(d.total));
        const total = hasTotal ? Number(d.total) : undefined;
        if (items.length === 0 || (total !== undefined ? seen >= total : items.length < 100)) break;
        if (p >= maxPages) {
          truncated = true;
          break;
        }
      }
      if (truncated) throw new Error('key pool pagination truncated (refusing to underestimate owed quota)');
      const money = (q: number) => (q / quotaPerUnit) * price;
      const pool = { quota: money(selfQuota), owed: money(owed), available: money(selfQuota - owed) };
      if (this.poolEpoch === epoch) {
        this.poolCache = { at: Date.now(), pool };
        return pool;
      }
      if (attempt >= 31) throw new PoolContendedError();
    }
  }
  poolCache?: { at: number; pool: Pool };
  private poolEpoch = 0;
  private invalidatePool(): void {
    this.poolEpoch++;
    this.poolCache = undefined;
  }

  /**
   * Models a sold key can call, with prices in FIAT per 1M tokens (per call for image models). new-api's
   * public /api/pricing gives a billing expression like `tier("base", p * 3.9 + c * 19.5 + cr * 0.39 + …)`
   * whose coefficients are units per 1M tokens; we read the base tier (fast/priority tiers cost more, noted on
   * the page) and convert units with new-api's Price.
   */
  async models(): Promise<ModelPrice[]> {
    const now = Date.now();
    if (this.modelsCache && now - this.modelsCache.at < 5 * 60_000) return this.modelsCache.list;
    const r = await fetch(this.url + '/api/pricing', { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`new-api /api/pricing: HTTP ${r.status}`);
    const j = (await r.json()) as { data?: any[]; vendors?: Array<{ id: number; name: string }>; group_ratio?: Record<string, number> };
    if (!Array.isArray(j?.data)) throw new Error('new-api /api/pricing: invalid response');
    const self = await this.api('GET', '/api/user/self');
    const group = String(self?.group || 'default');
    const { price } = await this.status();
    const ratio = Number(j.group_ratio?.[group] ?? 1) * price; // units → fiat, with the pool group's ratio
    const vendors = new Map((j.vendors ?? []).map((v) => [v.id, VENDOR_NAMES[v.name] ?? v.name]));
    const coef = (expr: string, v: string) => {
      const m = expr.match(new RegExp(`\\b${v} \\* ([0-9.]+)`));
      return m ? Number(m[1]) * ratio : undefined;
    };
    const inGroup = j.data.filter((m) => (m.enable_groups ?? []).includes(group));
    const aliases = aliasesOf(inGroup.map((m) => String(m.model_name)), this.aliasSuffix);
    const list: ModelPrice[] = inGroup
      .filter((m) => !aliases.has(String(m.model_name)))
      .map((m) => {
        const expr = String(m.billing_expr ?? '');
        const base = expr.slice(Math.max(0, expr.indexOf('tier("base"'))); // skip the fast tier of a ternary
        const perCall = m.quota_type === 1 ? Number(m.model_price) * ratio : undefined;
        return {
          model: String(m.model_name),
          vendor: vendors.get(m.vendor_id) ?? 'Other',
          input: perCall ? undefined : (coef(base, 'p') ?? Number(m.model_ratio) * 2 * ratio),
          output: perCall ? undefined : (coef(base, 'c') ?? Number(m.model_ratio) * 2 * Number(m.completion_ratio) * ratio),
          cacheRead: perCall ? undefined : coef(base, 'cr'),
          perCall,
          fastTier: expr.includes('"fast"'),
          endpoints: (m.supported_endpoint_types ?? []) as string[],
        };
      })
      .sort((a, b) => a.vendor.localeCompare(b.vendor) || (a.input ?? 0) - (b.input ?? 0) || a.model.localeCompare(b.model));
    this.modelsCache = { at: now, list };
    return list;
  }
  private modelsCache?: { at: number; list: ModelPrice[] };

  /**
   * The free-chat token (free.ts): find or create `name` (pool user, no quota yet, only `models`), with its key.
   * It is a limited token, so pool() counts what it holds as owed, like a sold key.
   */
  async freeToken(name: string, models: string[]): Promise<{ id: number; key: string }> {
    let id = await this.findToken(name);
    if (id === undefined) {
      await this.api('POST', '/api/token/', {
        name, remain_quota: 0, unlimited_quota: false, expired_time: -1, model_limits_enabled: true, model_limits: models.join(','),
      });
      id = await this.findToken(name);
      if (id === undefined) throw new Error('new-api: free token created but not found');
    }
    const { key } = await this.api('POST', `/api/token/${id}/key`);
    return { id, key: 'sk-' + String(key).replace(/^sk-/, '') };
  }

  /**
   * A new day of free chat: the token holds exactly `budget` FIAT (yesterday's rest is not carried over), may call
   * only `models`, and an exhausted one (status 4) is turned back on. A token the operator disabled (status 2) stays
   * off: that is the kill switch. Same PUT rules as topUp (whole object back, status kept, then status_only).
   */
  async resetFreeToken(id: number, budget: number, models: string[]): Promise<{ status: number }> {
    const { quotaPerUnit, price } = await this.status();
    const t = await this.token(id);
    if (!t) throw new Error('new-api: free token not found');
    await this.api('PUT', '/api/token/', {
      ...t, remain_quota: Math.round((budget / price) * quotaPerUnit), unlimited_quota: false,
      model_limits_enabled: true, model_limits: models.join(','),
    });
    this.invalidatePool();
    if (t.status === 4) {
      await this.api('PUT', '/api/token/?status_only=true', { id, status: 1 });
      this.invalidatePool();
    }
    const after = await this.token(id);
    return { status: Number(after?.status ?? 0) };
  }

  /** A sold key's balance in FIAT (one token read, for the chat page after every reply); undefined if the token is gone. */
  async balance(tokenId: number): Promise<{ used: number; remaining: number; exhausted: boolean } | undefined> {
    const { quotaPerUnit, price } = await this.status();
    const t = await this.token(tokenId);
    if (!t) return undefined;
    const money = (q: number) => (Number(q) / quotaPerUnit) * price;
    return { used: money(t.used_quota), remaining: money(t.remain_quota), exhausted: t.status === 4 };
  }

  /** What a sold key has spent: balance in FIAT + its latest calls (only fields safe to show the key holder). */
  async usage(o: Order): Promise<KeyUsage> {
    const id = o.apiKey!.tokenId;
    const { quotaPerUnit, price } = await this.status();
    const money = (q: number) => (Number(q) / quotaPerUnit) * price;
    const t = await this.api('GET', `/api/token/${id}`);
    // type=2: consume logs. new-api filters by token name; we re-check the id in case two names ever collide
    const d = await this.api('GET', `/api/log/self?p=1&page_size=20&type=2&token_name=${encodeURIComponent(`btc-${o.id}`)}`);
    const items: any[] = (Array.isArray(d) ? d : (d?.items ?? [])).filter((l: any) => l.token_id === id);
    return {
      used: money(t.used_quota),
      remaining: money(t.remain_quota),
      calls: items.map((l) => ({
        time: Number(l.created_at),
        model: String(l.model_name),
        promptTokens: Number(l.prompt_tokens),
        completionTokens: Number(l.completion_tokens),
        cost: money(l.quota),
        seconds: Number(l.use_time),
      })),
      totalCalls: Number(d?.total ?? items.length),
    };
  }

  /**
   * Latest calls of every key in the pool, for the /network page: which channel served which model when.
   * new-api's user log keeps the channel id (it only blanks the channel name); nothing else leaves here.
   */
  async recentCalls(n: number): Promise<Array<{ requestId: string; time: number; model: string; channel: number }>> {
    const d = await this.api('GET', `/api/log/self?p=1&page_size=${n}&type=2`);
    const items: any[] = Array.isArray(d) ? d : (d?.items ?? []);
    return items.map((l) => ({
      requestId: String(l.request_id || `${l.id}-${l.created_at}`),
      time: Number(l.created_at),
      model: String(l.model_name),
      channel: Number(l.channel),
    }));
  }

  /** Create (or find again) the key for a paid order. `money` (+ its bonus) is in FIAT; it buys credit / Price units. */
  async createKey(o: Order): Promise<ApiKey> {
    const name = `btc-${o.id}`;
    const { quotaPerUnit, price, serverAddress } = await this.status();
    let id = await this.findToken(name);
    if (id === undefined) {
      await this.api('POST', '/api/token/', {
        name,
        remain_quota: Math.round((creditOf(o) / price) * quotaPerUnit), // bonus included
        unlimited_quota: false,
        expired_time: -1,
      });
      this.invalidatePool();
      id = await this.findToken(name);
      if (id === undefined) throw new Error('new-api: token created but not found');
    }
    this.invalidatePool();
    const { key } = await this.api('POST', `/api/token/${id}/key`);
    const base = this.baseUrlEnv || (serverAddress ? serverAddress.replace(/\/$/, '') + '/v1' : this.url + '/v1');
    return { key: 'sk-' + String(key).replace(/^sk-/, ''), baseUrl: base, tokenId: id };
  }
}
