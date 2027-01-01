// Manual purchase tiers are denominated in the selected currency; the quota pool uses FIAT.
export const tiers = ['1', '10', '100', '500'];
export const bonuses: Record<string, number> = { '10': 5, '100': 10, '500': 10 };
export const currencies = ['eur', 'usd', 'cny'];
export const DEFAULT_ENABLED_CURRENCIES = ['usd', 'eur'];

export function enabledCurrencies(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.ENABLED_CURRENCIES?.trim();
  if (!raw) return [...DEFAULT_ENABLED_CURRENCIES];
  const parsed = [...new Set(raw.split(',').map((s) => s.trim().toLowerCase()).filter((c) => currencies.includes(c)))];
  return parsed.length ? parsed : [...DEFAULT_ENABLED_CURRENCIES];
}

export function accountPrincipal(amount: string, rate: number): string {
  const clean = typeof amount === 'string' ? amount.trim() : '';
  if (!/^\d+(?:\.\d+)?$/.test(clean) || !Number.isFinite(rate) || rate <= 0) {
    throw new Error('Invalid currency conversion');
  }
  const value = Number(clean) * rate;
  if (!Number.isFinite(value) || value <= 0) throw new Error('Invalid currency conversion');
  const rounded = Number(value.toPrecision(12));
  if (!Number.isFinite(rounded) || rounded <= 0) throw new Error('Invalid currency conversion');
  return String(rounded);
}
