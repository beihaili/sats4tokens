// Price check for the homepage: our live price next to the model maker's list price and ppq.ai, in USD per 1M tokens.
// List and ppq prices are copied by hand from their public pricing pages (CHECKED); ours come live from new-api
// (KeyShop.models, in FIAT) and are converted to USD with today's BTC price in both currencies, so the page never
// shows a stale number of ours. A row whose model the pool can't call is left out.
import type { ModelPrice } from './keyshop.ts';

export const CHECKED = '2026-12-06';
export const SOURCES = {
  list: ['https://www.anthropic.com/pricing', 'https://openai.com/api/pricing'],
  ppq: 'https://ppq.ai/models',
};
// [input, output] USD per 1M tokens, base tier (no long-context or fast surcharge)
export const ROWS: Array<{ model: string; name: string; list: [number, number]; ppq: [number, number] }> = [
  { model: 'claude-opus-5-5', name: 'Claude Opus 5.5', list: [4, 20], ppq: [4.22, 21.1] },
  { model: 'claude-fable-5-2', name: 'Claude Fable 5.2', list: [8, 40], ppq: [8.44, 42.2] },
  { model: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', list: [2, 10], ppq: [2.11, 10.55] },
  { model: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', list: [2, 10], ppq: [2.11, 10.55] },
];

export interface Compare {
  checked: string;
  sources: typeof SOURCES;
  usdPerFiat: number;
  rows: Array<{ model: string; name: string; list: [number, number]; ppq: [number, number]; ours: [number, number]; off: number }>;
  minOff: number; // smallest "% below list price" over the rows: the number the headline may claim
}

/** Join the hand-checked rows with our live prices. `off` = % below list price (output; input is the same ratio). */
export function compare(models: ModelPrice[], usdPerFiat: number): Compare {
  const rows: Compare['rows'] = [];
  for (const r of ROWS) {
    const m = models.find((x) => x.model === r.model);
    if (m?.input === undefined || m.output === undefined) continue;
    const ours: [number, number] = [m.input * usdPerFiat, m.output * usdPerFiat];
    rows.push({ ...r, ours, off: Math.floor((1 - ours[1] / r.list[1]) * 100) });
  }
  return { checked: CHECKED, sources: SOURCES, usdPerFiat, rows, minOff: rows.length ? Math.min(...rows.map((r) => r.off)) : 0 };
}

/** USD per 1 unit of `fiat`: lives in price.ts (stablecoin checkout uses the same rate). */
export { usdPerFiat } from './price.ts';
