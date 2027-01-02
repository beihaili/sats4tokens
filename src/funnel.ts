// Funnel counting for the shop: homepage views per day and per `?ref=` (which post someone came from), joined with
// the ledger's orders and payments. No IP, no cookie, nothing per person: the homepage sends one beacon per load
// (POST /api/hit {ref, first}), `first` = this browser's first visit (a flag in its own localStorage). Bots that
// don't run JS (link previews, crawlers) never send it. Counts are not proof against someone inflating them.
import fs from 'node:fs';
import path from 'node:path';
import type { Order } from './ledger.ts';

export interface DayCounts {
  views: number;
  visitors: number; // first visits
  setupCopies?: number;
}
interface Stats {
  days: Record<string, Record<string, DayCounts>>; // 'YYYY-MM-DD' (UTC) → ref → counts
}

const KEEP_DAYS = 120;
const MAX_REFS_PER_DAY = 50;

const FORBIDDEN_REFS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
  '__definegetter__',
  '__definesetter__',
  '__lookupgetter__',
  '__lookupsetter__',
]);

/** A ref as it may be stored: short, lowercase [a-z0-9_-]; none → 'direct', anything else → 'other'. */
export function cleanRef(ref: unknown): string {
  const r = String(ref ?? '').trim().toLowerCase();
  if (!r) return 'direct';
  if (FORBIDDEN_REFS.has(r)) return 'other';
  return /^[a-z0-9_-]{1,24}$/.test(r) ? r : 'other';
}

const DAY_MS = 86_400_000;
const dayCache = new Map<number, string>();

export const dayOf = (ms: number): string => {
  if (!Number.isFinite(ms)) return new Date(ms).toISOString().slice(0, 10);
  const dayNum = Math.floor(ms / DAY_MS);
  let cached = dayCache.get(dayNum);
  if (cached === undefined) {
    cached = new Date(dayNum * DAY_MS).toISOString().slice(0, 10);
    if (dayCache.size >= 1024) dayCache.clear();
    dayCache.set(dayNum, cached);
  }
  return cached;
};

export interface FunnelRow {
  day: string;
  ref: string;
  views: number;
  visitors: number;
  setupCopies: number;
  orders: number; // key shop orders made (new keys + manual top-ups; auto top-ups are ref 'auto')
  paid: number;
  money: number; // FIAT paid (without bonus)
}

/** Payment methods over the same window: which ones buyers opened and which ones paid (all orders, console top-ups too). */
export interface MethodRow {
  via: string; // 'lightning', 'cashu', or a stablecoin rail ('tron-usdt', 'base-usdc', …)
  picked: number; // orders that opened it: an invoice, a quote on that rail; Cashu leaves no trace until it pays
  paid: number;
  money: number; // FIAT credited (a stablecoin order paid short counts its share)
}

export class Funnel {
  file: string;
  data: Stats;
  private dirty = false;

  constructor(file: string) {
    this.file = file;
    try {
      this.data = JSON.parse(fs.readFileSync(file, 'utf8')) as Stats;
    } catch {
      this.data = { days: {} };
    }
  }

  private bucket(ref: string, now: number): DayCounts {
    const safeRef = cleanRef(ref);
    const dk = dayOf(now);
    const day = Object.hasOwn(this.data.days, dk) ? this.data.days[dk]! : (this.data.days[dk] = Object.create(null));
    const key = !Object.hasOwn(day, safeRef) && Object.keys(day).length >= MAX_REFS_PER_DAY ? 'other' : safeRef;
    return Object.hasOwn(day, key) ? day[key]! : (day[key] = { views: 0, visitors: 0 });
  }

  hit(ref: string, first: boolean, now: number): void {
    const c = this.bucket(ref, now);
    c.views++;
    if (first) c.visitors++;
    this.dirty = true;
  }

  setupCopy(ref: string, now: number): void {
    const c = this.bucket(ref, now);
    c.setupCopies = (c.setupCopies ?? 0) + 1;
    this.dirty = true;
  }

  /** Write if anything changed (called every minute and on shutdown; losing a minute of counts is fine). */
  flush(now = Date.now()): void {
    if (!this.dirty) return;
    const oldest = dayOf(now - KEEP_DAYS * 86400_000);
    for (const d of Object.keys(this.data.days)) if (d < oldest) delete this.data.days[d];
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.data));
    fs.renameSync(this.file + '.tmp', this.file);
    this.dirty = false;
  }

  /** Last `days` days, newest first: one row per (day, ref) that had views or key shop orders. */
  report(orders: Order[], days: number, now: number): FunnelRow[] {
    const fromDayNum = Math.floor((now - (days - 1) * DAY_MS) / DAY_MS);
    const fromMs = fromDayNum * DAY_MS;
    const from = dayOf(fromMs);
    const rows = new Map<string, FunnelRow>();
    const row = (day: string, ref: string) => {
      const k = day + ' ' + ref;
      let r = rows.get(k);
      if (!r) rows.set(k, (r = { day, ref, views: 0, visitors: 0, setupCopies: 0, orders: 0, paid: 0, money: 0 }));
      return r;
    };
    for (const [day, refs] of Object.entries(this.data.days)) {
      if (day < from) continue;
      for (const [ref, c] of Object.entries(refs)) {
        Object.assign(row(day, ref), { views: c.views, visitors: c.visitors, setupCopies: c.setupCopies ?? 0 });
      }
    }
    for (let i = 0; i < orders.length; i++) {
      const o = orders[i];
      if (o.kind !== 'key' && o.kind !== 'keytopup') continue;
      if (o.createdAt < fromMs) continue;
      const day = dayOf(o.createdAt);
      if (day < from) continue;
      const r = row(day, o.ref ?? 'direct');
      r.orders++;
      if (o.state === 'PAID') {
        r.paid++;
        r.money += Number(o.money);
      }
    }
    return [...rows.values()].sort((a, b) => b.day.localeCompare(a.day) || b.views - a.views || a.ref.localeCompare(b.ref));
  }

  /** Orders of the last `days` days per payment method, most paid first. */
  methods(orders: Order[], days: number, now: number): MethodRow[] {
    const fromDayNum = Math.floor((now - (days - 1) * DAY_MS) / DAY_MS);
    const fromMs = fromDayNum * DAY_MS;
    const rows = new Map<string, MethodRow>();
    const row = (via: string) => {
      let r = rows.get(via);
      if (!r) rows.set(via, (r = { via, picked: 0, paid: 0, money: 0 }));
      return r;
    };
    for (let i = 0; i < orders.length; i++) {
      const o = orders[i];
      if (o.createdAt < fromMs) continue;
      const quotes = o.stable?.quotes;
      const paidVia = o.paid?.via;
      if (!quotes || quotes.length === 0) {
        if (o.bitcoin) row('bitcoin').picked++;
        if (o.quote) row('lightning').picked++;
        if (paidVia && (paidVia !== 'bitcoin' || !o.bitcoin) && (paidVia !== 'lightning' || !o.quote)) {
          row(paidVia).picked++;
        }
      } else {
        const picked = new Set<string>();
        for (let j = 0; j < quotes.length; j++) picked.add(quotes[j].rail);
        if (o.bitcoin) picked.add('bitcoin');
        if (o.quote) picked.add('lightning');
        if (paidVia) picked.add(paidVia);
        for (const v of picked) row(v).picked++;
      }
      if (o.state === 'PAID' && o.paid) {
        const r = row(o.paid.via);
        r.paid++;
        r.money += Number(o.money) * (o.stable?.ratio ?? 1);
      }
    }
    return [...rows.values()].sort((a, b) => b.paid - a.paid || b.picked - a.picked || a.via.localeCompare(b.via));
  }
}
