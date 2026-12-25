import type { IncomingHttpHeaders } from 'node:http';

export const PRESENCE_TTL_MS = 45_000;
export const MAX_PRESENCE_ENTRIES = 1_500;
export const MAX_VISIBLE_PEERS = 9;
export const MAX_PRESENCE_PAYLOAD_BYTES = 512;

export const PRESENCE_STATIONS = ['claude', 'openai', 'gemini', 'deepseek'] as const;

export type PresenceStation = -1 | 0 | 1 | 2 | 3;
export type PresenceAvatar = 0 | 1 | 2 | 3;

export interface PresenceVisitorView {
  key: string;
  self: boolean;
  station: PresenceStation;
  avatar: PresenceAvatar;
  label: string;
}

export interface PresenceSnapshot {
  onlineCount: number;
  visitors: PresenceVisitorView[];
  ttlMs: number;
}

export interface PresenceTouchInput {
  id: string;
  station?: unknown;
  leaving?: boolean;
  now?: number;
}

export interface PresenceStoreOptions {
  ttlMs?: number;
  maxEntries?: number;
  maxVisiblePeers?: number;
}

interface StoredVisitor {
  id: string;
  station: PresenceStation;
  avatar: PresenceAvatar;
  lastSeen: number;
}

const STATION_LABELS: Record<PresenceStation, string> = {
  [-1]: 'Browsing floor',
  0: 'Anthropic · Claude',
  1: 'OpenAI · GPT',
  2: 'Google · Gemini',
  3: 'DeepSeek',
};

const STATION_ALIASES: Record<string, PresenceStation> = {
  claude: 0,
  anthropic: 0,
  openai: 1,
  gpt: 1,
  gemini: 2,
  google: 2,
  deepseek: 3,
};

const VISITOR_ID_RE = /^[a-zA-Z0-9_-]{8,40}$/;

export function sanitizeVisitorId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return VISITOR_ID_RE.test(trimmed) ? trimmed : null;
}

export function sanitizeStation(raw: unknown): PresenceStation {
  if (typeof raw === 'string') {
    const slug = raw.trim().toLowerCase();
    if (slug in STATION_ALIASES) return STATION_ALIASES[slug];
  }
  if (raw === '' || raw === null || raw === undefined) return -1;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (Number.isInteger(n) && n >= 0 && n <= 3) {
    return n as PresenceStation;
  }
  return -1;
}

function hashString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function avatarIndexForId(id: string): PresenceAvatar {
  return (hashString(id) % 4) as PresenceAvatar;
}

export function peerKeyForId(id: string): string {
  return `p_${hashString(`s4t-peer:${id}`).toString(36)}`;
}

export function stationLabelFor(station: PresenceStation): string {
  return STATION_LABELS[station] ?? STATION_LABELS[-1];
}

function firstHeader(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === 'string' ? raw.trim() : '';
}

/**
 * Strict same-origin guard for POST /api/presence.
 * Rejects cross-site browser requests while keeping same-origin and direct server/CLI requests working.
 */
export function isAllowedPresenceOrigin(headers: IncomingHttpHeaders): boolean {
  const fetchSite = firstHeader(headers['sec-fetch-site']).toLowerCase();
  if (fetchSite === 'cross-site') return false;

  const forwardedHost = firstHeader(headers['x-forwarded-host']).split(',')[0]?.trim() ?? '';
  const host = (forwardedHost || firstHeader(headers.host)).toLowerCase();

  const origin = firstHeader(headers.origin);
  if (origin) {
    if (!host) return false;
    try {
      const originUrl = new URL(origin);
      if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false;
      return originUrl.host.toLowerCase() === host;
    } catch {
      return false;
    }
  }

  const referer = firstHeader(headers.referer);
  if (referer && host) {
    try {
      const refUrl = new URL(referer);
      return refUrl.host.toLowerCase() === host;
    } catch {
      return false;
    }
  }

  return true;
}

/**
 * Zero-DB, zero-PII, bounded in-memory live presence tracker.
 * Stores only ephemeral session tokens + station index, pruned by TTL on access.
 */
export class PresenceStore {
  private readonly store = new Map<string, StoredVisitor>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxVisiblePeers: number;

  constructor(options: PresenceStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? PRESENCE_TTL_MS;
    this.maxEntries = options.maxEntries ?? MAX_PRESENCE_ENTRIES;
    this.maxVisiblePeers = options.maxVisiblePeers ?? MAX_VISIBLE_PEERS;
  }

  prune(now = Date.now()): void {
    for (const [key, entry] of this.store.entries()) {
      if (now - entry.lastSeen >= this.ttlMs) {
        this.store.delete(key);
      }
    }
  }

  touch(input: PresenceTouchInput): PresenceSnapshot {
    const now = input.now ?? Date.now();
    this.prune(now);

    if (input.leaving) {
      this.store.delete(input.id);
      return this.snapshot(null, now);
    }

    const station = sanitizeStation(input.station);
    if (!this.store.has(input.id) && this.store.size >= this.maxEntries) {
      let oldestKey: string | null = null;
      let oldestTime = Infinity;
      for (const [k, v] of this.store.entries()) {
        if (v.lastSeen < oldestTime) {
          oldestTime = v.lastSeen;
          oldestKey = k;
        }
      }
      if (oldestKey !== null) this.store.delete(oldestKey);
    }

    const existing = this.store.get(input.id);
    this.store.set(input.id, {
      id: input.id,
      station,
      avatar: existing?.avatar ?? avatarIndexForId(input.id),
      lastSeen: now,
    });

    return this.snapshot(input.id, now);
  }

  snapshot(selfId: string | null, now = Date.now()): PresenceSnapshot {
    this.prune(now);

    const visitors: PresenceVisitorView[] = [];
    if (selfId) {
      const me = this.store.get(selfId);
      if (me) {
        visitors.push({
          key: 'self',
          self: true,
          station: me.station,
          avatar: me.avatar,
          label: stationLabelFor(me.station),
        });
      }
    }

    const peers = [...this.store.values()]
      .filter((entry) => entry.id !== selfId)
      .sort((a, b) => b.lastSeen - a.lastSeen)
      .slice(0, this.maxVisiblePeers);

    for (const peer of peers) {
      visitors.push({
        key: peerKeyForId(peer.id),
        self: false,
        station: peer.station,
        avatar: peer.avatar,
        label: stationLabelFor(peer.station),
      });
    }

    return {
      onlineCount: this.store.size,
      visitors,
      ttlMs: this.ttlMs,
    };
  }

  size(now = Date.now()): number {
    this.prune(now);
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }
}
