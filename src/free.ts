// Free chat for visitors without a key (the chat page at /): a few cheap models, paid from the key shop's pool.
//
// Two caps, each enforced where it can't be bypassed:
//   - money: one gateway-held new-api token (`s4t-free-chat`, pool user, only FREE_MODELS) whose remain_quota is set to
//     FREE_BUDGET (FIAT) at the first free message of each UTC day. new-api itself refuses calls once it is spent,
//     whatever happens here (crash, bug, many visitors). The day it was last reset is saved in the ledger, so a
//     restart doesn't hand out a second budget. Disabling the token in new-api turns free chat off.
//   - messages: FREE_PER_DAY per visitor per UTC day, counted in memory under a keyed hash of the IP (the key is
//     random per process; nothing is written to disk or the log, so a restart forgives today's count).
// Requests are text only, trimmed to the last FREE_MAX_MESSAGES messages / FREE_MAX_CHARS characters, and replies
// capped at FREE_MAX_TOKENS. Off unless FREE_MODELS is set.
import crypto from 'node:crypto';

export interface FreeConfig {
  models: string[];
  perDay: number; // messages per visitor per UTC day
  budget: number; // FIAT per UTC day, for all visitors together
  maxTokens: number; // reply cap (max_tokens)
  maxMessages: number;
  maxChars: number;
}

export function freeFromEnv(env: NodeJS.ProcessEnv): FreeConfig | undefined {
  const models = (env.FREE_MODELS ?? '').split(',').map((m) => m.trim()).filter(Boolean);
  if (!models.length) return undefined;
  const num = (v: string | undefined, d: number, min: number, max: number) => {
    const n = v === undefined || v === '' ? d : Number(v);
    if (!Number.isFinite(n) || n < min || n > max) throw new Error(`free chat: ${n} is out of range ${min}…${max}`);
    return n;
  };
  return {
    models,
    perDay: Math.floor(num(env.FREE_PER_DAY, 20, 1, 1000)),
    budget: num(env.FREE_BUDGET, 1, 0.01, 100),
    maxTokens: Math.floor(num(env.FREE_MAX_TOKENS, 1000, 64, 8000)),
    maxMessages: Math.floor(num(env.FREE_MAX_MESSAGES, 12, 1, 100)),
    maxChars: Math.floor(num(env.FREE_MAX_CHARS, 12000, 500, 200000)),
  };
}

export const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);

export interface ChatMessage { role: 'system' | 'user' | 'assistant'; content: string }

/**
 * The messages a free request may send, or why not (a sentence for the visitor). Text only; one system message at
 * the start (≤ 2000 chars); the last message is the visitor's (≤ half of maxChars); older messages are dropped from
 * the front until at most maxMessages / maxChars remain, so long chats keep working with less memory.
 */
export function trimMessages(raw: unknown, cfg: Pick<FreeConfig, 'maxMessages' | 'maxChars'>): ChatMessage[] | string {
  if (!Array.isArray(raw) || !raw.length) return 'No message.';
  const msgs: ChatMessage[] = [];
  for (const [i, m] of raw.entries()) {
    const role = (m as any)?.role, content = (m as any)?.content;
    if (typeof content !== 'string') return 'Images and files need a key. Free models take text only.';
    if (role === 'system') {
      if (i !== 0) return 'Instructions go first.';
      if (content.length > 2000) return 'Instructions are too long for free chat (2,000 characters).';
    } else if (role !== 'user' && role !== 'assistant') return 'Unknown message role.';
    msgs.push({ role, content });
  }
  const last = msgs[msgs.length - 1];
  if (last.role !== 'user' || !last.content.trim()) return 'No message.';
  if (last.content.length > cfg.maxChars / 2) return `That message is too long for free chat (${Math.floor(cfg.maxChars / 2).toLocaleString('en')} characters). With a key there's no such limit.`;
  const system = msgs[0].role === 'system' ? [msgs.shift()!] : [];
  const size = () => [...system, ...msgs].reduce((n, m) => n + m.content.length, 0);
  while (msgs.length > 1 && (msgs.length + system.length > cfg.maxMessages || size() > cfg.maxChars)) msgs.shift();
  while (msgs.length > 1 && msgs[0].role !== 'user') msgs.shift(); // a chat starts with the visitor
  return [...system, ...msgs];
}

/** Messages per visitor today, in memory only. `who` is a keyed hash of the IP: the raw address is never kept. */
export class VisitorCounts {
  private secret = crypto.randomBytes(32);
  private day = '';
  private counts = new Map<string, number>();
  private perDay: number;
  constructor(perDay: number) { this.perDay = perDay; }
  private key(ip: string, now: number): string {
    const d = utcDay(now);
    if (d !== this.day) { this.day = d; this.counts.clear(); }
    return crypto.createHmac('sha256', this.secret).update(ip).digest('base64url').slice(0, 16);
  }
  left(ip: string, now: number): number {
    return Math.max(0, this.perDay - (this.counts.get(this.key(ip, now)) ?? 0));
  }
  /** Count one message; false (and nothing counted) when none are left today. */
  take(ip: string, now: number): boolean {
    const k = this.key(ip, now);
    const n = this.counts.get(k) ?? 0;
    if (n >= this.perDay) return false;
    this.counts.set(k, n + 1);
    return true;
  }
  /** Give a message back (the model never answered). */
  refund(ip: string, now: number): void {
    const k = this.key(ip, now);
    const n = this.counts.get(k) ?? 0;
    if (n > 0) this.counts.set(k, n - 1);
  }
}

export interface FreeShop {
  freeToken(name: string, models: string[]): Promise<{ id: number; key: string }>;
  resetFreeToken(id: number, budget: number, models: string[]): Promise<{ status: number }>;
}

export const FREE_TOKEN_NAME = 's4t-free-chat';

/**
 * The free-chat token, reset once per UTC day. `state` is the ledger's `free` record ({day} of the last reset),
 * `save` persists it. Calls are serialized, so two first-messages of a day reset the token once.
 */
export class FreeDesk {
  private token?: { id: number; key: string };
  private chain: Promise<unknown> = Promise.resolve();
  readonly cfg: FreeConfig;
  private shop: FreeShop;
  private state: () => { day?: string };
  private save: () => void;
  private log: (msg: string) => void;
  constructor(
    cfg: FreeConfig,
    shop: FreeShop,
    state: () => { day?: string },
    save: () => void,
    log: (msg: string) => void = (m) => console.log(m),
  ) {
    this.cfg = cfg;
    this.shop = shop;
    this.state = state;
    this.save = save;
    this.log = log;
  }

  /** The key to call new-api with, after today's reset. Throws when new-api can't be reached. */
  ready(now: number): Promise<string> {
    const run = this.chain.then(async () => {
      this.token ??= await this.shop.freeToken(FREE_TOKEN_NAME, this.cfg.models);
      const day = utcDay(now);
      if (this.state().day !== day) {
        const { status } = await this.shop.resetFreeToken(this.token.id, this.cfg.budget, this.cfg.models);
        const prevDay = this.state().day;
        this.state().day = day;
        try {
          this.save();
        } catch (e) {
          this.state().day = prevDay;
          throw e;
        }
        this.log(`🆓 free chat: new day ${day}, budget ${this.cfg.budget}${status === 1 ? '' : ` (token status ${status}: off)`}`);
      }
      return this.token.key;
    });
    this.chain = run.catch(() => {});
    return run;
  }

  /** Forget the cached token (it was deleted or its key changed); the next call finds or creates it again. */
  forget(): void {
    this.token = undefined;
  }

  // the day new-api said the budget is spent: later requests that day are answered here, without a call
  private spentDay = '';
  markSpent(now: number): void { this.spentDay = utcDay(now); }
  spent(now: number): boolean { return this.spentDay === utcDay(now); }
}

/** A free model's failure in words for the visitor; `budget` = today's free money is spent (or free chat is off). */
export function freeError(status: number, body: string): { status: number; kind: string; error: string } {
  if (status === 401 || status === 403 || /quota|exhausted|insufficient/i.test(body)) {
    return { status: 429, kind: 'budget', error: "Today's free messages for everyone are used up. Get a key to keep chatting, or come back tomorrow." };
  }
  if (/model_not_found/.test(body)) return { status: 503, kind: 'model', error: "This free model isn't available right now. Try another one." };
  if (status === 429) return { status: 429, kind: 'busy', error: 'Too many requests right now. Wait a moment and retry.' };
  return { status: 502, kind: 'upstream', error: `The model's provider failed (${status}). Retry, or try another model.` };
}
