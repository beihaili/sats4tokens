// Merchant credentials stay in the environment; orders store only the merchant id.
import { verify, type Params } from './epay.ts';
import { isSafeNotifyUrl, type Order } from './ledger.ts';

export const MIN_PRODUCTION_EPAY_KEY_LENGTH = 16;

const PROD_NODE_ENVS = new Set(['production', 'prod', 'live']);

/** True when NODE_ENV indicates a production environment (`production`, `prod`, or `live`, case-insensitive). */
export function isProdEnv(env: Record<string, string | undefined>): boolean {
  return PROD_NODE_ENVS.has((env.NODE_ENV ?? '').trim().toLowerCase());
}

export interface Merchant { pid: string; key: string; fiat: string; notifyUrl?: string; returnUrl?: string }
export function merchantsFromEnv(env: Record<string, string | undefined>): Map<string, Merchant> {
  const rawPrimaryKey = typeof env.EPAY_KEY === 'string' ? env.EPAY_KEY : '';
  const trimmedPrimaryKey = rawPrimaryKey.trim();
  if (trimmedPrimaryKey.length === 0) {
    throw new Error('EPAY_KEY must not be empty');
  }
  const isProduction = isProdEnv(env);
  if (isProduction && trimmedPrimaryKey.length < MIN_PRODUCTION_EPAY_KEY_LENGTH) {
    throw new Error(`EPAY_KEY must be at least ${MIN_PRODUCTION_EPAY_KEY_LENGTH} characters in production`);
  }
  const primaryNotifyUrl = env.EPAY_NOTIFY_URL || undefined;
  if (primaryNotifyUrl && !isSafeNotifyUrl(primaryNotifyUrl)) {
    throw new Error('EPAY_NOTIFY_URL must be a safe public HTTP(S) endpoint');
  }
  const primary: Merchant = { pid: env.EPAY_PID || '1001', key: rawPrimaryKey, fiat: (env.FIAT || 'cny').toLowerCase(),
    notifyUrl: primaryNotifyUrl, returnUrl: env.EPAY_RETURN_URL || undefined };
  const result = new Map<string, Merchant>([[primary.pid, primary]]);
  const extra: Merchant[] = JSON.parse(env.EPAY_MERCHANTS || '[]');
  if (!Array.isArray(extra)) throw new Error('EPAY_MERCHANTS must be an array');
  for (const m of extra) {
    if (!m || !/^[a-zA-Z0-9_-]+$/.test(m.pid) || result.has(m.pid) || typeof m.key !== 'string' || m.key.trim().length < 32
      || !['cny', 'eur', 'usd'].includes(m.fiat) || !m.notifyUrl || !m.returnUrl) throw new Error('Invalid merchant configuration');
    if ([...result.values()].some(x => x.key === m.key || x.key.trim() === m.key.trim())) throw new Error('Merchants must use independent keys');
    for (const value of [m.notifyUrl, m.returnUrl]) {
      const u = new URL(value);
      if (u.protocol !== 'https:' || u.username || u.password || u.hash || u.search) throw new Error('Merchant URLs must be exact HTTPS endpoints');
    }
    if (!isSafeNotifyUrl(m.notifyUrl)) throw new Error('Merchant notifyUrl must be a safe public HTTPS endpoint');
    result.set(m.pid, m);
  }
  return result;
}
export function submitMerchant(merchants: Map<string, Merchant>, p: Params): Merchant | undefined {
  const m = merchants.get(p.pid);
  if (!m || typeof m.key !== 'string' || m.key.trim().length === 0 || !verify(p, m.key)) return undefined;
  if ((m.notifyUrl && p.notify_url !== m.notifyUrl) || (m.returnUrl && p.return_url !== m.returnUrl)) return undefined;
  if (!['bitcoin', 'lightning', 'usdc'].includes(p.type)) return undefined;
  return m;
}
export function merchantKey(merchants: Map<string, Merchant>, o: Order): string {
  const m = merchants.get(o.pid);
  if (!m || typeof m.key !== 'string' || m.key.trim().length === 0) throw new Error('Merchant unavailable');
  return m.key;
}
export const relayCheckout = (o: Order): boolean => !o.kind && ['lightning', 'usdc'].includes(o.type);
export const relayRails = ['base-usdc', 'solana-usdc'];
