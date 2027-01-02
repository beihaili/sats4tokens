// Zero-JS SSR pricing comparison pages (/pricing, /rates, and fallback tables for /, /buy, /calculator)
// plus CORS-open machine-readable datasets (/pricing.json, /pricing.csv, /datapackage.json) backed by web/catalog.json.
import crypto from 'node:crypto';
import { loadCanonicalCatalog, type CanonicalCatalog, type CatalogModel } from './catalog.ts';
import { compare } from './compare.ts';

export const PRICING_LICENSE_ID = 'CC-BY-4.0';
export const PRICING_LICENSE_NAME = 'CC BY 4.0';
export const PRICING_LICENSE_URL = 'https://creativecommons.org/licenses/by/4.0/';

const POW10_BIG = Array.from({ length: 64 }, (_, i) => 10n ** BigInt(i));
const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);

export interface PricingRow {
  model: string;
  label: string;
  provider: string;
  category: CatalogModel['category'];
  pricingUnit: 'per_1m_tokens' | 'per_call';
  endpoints: string[];
  codexOnly: boolean;
  claudeCodeOnly: boolean;
  fastTier: boolean;
  longContextThreshold: number | null;
  officialInputUsdPer1M: number | null;
  officialCacheReadUsdPer1M: number | null;
  officialOutputUsdPer1M: number | null;
  s4tInputUsdPer1M: number | null;
  s4tCacheReadUsdPer1M: number | null;
  s4tCacheWrite5mUsdPer1M: number | null;
  s4tOutputUsdPer1M: number | null;
  s4tInputSatsPer1M: number | null;
  s4tCacheReadSatsPer1M: number | null;
  s4tCacheWrite5mSatsPer1M: number | null;
  s4tOutputSatsPer1M: number | null;
  s4tPerCallUsd: number | null;
  s4tPerCallSats: number | null;
  example1mIn200kOutUsd: number | null;
  example1mIn200kOutSats: number | null;
  discountVsListPct: number | null;
  notes: string;
  checkedAtUtc: string;
  license: string;
}

export interface PricingDataset {
  schemaVersion: number;
  provider: string;
  url: string;
  canonicalCatalogUrl: string;
  license: string;
  licenseUrl: string;
  checkedDate: string;
  checkedAtUtc: string;
  modelCount: number;
  currencies: string[];
  paymentRails: string[];
  bonusTiers: Record<string, number>;
  referenceSnapshot: {
    btcUsd: number;
    btcUsdSource: string;
    usdPerEur: number;
    eurPerUnit: number;
    formula: string;
  };
  workedExample: {
    description: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    s4tUsd: number;
    s4tSats: number;
    officialListUsd: number | null;
  };
  disclaimer: string;
  sources: string[];
  rows: PricingRow[];
}

function roundUsd(value: number): number {
  return Number(value.toFixed(6));
}

function pow10Big(exp: number): bigint {
  return exp < POW10_BIG.length ? POW10_BIG[exp] : 10n ** BigInt(exp);
}

function decimalToRational(n: number): [bigint, bigint] {
  if (n === 0) return [0n, 1n];
  const s = String(n);
  const eIdx = s.indexOf('e') >= 0 ? s.indexOf('e') : s.indexOf('E');
  const mEnd = eIdx >= 0 ? eIdx : s.length;
  const exp = eIdx >= 0 ? Number.parseInt(s.slice(eIdx + 1), 10) : 0;
  const dotIdx = s.indexOf('.');
  let digits: string;
  let fracLen = 0;
  if (dotIdx >= 0 && dotIdx < mEnd) {
    digits = s.slice(0, dotIdx) + s.slice(dotIdx + 1, mEnd);
    fracLen = mEnd - dotIdx - 1;
  } else {
    digits = eIdx >= 0 ? s.slice(0, mEnd) : s;
  }
  let start = 0;
  while (start < digits.length - 1 && digits.charCodeAt(start) === 48) start++;
  const num = BigInt(start > 0 ? digits.slice(start) : (digits || '0'));
  const shift = exp - fracLen;
  if (shift >= 0) return [shift === 0 ? num : num * pow10Big(shift), 1n];
  return [num, pow10Big(-shift)];
}

export function satsCeilExact(usd: number, btcUsd: number): number {
  if (!Number.isFinite(usd) || !Number.isFinite(btcUsd) || btcUsd <= 0 || usd <= 0) return 0;
  const exactSats = (usd / btcUsd) * 1e8;
  if (exactSats >= 1e-9 && exactSats < 1e12) {
    const margin = exactSats * 1e-11;
    const cLo = Math.ceil(exactSats - margin);
    const cHi = Math.ceil(exactSats + margin);
    if (cLo === cHi && cLo >= 1) return cLo;
  } else if (exactSats > 0 && exactSats < 1e-9) {
    return 1;
  }
  const [uNum, uDen] = decimalToRational(usd);
  const [bNum, bDen] = decimalToRational(btcUsd);
  const num = uNum * bDen * 100_000_000n;
  const den = uDen * bNum;
  const ceilBig = (num + den - 1n) / den;
  if (ceilBig > MAX_SAFE_BIG) throw new RangeError('sats conversion overflow');
  return Math.max(1, Number(ceilBig));
}

export function officialCacheReadUsd(m: CatalogModel): number | null {
  if (!Array.isArray(m.listUsd) || m.listUsd.length !== 2) return null;
  const listIn = m.listUsd[0];
  if (!Number.isFinite(listIn) || listIn < 0) return null;
  // Verified late-2026 official published cache-read multipliers only (never fall back to unverified guesses):
  // - Anthropic (platform.claude.com): Fable 5.2 = 0.025x; Opus 5.5/5.6 & Sonnet 5.5/5.6 = 0.05x; Haiku 5.5 & Fable 5/5.1 = 0.10x.
  // - OpenAI (developers.openai.com): GPT-6.1/6.2/6.3 = 0.05x; GPT-6.0 = 0.10x.
  // - Google (ai.google.dev): Gemini 4 = 0.05x.
  if (/^claude-fable-5-2(?:$|-)/.test(m.model)) return roundUsd(listIn * 0.025);
  if (/^claude-(?:opus|sonnet)-5-[56](?:$|-)/.test(m.model)) return roundUsd(listIn * 0.05);
  if (/^claude-haiku-5-5(?:$|-)/.test(m.model)) return roundUsd(listIn * 0.1);
  if (/^claude-fable-5(?:$|-1(?:$|-))/.test(m.model)) return roundUsd(listIn * 0.1);
  if (/^gpt-6\.[123](?:$|-)/.test(m.model)) return roundUsd(listIn * 0.05);
  if (/^gpt-6-(?:astra|sol)(?:$|-)/.test(m.model)) return roundUsd(listIn * 0.1);
  if (/^gemini-4(?:$|-)/.test(m.model)) return roundUsd(listIn * 0.05);
  return null;
}

function buildRowNotes(m: CatalogModel): string {
  const parts: string[] = [];
  if (m.category === 'image') {
    parts.push('Billed per generated image call');
  } else {
    parts.push(
      m.endpoints.includes('anthropic') && m.endpoints.includes('openai')
        ? 'Anthropic & OpenAI API'
        : m.endpoints.includes('anthropic')
          ? 'Anthropic API'
          : 'OpenAI-compatible API',
    );
  }
  if (m.codexOnly) parts.push('Codex CLI only (responses API)');
  if (m.claudeCodeOnly) parts.push('Claude Code only');
  if (m.fastTier) parts.push('fast/priority tier 2x');
  if (m.longContextThreshold) parts.push(`long-context surcharge above ${m.longContextThreshold.toLocaleString('en-US')} input tokens`);
  if (m.cacheWrite5mUnitsPer1M && m.inputUnitsPer1M && m.inputUnitsPer1M > 0) {
    const mult = Number((m.cacheWrite5mUnitsPer1M / m.inputUnitsPer1M).toFixed(2));
    parts.push(`5m cache write ${mult}x`);
  }
  return parts.join('; ');
}

function rowFromModel(m: CatalogModel, catalog: Readonly<CanonicalCatalog>, checkedAtUtc: string): PricingRow {
  const fx = catalog.eurPerUnit * catalog.defaultUsdPerEur;
  const btcUsd = catalog.defaultBtcUsd;
  const notes = buildRowNotes(m);

  if (m.category === 'image') {
    const perCallUsd = roundUsd((m.perCallUnits ?? 0) * fx);
    return {
      model: m.model,
      label: m.label,
      provider: m.vendor,
      category: m.category,
      pricingUnit: 'per_call',
      endpoints: [...m.endpoints],
      codexOnly: m.codexOnly,
      claudeCodeOnly: m.claudeCodeOnly,
      fastTier: m.fastTier,
      longContextThreshold: m.longContextThreshold,
      officialInputUsdPer1M: null,
      officialCacheReadUsdPer1M: null,
      officialOutputUsdPer1M: null,
      s4tInputUsdPer1M: null,
      s4tCacheReadUsdPer1M: null,
      s4tCacheWrite5mUsdPer1M: null,
      s4tOutputUsdPer1M: null,
      s4tInputSatsPer1M: null,
      s4tCacheReadSatsPer1M: null,
      s4tCacheWrite5mSatsPer1M: null,
      s4tOutputSatsPer1M: null,
      s4tPerCallUsd: perCallUsd,
      s4tPerCallSats: satsCeilExact(perCallUsd, btcUsd),
      example1mIn200kOutUsd: null,
      example1mIn200kOutSats: null,
      discountVsListPct: null,
      notes,
      checkedAtUtc,
      license: PRICING_LICENSE_ID,
    };
  }

  const inRaw = (m.inputUnitsPer1M ?? 0) * fx;
  const outRaw = (m.outputUnitsPer1M ?? 0) * fx;
  const hasCacheRead = typeof m.cacheReadUnitsPer1M === 'number' && Number.isFinite(m.cacheReadUnitsPer1M);
  const crRaw = hasCacheRead ? m.cacheReadUnitsPer1M! * fx : null;
  const hasCacheWrite5m = typeof m.cacheWrite5mUnitsPer1M === 'number' && Number.isFinite(m.cacheWrite5mUnitsPer1M);
  const cw5mRaw = hasCacheWrite5m ? m.cacheWrite5mUnitsPer1M! * fx : null;

  // Publish rounded 6-decimal USD values and derive every integer satoshi count from those exact published USD values.
  const inUsd = roundUsd(inRaw);
  const outUsd = roundUsd(outRaw);
  const crUsd = crRaw !== null ? roundUsd(crRaw) : null;
  const cw5mUsd = cw5mRaw !== null ? roundUsd(cw5mRaw) : null;
  const exampleUsd = roundUsd(inRaw + 0.2 * outRaw);

  const offIn = Array.isArray(m.listUsd) && m.listUsd.length === 2 ? m.listUsd[0] : null;
  const offOut = Array.isArray(m.listUsd) && m.listUsd.length === 2 ? m.listUsd[1] : null;
  const offCr = officialCacheReadUsd(m);
  const rawDiscountPct = offOut !== null && offOut > 0
    ? Math.trunc(Number(((1 - outUsd / offOut) * 100).toFixed(9)))
    : null;
  const discount = rawDiscountPct === 0 ? 0 : rawDiscountPct;

  return {
    model: m.model,
    label: m.label,
    provider: m.vendor,
    category: m.category,
    pricingUnit: 'per_1m_tokens',
    endpoints: [...m.endpoints],
    codexOnly: m.codexOnly,
    claudeCodeOnly: m.claudeCodeOnly,
    fastTier: m.fastTier,
    longContextThreshold: m.longContextThreshold,
    officialInputUsdPer1M: offIn,
    officialCacheReadUsdPer1M: offCr,
    officialOutputUsdPer1M: offOut,
    s4tInputUsdPer1M: inUsd,
    s4tCacheReadUsdPer1M: crUsd,
    s4tCacheWrite5mUsdPer1M: cw5mUsd,
    s4tOutputUsdPer1M: outUsd,
    s4tInputSatsPer1M: satsCeilExact(inUsd, btcUsd),
    s4tCacheReadSatsPer1M: crUsd !== null ? satsCeilExact(crUsd, btcUsd) : null,
    s4tCacheWrite5mSatsPer1M: cw5mUsd !== null ? satsCeilExact(cw5mUsd, btcUsd) : null,
    s4tOutputSatsPer1M: satsCeilExact(outUsd, btcUsd),
    s4tPerCallUsd: null,
    s4tPerCallSats: null,
    example1mIn200kOutUsd: exampleUsd,
    example1mIn200kOutSats: satsCeilExact(exampleUsd, btcUsd),
    discountVsListPct: discount,
    notes,
    checkedAtUtc,
    license: PRICING_LICENSE_ID,
  };
}

let cachedDataset: PricingDataset | undefined;

/** Build a deterministic GEO pricing dataset from any CanonicalCatalog snapshot. */
export function buildPricingDatasetFromCatalog(catalog: Readonly<CanonicalCatalog>): PricingDataset {
  const checkedDate = catalog.checked;
  const checkedAtUtc = `${checkedDate}T00:00:00Z`;
  const rows = catalog.models.map((m) => rowFromModel(m, catalog, checkedAtUtc));
  const sonnet = rows.find((r) => r.model === 'claude-sonnet-5-5')
    ?? rows.find((r) => r.pricingUnit === 'per_1m_tokens')
    ?? rows[0];
  const officialSonnetWorkload =
    sonnet && sonnet.officialInputUsdPer1M !== null && sonnet.officialOutputUsdPer1M !== null
      ? roundUsd(sonnet.officialInputUsdPer1M + 0.2 * sonnet.officialOutputUsdPer1M)
      : null;

  return {
    schemaVersion: 1,
    provider: 'Sats4Tokens',
    url: 'https://sats4tokens.com/pricing',
    canonicalCatalogUrl: 'https://sats4tokens.com/api/catalog',
    license: PRICING_LICENSE_ID,
    licenseUrl: PRICING_LICENSE_URL,
    checkedDate,
    checkedAtUtc,
    modelCount: rows.length,
    currencies: ['USD', 'EUR', 'USDC', 'USDT', 'BTC_SATS'],
    paymentRails: ['Base/Solana USDC', 'Tron/Solana USDT', 'Lightning (BOLT11 sats)', 'Cashu eCash (NUT-03/13)'],
    bonusTiers: { ...catalog.bonuses },
    referenceSnapshot: {
      btcUsd: catalog.defaultBtcUsd,
      btcUsdSource: 'Canonical reference snapshot (live checkout locks CoinGecko/Coinbase/mempool.space spot at order creation)',
      usdPerEur: catalog.defaultUsdPerEur,
      eurPerUnit: catalog.eurPerUnit,
      formula: `s4t_usd_per_1m = round6(units_per_1m * ${catalog.eurPerUnit} * ${catalog.defaultUsdPerEur}); s4t_sats_per_1m = ceil((s4t_usd_per_1m / ${catalog.defaultBtcUsd}) * 100000000)`,
    },
    workedExample: {
      description: `1,000,000 uncached input tokens + 200,000 output tokens at 1 BTC = $${catalog.defaultBtcUsd.toLocaleString('en-US')}`,
      model: sonnet?.model ?? '',
      inputTokens: 1_000_000,
      outputTokens: 200_000,
      s4tUsd: sonnet?.example1mIn200kOutUsd ?? 0,
      s4tSats: sonnet?.example1mIn200kOutSats ?? 0,
      officialListUsd: officialSonnetWorkload,
    },
    disclaimer:
      `Operator price notice: rates shown are Sats4Tokens catalog prices checked at ${checkedAtUtc}, not an official vendor invoice or model-identity proof. Live checkout quotes lock spot BTC/USD and EUR/USD when an order is created via POST /api/buy. Lightning and Cashu mint balances are custodial; hold at most one day of spend.`,
    sources: [
      'https://developers.openai.com/api/docs/pricing',
      'https://platform.claude.com/docs/en/build-with-claude/prompt-caching',
      'https://ai.google.dev/gemini-api/docs/pricing',
    ],
    rows,
  };
}

/** Build and cache the deterministic canonical GEO pricing dataset from web/catalog.json. */
export function buildPricingDataset(): PricingDataset {
  if (cachedDataset) return cachedDataset;
  cachedDataset = buildPricingDatasetFromCatalog(loadCanonicalCatalog());
  return cachedDataset;
}

const BENIGN_NEGATIVE_NUMBER_RE = /^-\d+(?:\.\d+)?$/;
const CSV_LEADING_IGNORABLE_RE = /^[\s\u0000-\u0020\u007F\u00A0\u00AD\u1680\u180E\u2000-\u200F\u2028-\u202F\u205F\u2060-\u206F\u3000\uFEFF]+/;
const CSV_FORMULA_PREFIX_RE = /^[=+\-@|\t\r\u2212]/;

function isCsvFormulaPrefix(str: string): boolean {
  if (!str || BENIGN_NEGATIVE_NUMBER_RE.test(str)) return false;
  if (CSV_FORMULA_PREFIX_RE.test(str)) return true;
  const stripped = str.replace(CSV_LEADING_IGNORABLE_RE, '');
  if (!stripped) return false;
  if (CSV_FORMULA_PREFIX_RE.test(stripped)) return true;
  const nfkc = stripped.normalize('NFKC').replace(CSV_LEADING_IGNORABLE_RE, '');
  return CSV_FORMULA_PREFIX_RE.test(nfkc);
}

/** Serialize one CSV cell per RFC 4180 with CWE-1236 formula-injection protection. */
export function csvCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  const raw = String(value);
  const safe = isCsvFormulaPrefix(raw) ? `'${raw}` : raw;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export interface FrictionlessField {
  name: string;
  type: 'string' | 'number' | 'integer' | 'boolean' | 'datetime';
  description: string;
}

export interface FrictionlessResource {
  name: string;
  title: string;
  profile: 'data-resource' | 'tabular-data-resource';
  path: string;
  canonicalUrl: string;
  format: 'json' | 'csv';
  mediatype: string;
  encoding: string;
  bytes: number;
  hash: string;
  sha256: string;
  row_count: number;
  dialect?: {
    delimiter: string;
    quoteChar: string;
    header: boolean;
  };
  schema?: {
    fields: FrictionlessField[];
  };
}

export interface FrictionlessDataPackage {
  $schema: string;
  profile: string;
  id: string;
  name: string;
  title: string;
  description: string;
  version: string;
  created: string;
  homepage: string;
  licenses: Array<{ name: string; path: string; title: string }>;
  contributors: Array<{ title: string; path: string; role: string }>;
  keywords: string[];
  sources: Array<{ title: string; path: string }>;
  resources: FrictionlessResource[];
}

export const PRICING_CSV_FIELDS: ReadonlyArray<FrictionlessField> = [
  { name: 'model', type: 'string', description: 'Canonical Sats4Tokens model identifier' },
  { name: 'label', type: 'string', description: 'Human-readable model display label' },
  { name: 'provider', type: 'string', description: 'Upstream model maker or family' },
  { name: 'category', type: 'string', description: 'Catalog model category (coding, fast, image, etc.)' },
  { name: 'pricing_unit', type: 'string', description: 'Billing unit (per_1m_tokens or per_call)' },
  { name: 'endpoints', type: 'string', description: 'Pipe-delimited supported API endpoints' },
  { name: 'official_input_usd_per_1m', type: 'number', description: 'Official maker input USD rate per 1M tokens' },
  { name: 'official_cache_read_usd_per_1m', type: 'number', description: 'Verified official maker prompt-cache read USD rate per 1M tokens' },
  { name: 'official_output_usd_per_1m', type: 'number', description: 'Official maker output USD rate per 1M tokens' },
  { name: 's4t_input_usd_per_1m', type: 'number', description: 'Sats4Tokens input USD rate per 1M tokens' },
  { name: 's4t_cache_read_usd_per_1m', type: 'number', description: 'Sats4Tokens prompt-cache read USD rate per 1M tokens' },
  { name: 's4t_cache_write_5m_usd_per_1m', type: 'number', description: 'Sats4Tokens 5-minute prompt-cache write USD rate per 1M tokens' },
  { name: 's4t_output_usd_per_1m', type: 'number', description: 'Sats4Tokens output USD rate per 1M tokens' },
  { name: 's4t_input_sats_per_1m', type: 'integer', description: 'Sats4Tokens input satoshis per 1M tokens at reference BTC/USD' },
  { name: 's4t_cache_read_sats_per_1m', type: 'integer', description: 'Sats4Tokens prompt-cache read satoshis per 1M tokens at reference BTC/USD' },
  { name: 's4t_cache_write_5m_sats_per_1m', type: 'integer', description: 'Sats4Tokens 5-minute prompt-cache write satoshis per 1M tokens at reference BTC/USD' },
  { name: 's4t_output_sats_per_1m', type: 'integer', description: 'Sats4Tokens output satoshis per 1M tokens at reference BTC/USD' },
  { name: 's4t_per_call_usd', type: 'number', description: 'Sats4Tokens per-call USD rate for image models' },
  { name: 's4t_per_call_sats', type: 'integer', description: 'Sats4Tokens per-call satoshis for image models' },
  { name: 'example_1m_in_200k_out_usd', type: 'number', description: 'Worked 1M uncached input + 200k output cost in USD' },
  { name: 'example_1m_in_200k_out_sats', type: 'integer', description: 'Worked 1M uncached input + 200k output cost in satoshis' },
  { name: 'discount_vs_list_pct', type: 'integer', description: 'Signed integer percentage discount (positive) or markup (negative) vs official output USD list' },
  { name: 'long_context_threshold', type: 'integer', description: 'Input token threshold where long-context surcharge begins' },
  { name: 'codex_only', type: 'boolean', description: 'Whether the model is restricted to Codex CLI responses endpoint' },
  { name: 'claude_code_only', type: 'boolean', description: 'Whether the model is restricted to Claude Code clients' },
  { name: 'fast_tier', type: 'boolean', description: 'Whether the model uses fast/priority tier multiplier' },
  { name: 'btc_usd_snapshot', type: 'number', description: 'Reference BTC/USD spot snapshot used for satoshi derivation' },
  { name: 'usd_per_eur', type: 'number', description: 'Reference EUR to USD FX rate used for catalog pricing' },
  { name: 'checked_at_utc', type: 'datetime', description: 'UTC ISO-8601 timestamp when pricing snapshot was checked' },
  { name: 'license', type: 'string', description: 'SPDX dataset license identifier' },
  { name: 'notes', type: 'string', description: 'Endpoint, surcharge, and cache-write notes' },
];

/** Serialize the pricing dataset to deterministic formatted JSON matching /pricing.json 1:1. */
export function renderPricingJson(dataset: PricingDataset = buildPricingDataset()): string {
  return JSON.stringify(dataset, null, 2) + '\n';
}

function digestResourcePayload(payload: string): { bytes: number; sha256: string; hash: string } {
  const buf = Buffer.from(payload, 'utf8');
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return {
    bytes: buf.byteLength,
    sha256,
    hash: `sha256:${sha256}`,
  };
}

/** Serialize the exact pricing dataset to RFC 4180 CSV matching /pricing HTML and /pricing.json 1:1. */
export function renderPricingCsv(dataset: PricingDataset = buildPricingDataset()): string {
  const header = PRICING_CSV_FIELDS.map((f) => f.name);
  const lines = [header.join(',')];
  for (const r of dataset.rows) {
    lines.push(
      [
        r.model,
        r.label,
        r.provider,
        r.category,
        r.pricingUnit,
        r.endpoints.join('|'),
        r.officialInputUsdPer1M,
        r.officialCacheReadUsdPer1M,
        r.officialOutputUsdPer1M,
        r.s4tInputUsdPer1M,
        r.s4tCacheReadUsdPer1M,
        r.s4tCacheWrite5mUsdPer1M,
        r.s4tOutputUsdPer1M,
        r.s4tInputSatsPer1M,
        r.s4tCacheReadSatsPer1M,
        r.s4tCacheWrite5mSatsPer1M,
        r.s4tOutputSatsPer1M,
        r.s4tPerCallUsd,
        r.s4tPerCallSats,
        r.example1mIn200kOutUsd,
        r.example1mIn200kOutSats,
        r.discountVsListPct,
        r.longContextThreshold,
        r.codexOnly,
        r.claudeCodeOnly,
        r.fastTier,
        dataset.referenceSnapshot.btcUsd,
        dataset.referenceSnapshot.usdPerEur,
        r.checkedAtUtc,
        r.license,
        r.notes,
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return lines.join('\n') + '\n';
}

/** Build a Frictionless Data Package descriptor for /pricing.json and /pricing.csv with exact bytes, SHA-256, and row_count. */
export function buildFrictionlessDataPackage(dataset: PricingDataset = buildPricingDataset()): FrictionlessDataPackage {
  const jsonPayload = renderPricingJson(dataset);
  const csvPayload = renderPricingCsv(dataset);
  const rowCount = dataset.rows.length;

  return {
    $schema: 'https://datapackage.org/profiles/2.0/datapackage.json',
    profile: 'data-package',
    id: 'https://sats4tokens.com/datapackage.json',
    name: 'sats4tokens-ai-api-pricing',
    title: 'Sats4Tokens AI API Pricing in USD & Satoshis',
    description:
      'Deterministic AI API pricing dataset in USD and Bitcoin satoshis per 1M tokens (and per-call image pricing), checked against official maker list prices and published under CC BY 4.0.',
    version: '1.0.0',
    created: dataset.checkedAtUtc,
    homepage: dataset.url,
    licenses: [
      {
        name: PRICING_LICENSE_ID,
        path: PRICING_LICENSE_URL,
        title: 'Creative Commons Attribution 4.0 International',
      },
    ],
    contributors: [
      {
        title: dataset.provider,
        path: 'https://sats4tokens.com/',
        role: 'publisher',
      },
    ],
    keywords: ['ai-pricing', 'llm-pricing', 'bitcoin', 'lightning', 'cashu', 'satoshis', 'usd', 'prompt-caching'],
    sources: [
      { title: 'Sats4Tokens Canonical Catalog', path: dataset.canonicalCatalogUrl },
      ...dataset.sources.map((src) => ({ title: src, path: src })),
    ],
    resources: [
      {
        name: 'pricing-json',
        title: 'Sats4Tokens AI API Pricing Dataset (JSON)',
        profile: 'data-resource',
        path: '/pricing.json',
        canonicalUrl: 'https://sats4tokens.com/pricing.json',
        format: 'json',
        mediatype: 'application/json',
        encoding: 'utf-8',
        ...digestResourcePayload(jsonPayload),
        row_count: rowCount,
      },
      {
        name: 'pricing-csv',
        title: 'Sats4Tokens AI API Pricing Dataset (CSV)',
        profile: 'tabular-data-resource',
        path: '/pricing.csv',
        canonicalUrl: 'https://sats4tokens.com/pricing.csv',
        format: 'csv',
        mediatype: 'text/csv',
        encoding: 'utf-8',
        ...digestResourcePayload(csvPayload),
        row_count: rowCount,
        dialect: {
          delimiter: ',',
          quoteChar: '"',
          header: true,
        },
        schema: {
          fields: PRICING_CSV_FIELDS.map((f) => ({ ...f })),
        },
      },
    ],
  };
}

/** Serialize the Frictionless Data Package manifest served at /datapackage.json. */
export function renderDataPackageJson(dataset: PricingDataset = buildPricingDataset()): string {
  return JSON.stringify(buildFrictionlessDataPackage(dataset), null, 2) + '\n';
}

export function escHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const normalizeZero = (n: number): number => (n === 0 ? 0 : n);

function fmtUsdCell(val: number | null, digits = 4): string {
  if (!isFiniteNumber(val)) return '—';
  return '$' + normalizeZero(val).toFixed(digits);
}

function fmtOfficialUsdCell(val: number | null): string {
  if (!isFiniteNumber(val)) return '—';
  return '$' + normalizeZero(val).toFixed(2);
}

function fmtSatsCell(val: number | null): string {
  if (!isFiniteNumber(val)) return '—';
  return `${normalizeZero(val).toLocaleString('en-US')} sat`;
}

function formatDiscountPrefix(pct: number | null): string {
  if (!isFiniteNumber(pct)) return '';
  if (pct > 0) return `-${pct}% vs list; `;
  if (pct < 0) return `+${Math.abs(pct)}% vs list; `;
  return '0% vs list; ';
}

function formatDiscountLabel(pct: number | null): string {
  if (!isFiniteNumber(pct)) return 'No maker USD list verified';
  if (pct > 0) return `${pct}% below list`;
  if (pct < 0) return `+${Math.abs(pct)}% above list`;
  return 'At official list (0%)';
}

interface ResolvedWorkedSample {
  model: string;
  s4tUsd: number;
  s4tSats: number;
  officialListUsd: number | null;
}

function workedSampleFromRow(r: PricingRow): ResolvedWorkedSample | null {
  if (!isFiniteNumber(r.example1mIn200kOutUsd) || !isFiniteNumber(r.example1mIn200kOutSats)) return null;
  const officialListUsd =
    isFiniteNumber(r.officialInputUsdPer1M) && isFiniteNumber(r.officialOutputUsdPer1M)
      ? roundUsd(r.officialInputUsdPer1M + 0.2 * r.officialOutputUsdPer1M)
      : null;
  return {
    model: r.model,
    s4tUsd: r.example1mIn200kOutUsd,
    s4tSats: r.example1mIn200kOutSats,
    officialListUsd,
  };
}

function resolveWorkedExamples(dataset: PricingDataset): {
  primary: ResolvedWorkedSample;
  secondary: ResolvedWorkedSample | null;
} {
  const hasWorkedExample = (r: PricingRow): boolean =>
    r.pricingUnit === 'per_1m_tokens'
    && isFiniteNumber(r.example1mIn200kOutUsd)
    && isFiniteNumber(r.example1mIn200kOutSats);

  const primaryRow =
    dataset.rows.find((r) => r.model === dataset.workedExample.model && hasWorkedExample(r))
    ?? dataset.rows.find(hasWorkedExample);
  const primaryFromRow = primaryRow ? workedSampleFromRow(primaryRow) : null;
  const primary: ResolvedWorkedSample = primaryFromRow ?? {
    model: dataset.workedExample.model,
    s4tUsd: isFiniteNumber(dataset.workedExample.s4tUsd) ? normalizeZero(dataset.workedExample.s4tUsd) : 0,
    s4tSats: isFiniteNumber(dataset.workedExample.s4tSats) ? normalizeZero(dataset.workedExample.s4tSats) : 0,
    officialListUsd: isFiniteNumber(dataset.workedExample.officialListUsd)
      ? normalizeZero(dataset.workedExample.officialListUsd)
      : null,
  };

  const secondaryRow =
    dataset.rows.find((r) => r.model === 'gpt-6.1-sol' && r.model !== primary.model && hasWorkedExample(r))
    ?? dataset.rows.find((r) => r.model !== primary.model && hasWorkedExample(r));
  const secondary = secondaryRow ? workedSampleFromRow(secondaryRow) : null;

  return { primary, secondary };
}

function formatWorkedSampleClause(sample: ResolvedWorkedSample): string {
  const listPart = isFiniteNumber(sample.officialListUsd) ? ` vs $${normalizeZero(sample.officialListUsd).toFixed(2)} official list` : '';
  return `<code>${escHtml(sample.model)}</code> totals <strong>${fmtUsdCell(sample.s4tUsd)} (${fmtSatsCell(sample.s4tSats)})</strong>${listPart}`;
}

function formatBonusTiersHtml(bonusTiers: Record<string, number>): string {
  const items = Object.entries(bonusTiers).map(
    ([tier, pct]) => `<strong>$${escHtml(tier)} / €${escHtml(tier)} (${pct > 0 ? `+${pct}%` : '0%'} bonus)</strong>`,
  );
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

function renderMainTableHtml(dataset: PricingDataset, tableClass = 'calls prices pricing-table'): string {
  const bodyRows = dataset.rows
    .map((r) => {
      if (r.pricingUnit === 'per_call') {
        const callRate = `${fmtUsdCell(r.s4tPerCallUsd)} (${fmtSatsCell(r.s4tPerCallSats)})`;
        return `<tr>
          <td class="name"><code>${escHtml(r.model)}</code></td>
          <td>${escHtml(r.provider)}</td>
          <td>—</td>
          <td>—</td>
          <td>—</td>
          <td>—</td>
          <td>—</td>
          <td>—</td>
          <td>—</td>
          <td>—</td>
          <td>—</td>
          <td>${escHtml(callRate)} / call</td>
          <td>${escHtml(r.notes)}</td>
        </tr>`;
      }
      const exStr = `${fmtUsdCell(r.example1mIn200kOutUsd)} (${fmtSatsCell(r.example1mIn200kOutSats)})`;
      const disc = formatDiscountPrefix(r.discountVsListPct);
      const cacheUsdCell = isFiniteNumber(r.s4tCacheReadUsdPer1M) ? fmtUsdCell(r.s4tCacheReadUsdPer1M) : 'N/A';
      const cacheSatsCell = isFiniteNumber(r.s4tCacheReadSatsPer1M) ? fmtSatsCell(r.s4tCacheReadSatsPer1M) : 'N/A';
      return `<tr>
        <td class="name"><code>${escHtml(r.model)}</code></td>
        <td>${escHtml(r.provider)}</td>
        <td>${fmtOfficialUsdCell(r.officialInputUsdPer1M)}</td>
        <td>${fmtOfficialUsdCell(r.officialCacheReadUsdPer1M)}</td>
        <td>${fmtOfficialUsdCell(r.officialOutputUsdPer1M)}</td>
        <td>${fmtUsdCell(r.s4tInputUsdPer1M)}</td>
        <td>${fmtSatsCell(r.s4tInputSatsPer1M)}</td>
        <td>${cacheUsdCell}</td>
        <td>${cacheSatsCell}</td>
        <td>${fmtUsdCell(r.s4tOutputUsdPer1M)}</td>
        <td>${fmtSatsCell(r.s4tOutputSatsPer1M)}</td>
        <td>${escHtml(exStr)}</td>
        <td>${escHtml(disc + r.notes)}</td>
      </tr>`;
    })
    .join('\n');

  return `<div class="scroll"><table class="${escHtml(tableClass)}">
    <thead>
      <tr>
        <th class="name">Model ID</th>
        <th>Provider</th>
        <th>Official In / 1M</th>
        <th>Official Cache / 1M</th>
        <th>Official Out / 1M</th>
        <th>S4T In / 1M (USD)</th>
        <th>S4T In / 1M (sats)</th>
        <th>S4T Cache / 1M (USD)</th>
        <th>S4T Cache / 1M (sats)</th>
        <th>S4T Out / 1M (USD)</th>
        <th>S4T Out / 1M (sats)</th>
        <th>1M In + 200k Out</th>
        <th>Notes</th>
      </tr>
    </thead>
    <tbody>
${bodyRows}
    </tbody>
  </table></div>`;
}

function hasCacheReadPricing(r: PricingRow): boolean {
  return (
    r.pricingUnit === 'per_1m_tokens'
    && isFiniteNumber(r.s4tInputUsdPer1M)
    && isFiniteNumber(r.s4tCacheReadUsdPer1M)
    && isFiniteNumber(r.s4tOutputUsdPer1M)
  );
}

/** Render the worked example rows, dynamically selecting claude-sonnet-5-5 or the first token row with cache-read pricing for the 80% cached row. */
export function renderWorkedExampleRows(dataset: PricingDataset): string {
  const picks = ['claude-sonnet-5-5', 'claude-opus-5-5', 'gpt-6.1-sol', 'deepseek-flash'];
  const picked = picks
    .map((id) => dataset.rows.find((r) => r.model === id))
    .filter((r): r is PricingRow => Boolean(r));
  const rows = picked.length > 0
    ? picked
    : dataset.rows.filter((r) => r.pricingUnit === 'per_1m_tokens').slice(0, 4);

  const cachedPick =
    dataset.rows.find((r) => r.model === 'claude-sonnet-5-5' && hasCacheReadPricing(r))
    ?? dataset.rows.find(hasCacheReadPricing)
    ?? null;
  if (cachedPick && !rows.some((r) => r.model === cachedPick.model)) {
    rows.unshift(cachedPick);
  }

  const trs: string[] = [];
  for (const r of rows) {
    const offTotal =
      isFiniteNumber(r.officialInputUsdPer1M) && isFiniteNumber(r.officialOutputUsdPer1M)
        ? `$${(r.officialInputUsdPer1M + 0.2 * r.officialOutputUsdPer1M).toFixed(2)}`
        : '—';
    const vsList = formatDiscountLabel(r.discountVsListPct);
    trs.push(`<tr>
      <td class="name"><code>${escHtml(r.model)}</code> (uncached)</td>
      <td>${escHtml(r.provider)}</td>
      <td>${escHtml(offTotal)}</td>
      <td>${fmtUsdCell(r.example1mIn200kOutUsd)}</td>
      <td>${fmtSatsCell(r.example1mIn200kOutSats)}</td>
      <td>${escHtml(vsList)}</td>
    </tr>`);

    if (cachedPick && r.model === cachedPick.model && hasCacheReadPricing(r)) {
      const warmUsd = roundUsd(0.2 * r.s4tInputUsdPer1M! + 0.8 * r.s4tCacheReadUsdPer1M! + 0.2 * r.s4tOutputUsdPer1M!);
      const warmSats = satsCeilExact(warmUsd, dataset.referenceSnapshot.btcUsd);
      const offWarmUsd =
        isFiniteNumber(r.officialInputUsdPer1M) && isFiniteNumber(r.officialCacheReadUsdPer1M) && isFiniteNumber(r.officialOutputUsdPer1M)
          ? `$${(0.2 * r.officialInputUsdPer1M + 0.8 * r.officialCacheReadUsdPer1M + 0.2 * r.officialOutputUsdPer1M).toFixed(2)}`
          : '—';
      trs.push(`<tr>
        <td class="name"><code>${escHtml(r.model)}</code> (80% cached)</td>
        <td>${escHtml(r.provider)}</td>
        <td>${escHtml(offWarmUsd)}</td>
        <td>$${warmUsd.toFixed(4)}</td>
        <td>${warmSats.toLocaleString('en-US')} sat</td>
        <td>800k cached + 200k fresh in + 200k out</td>
      </tr>`);
    }
  }

  return `<div class="scroll"><table class="calls prices">
    <thead>
      <tr>
        <th class="name">Workload (1M in + 200k out)</th>
        <th>Provider</th>
        <th>Official List USD</th>
        <th>Sats4Tokens USD</th>
        <th>Sats4Tokens Sats</th>
        <th>Notes</th>
      </tr>
    </thead>
    <tbody>${trs.join('\n')}</tbody>
  </table></div>`;
}

function renderImageTableHtml(dataset: PricingDataset): string {
  const imageRows = dataset.rows.filter((r) => r.pricingUnit === 'per_call');
  const body = imageRows
    .map(
      (r) => `<tr>
        <td class="name"><code>${escHtml(r.model)}</code></td>
        <td>${escHtml(r.provider)}</td>
        <td>${fmtUsdCell(r.s4tPerCallUsd)}</td>
        <td>${fmtSatsCell(r.s4tPerCallSats)}</td>
        <td>${escHtml(r.endpoints.join(', '))}</td>
      </tr>`,
    )
    .join('\n');
  return `<div class="scroll"><table class="calls prices">
    <thead><tr><th class="name">Image Model ID</th><th>Provider</th><th>S4T USD / Call</th><th>S4T Sats / Call</th><th>Endpoints</th></tr></thead>
    <tbody>${body}</tbody>
  </table></div>`;
}

/** Render the standalone zero-JS SSR HTML page served at /pricing and /rates. */
export function renderPricingPageHtml(dataset: PricingDataset = buildPricingDataset()): string {
  const btcFormatted = dataset.referenceSnapshot.btcUsd.toLocaleString('en-US');
  const tokenCount = dataset.rows.filter((r) => r.pricingUnit === 'per_1m_tokens').length;
  const imageCount = dataset.rows.length - tokenCount;
  const { primary, secondary } = resolveWorkedExamples(dataset);
  const workedSummary = secondary
    ? `${formatWorkedSampleClause(primary)}, and ${formatWorkedSampleClause(secondary)}.`
    : `${formatWorkedSampleClause(primary)}.`;
  const bonusSummaryHtml = formatBonusTiersHtml(dataset.bonusTiers);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <title>AI API Pricing in USD &amp; Satoshis — Sats4Tokens</title>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <meta name="description" content="Zero-JS server-rendered AI API pricing comparison table in USD and Bitcoin satoshis per 1M tokens, including prompt cache reads, worked 1M+200k example, and CC BY 4.0 JSON/CSV datasets.">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="Sats4Tokens">
  <meta property="og:title" content="AI API Pricing in USD &amp; Satoshis — Sats4Tokens">
  <meta property="og:description" content="Compare official USD list vs Sats4Tokens USD and Lightning/Cashu satoshi rates per 1M tokens across Claude, GPT, DeepSeek, Gemini, and Grok models.">
  <meta property="og:url" content="https://sats4tokens.com/pricing">
  <link rel="canonical" href="https://sats4tokens.com/pricing">
  <link rel="alternate" type="text/markdown" href="/llms.txt">
  <link rel="alternate" type="application/json" href="/pricing.json">
  <link rel="alternate" type="text/csv" href="/pricing.csv">
  <link rel="alternate" type="application/json" href="/datapackage.json">
  <meta property="og:image" content="https://sats4tokens.com/og-card.png">
  <meta name="twitter:card" content="summary_large_image">
  <link rel="stylesheet" href="/style.css?v=20270101">
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "SoftwareApplication",
        "name": "Sats4Tokens",
        "url": "https://sats4tokens.com/pricing",
        "applicationCategory": "DeveloperApplication",
        "operatingSystem": "Any",
        "description": "Prepaid, hard-capped OpenAI and Anthropic-compatible API gateway for Claude Code, Codex CLI, and developer SDKs. Pay from $1 in Base/Solana USDC, Tron USDT, Bitcoin Lightning, or Cashu eCash with no account or KYC.",
        "offers": {
          "@type": "AggregateOffer",
          "lowPrice": "1",
          "highPrice": "500",
          "priceCurrency": "USD"
        }
      },
      {
        "@type": "FAQPage",
        "mainEntity": [
          {
            "@type": "Question",
            "name": "How does Sats4Tokens pricing compare to official model maker list prices?",
            "acceptedAnswer": {
              "@type": "Answer",
              "text": "Flagship coding agent models like Claude Opus 5.5, Claude Sonnet 5.5, and GPT-6.1 Sol are billed per token below list price in USD and satoshis, with full prompt-cache read pricing published in /pricing.json and /pricing.csv under CC BY 4.0."
            }
          },
          {
            "@type": "Question",
            "name": "How can I verify real prompt-cache passthrough before loading larger credit?",
            "acceptedAnswer": {
              "@type": "Answer",
              "text": "Start with a $1 prepaid key and run npx prompt-cache-audit@0.3.0 --probe --strict locally to verify live prompt-cache read and write passthrough."
            }
          },
          {
            "@type": "Question",
            "name": "Do I need an account, email, or credit card?",
            "acceptedAnswer": {
              "@type": "Answer",
              "text": "No. Pay with Base/Solana USDC, Tron TRC-20 USDT, Bitcoin Lightning, or Cashu eCash and receive a hard-capped Bearer API key directly."
            }
          }
        ]
      }
    ]
  }
  </script>
</head>
<body class="pricing-page">
  <main class="checkout wide">
    <header class="site-top">
      <a class="brand" href="/"><img src="/mark.svg" alt="" width="40" height="25"><span>Sats<i>4</i>Tokens</span></a>
      <nav class="nav" aria-label="Site navigation">
        <a href="/">Chat</a>
        <a href="/buy">Buy key</a>
        <a href="/pricing" aria-current="page">Pricing</a>
        <a href="/calculator">Calculator</a>
        <a href="/playground">Playground</a>
        <a href="/guide">Setup guide</a>
        <a href="/claim">Free trial</a>
        <a href="/network">Network</a>
        <a href="https://github.com/sats4tokens/sats4tokens">GitHub</a>
      </nav>
    </header>

    <section class="guide-hero">
      <div class="guide-hero-top">
        <p class="eyebrow">Zero-JS Server-Rendered · Checked ${escHtml(dataset.checkedAtUtc)} · ${PRICING_LICENSE_NAME}</p>
        <span class="guide-pill ok-pill">1 BTC = $${escHtml(btcFormatted)} USD Snapshot</span>
      </div>
      <h1>AI API Pricing in USD &amp; Satoshis</h1>
      <p class="tag">Every rate below is checked at <strong>${escHtml(dataset.checkedAtUtc)}</strong> across all ${dataset.modelCount} catalog models (${tokenCount} token models per 1M tokens and ${imageCount} per-call image models) using the reference snapshot <strong>1 BTC = $${escHtml(btcFormatted)} USD</strong> and <strong>1 EUR = $${dataset.referenceSnapshot.usdPerEur} USD</strong>: <code>USD/1M = round6(units_per_1M × ${dataset.referenceSnapshot.eurPerUnit} × ${dataset.referenceSnapshot.usdPerEur})</code> and <code>satoshis/1M = ceil((USD/1M ÷ ${dataset.referenceSnapshot.btcUsd}) × 100,000,000)</code>. Operator price notice: these are Sats4Tokens catalog prices, not an official vendor invoice or model-identity proof; batch/flex endpoints are excluded, long-context and fast-tier rules appear inline per row, and live checkout locks spot BTC/USD and EUR/USD at order creation.</p>
      <div class="guide-hero-actions">
        <a class="button primary" href="/buy">Buy Prepaid Key ($1 / €1+) →</a>
        <a class="button" href="/pricing.json">Download pricing.json</a>
        <a class="button" href="/pricing.csv">Download pricing.csv</a>
        <a class="button" href="/datapackage.json">datapackage.json</a>
        <a class="button" href="/llms.txt">Read llms.txt</a>
        <a class="button" href="/calculator">Interactive Calculator</a>
      </div>
    </section>

    <section class="card" aria-labelledby="worked-heading">
      <div class="guide-section-head">
        <h2 id="worked-heading">Worked Example: 1M Input + 200k Output Tokens</h2>
        <span class="guide-pill">BTC/USD = $${escHtml(btcFormatted)}</span>
      </div>
      <p class="hint">For a 1,000,000 uncached input + 200,000 output run at $${escHtml(btcFormatted)}/BTC (${escHtml(dataset.checkedAtUtc)}), ${workedSummary}</p>
      ${renderWorkedExampleRows(dataset)}
    </section>

    <section class="card" aria-labelledby="rails-heading">
      <div class="guide-section-head">
        <h2 id="rails-heading">Payment Rails, Currencies &amp; Bonus Tiers</h2>
        <span class="guide-pill">${PRICING_LICENSE_NAME} Open Data</span>
      </div>
      <p class="hint">Sats4Tokens accepts Base/Solana USDC, Tron/Solana USDT, Bitcoin Lightning (BOLT11 sats), and Cashu eCash (NUT-03/13) in USD or EUR denominations with prepaid key bonus tiers: ${bonusSummaryHtml}. Lightning deposits bridged through the mint and Cashu balances are custodial; hold at most one day of spend.</p>
    </section>

    <section class="card" aria-labelledby="all-models-heading">
      <div class="guide-section-head">
        <h2 id="all-models-heading">Official USD vs Sats4Tokens USD &amp; Satoshis</h2>
        <span class="guide-pill">${dataset.modelCount} Models · 1:1 Parity with /pricing.json &amp; /pricing.csv</span>
      </div>
      <p class="hint">Each row below matches <a href="/pricing.json">/pricing.json</a> and <a href="/pricing.csv">/pricing.csv</a> (<a href="/datapackage.json">/datapackage.json</a> manifest) deterministically as of <code>${escHtml(dataset.checkedAtUtc)}</code>. Unverified maker USD list prices and unpublished official cache-read multipliers show <code>—</code> rather than guesses; unpublished Sats4Tokens cache-read rates show <code>N/A</code> rather than full input price.</p>
      ${renderMainTableHtml(dataset)}
    </section>

    <section class="card" aria-labelledby="image-models-heading">
      <div class="guide-section-head">
        <h2 id="image-models-heading">Per-Call Image Generation Models</h2>
        <span class="guide-pill">${imageCount} Models · Billed Per Call</span>
      </div>
      <p class="hint">Image endpoints bill a flat fee per generated image instead of per-1M token rates.</p>
      ${renderImageTableHtml(dataset)}
    </section>

    <section class="card" aria-labelledby="methodology-heading">
      <div class="guide-section-head">
        <h2 id="methodology-heading">Methodology, Upstream Sources &amp; Disclaimers</h2>
        <span class="guide-pill">Checked ${escHtml(dataset.checkedAtUtc)}</span>
      </div>
      <p class="hint">Official maker USD comparisons reference <a href="https://developers.openai.com/api/docs/pricing">OpenAI API pricing</a>, <a href="https://platform.claude.com/docs/en/build-with-claude/prompt-caching">Anthropic prompt caching docs</a>, and <a href="https://ai.google.dev/gemini-api/docs/pricing">Google Gemini API pricing</a> checked ${escHtml(dataset.checkedDate)}, while machine-readable datasets at <a href="/pricing.json">/pricing.json</a>, <a href="/pricing.csv">/pricing.csv</a>, and <a href="/datapackage.json">/datapackage.json</a> are published under <a href="${PRICING_LICENSE_URL}">${PRICING_LICENSE_NAME}</a> with open CORS and no API key.</p>
      <p class="hint">${escHtml(dataset.disclaimer)} Shared upstream routing means prompt prefixes can sit cache-adjacent to other tenants; do not send regulated secrets.</p>
    </section>
  </main>
  <script src="/ref.js?v=20270101" defer></script>
</body>
</html>`;
}

/** Render the compact zero-JS SSR fallback block injected into / (chat.html) for non-JS AI crawlers. */
export function renderPricingFallbackFragment(dataset: PricingDataset = buildPricingDataset()): string {
  const btcFormatted = isFiniteNumber(dataset.referenceSnapshot.btcUsd)
    ? normalizeZero(dataset.referenceSnapshot.btcUsd).toLocaleString('en-US')
    : '0';
  const { primary } = resolveWorkedExamples(dataset);
  const listPart = isFiniteNumber(primary.officialListUsd) ? ` vs $${normalizeZero(primary.officialListUsd).toFixed(2)} list` : '';
  return `<section class="ssr-pricing" aria-label="Zero-JS AI API Pricing Reference">
    <h1>Sats4Tokens AI API Pricing in USD &amp; Satoshis</h1>
    <p>Checked <strong>${escHtml(dataset.checkedAtUtc)}</strong> across ${dataset.modelCount} catalog models using reference snapshot <strong>1 BTC = $${escHtml(btcFormatted)} USD</strong> and <strong>1 EUR = $${dataset.referenceSnapshot.usdPerEur} USD</strong>: <code>USD/1M = round6(units × ${dataset.referenceSnapshot.eurPerUnit} × ${dataset.referenceSnapshot.usdPerEur})</code>, <code>satoshis/1M = ceil((USD/1M ÷ ${dataset.referenceSnapshot.btcUsd}) × 100,000,000)</code>. Operator price notice: these are Sats4Tokens catalog prices, not an official invoice or model-identity proof; live checkout locks spot rates when an order is created. Worked 1M input + 200k output example: <code>${escHtml(primary.model)}</code> = <strong>${fmtUsdCell(primary.s4tUsd)} (${fmtSatsCell(primary.s4tSats)})</strong>${listPart}.</p>
    <p class="ssr-links">Machine-readable &amp; full pages: <a href="/pricing">/pricing</a> · <a href="/pricing.json">/pricing.json</a> · <a href="/pricing.csv">/pricing.csv</a> · <a href="/datapackage.json">/datapackage.json</a> · <a href="/llms.txt">/llms.txt</a> · <a href="/buy">/buy</a> · <a href="/calculator">/calculator</a></p>
    ${renderMainTableHtml(dataset, 'ssr-table')}
  </section>`;
}

/** Render the SSR fallback table injected into /buy (#models). */
export function renderBuyModelsFallbackTable(dataset: PricingDataset = buildPricingDataset()): string {
  return `<p class="hint">Static snapshot checked ${escHtml(dataset.checkedAtUtc)} at 1 BTC = $${dataset.referenceSnapshot.btcUsd.toLocaleString('en-US')} USD (<a href="/pricing">full pricing &amp; worked examples</a> · <a href="/pricing.json">JSON</a> · <a href="/pricing.csv">CSV</a>).</p>
  ${renderMainTableHtml(dataset)}`;
}

/** Render flagship comparison rows & methodology note for /buy (#compare). */
export function renderBuyCompareFallback(dataset: PricingDataset = buildPricingDataset()): {
  tbodyHtml: string;
  noteHtml: string;
} {
  const catalog = loadCanonicalCatalog();
  const sampleModels = catalog.models
    .filter((m) => ['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5', 'gpt-6.1-sol'].includes(m.model))
    .map((m) => ({
      model: m.model,
      vendor: m.vendor,
      input: (m.inputUnitsPer1M ?? 0) * catalog.eurPerUnit,
      output: (m.outputUnitsPer1M ?? 0) * catalog.eurPerUnit,
      fastTier: m.fastTier,
      endpoints: [...m.endpoints],
    }));
  const cmp = compare(sampleModels, catalog.defaultUsdPerEur);
  const usdFmt = (x: number) => '$' + Number(x.toFixed(2));
  const tbodyHtml = cmp.rows
    .map((r) => {
      const s4tRow = dataset.rows.find((x) => x.model === r.model);
      const satsNote = isFiniteNumber(s4tRow?.example1mIn200kOutSats) && s4tRow!.example1mIn200kOutSats > 0
        ? ` (${normalizeZero(s4tRow!.example1mIn200kOutSats).toLocaleString('en-US')} sat / 1M+200k)`
        : '';
      const offLabel = r.off > 0 ? `−${r.off}%` : r.off < 0 ? `+${Math.abs(r.off)}%` : '0%';
      return `<tr>
        <td class="name" title="${escHtml(r.model)}"><code>${escHtml(r.model)}</code></td>
        <td>${escHtml(`${usdFmt(r.list[0])} / ${usdFmt(r.list[1])}`)}</td>
        <td>${escHtml(`${usdFmt(r.ppq[0])} / ${usdFmt(r.ppq[1])}`)}</td>
        <td class="ours"><b>${escHtml(`${usdFmt(r.ours[0])} / ${usdFmt(r.ours[1])}`)}</b><span class="off">${offLabel}${escHtml(satsNote)}</span></td>
      </tr>`;
    })
    .join('\n');

  const btcFormatted = dataset.referenceSnapshot.btcUsd.toLocaleString('en-US');
  const { primary } = resolveWorkedExamples(dataset);
  const noteHtml = `USD per 1M input / output tokens. Maker list &amp; ppq.ai baseline checked ${escHtml(cmp.checked)}; Sats4Tokens catalog checked <code>${escHtml(dataset.checkedAtUtc)}</code> at 1 BTC = $${escHtml(btcFormatted)} USD (<code>USD/1M = round6(units × ${dataset.referenceSnapshot.eurPerUnit} × ${dataset.referenceSnapshot.usdPerEur})</code>; <code>sats/1M = ceil((USD/1M ÷ ${dataset.referenceSnapshot.btcUsd}) × 1e8)</code>). Worked 1M input + 200k output example: <code>${escHtml(primary.model)}</code> = $${primary.s4tUsd.toFixed(4)} (${primary.s4tSats.toLocaleString('en-US')} sat). Operator catalog rates, not an invoice. <a href="/pricing">All ${dataset.modelCount} models &amp; cached-read table</a> · <a href="/pricing.json">JSON</a> · <a href="/pricing.csv">CSV</a>.`;

  return { tbodyHtml, noteHtml };
}

/** Render the SSR rows for /calculator (#matrix-body) under default calculator workload (20k in, 1.5k out, 80% cache, $96k BTC). */
export function renderCalculatorRowsFallback(dataset: PricingDataset = buildPricingDataset()): string {
  const btc = isFiniteNumber(dataset.referenceSnapshot.btcUsd) && dataset.referenceSnapshot.btcUsd > 0
    ? dataset.referenceSnapshot.btcUsd
    : 0;
  const reqsPerMonth = 40 * 22;
  return dataset.rows
    .map((r) => {
      if (r.pricingUnit === 'per_call') {
        const reqUsd = isFiniteNumber(r.s4tPerCallUsd) ? normalizeZero(r.s4tPerCallUsd) : 0;
        const reqSats = isFiniteNumber(r.s4tPerCallSats) ? normalizeZero(r.s4tPerCallSats) : 0;
        const moUsd = reqUsd * reqsPerMonth;
        return `<tr>
          <td class="name"><code>${escHtml(r.model)}</code></td>
          <td>${escHtml(r.provider)}</td>
          <td colspan="3">$${reqUsd.toFixed(4)} / image (${reqSats.toLocaleString('en-US')} sat)</td>
          <td>$${reqUsd.toFixed(4)}</td>
          <td>${reqSats.toLocaleString('en-US')}</td>
          <td>$${moUsd.toFixed(2)}</td>
        </tr>`;
      }
      const inUsd = isFiniteNumber(r.s4tInputUsdPer1M) ? normalizeZero(r.s4tInputUsdPer1M) : 0;
      const outUsd = isFiniteNumber(r.s4tOutputUsdPer1M) ? normalizeZero(r.s4tOutputUsdPer1M) : 0;
      const hasCr = isFiniteNumber(r.s4tCacheReadUsdPer1M);
      const crUsdForCalc = hasCr ? normalizeZero(r.s4tCacheReadUsdPer1M!) : inUsd;
      const crCell = hasCr ? `$${normalizeZero(r.s4tCacheReadUsdPer1M!).toFixed(4)}` : 'N/A';
      const reqUsd = (4_000 * inUsd + 16_000 * crUsdForCalc + 1_500 * outUsd) / 1_000_000;
      const exactSats = btc > 0 ? (reqUsd / btc) * 1e8 : 0;
      const reqSatsLabel = exactSats < 1 ? normalizeZero(exactSats).toFixed(2) : Math.ceil(exactSats).toLocaleString('en-US');
      const moUsd = reqUsd * reqsPerMonth;
      return `<tr>
        <td class="name"><code>${escHtml(r.model)}</code></td>
        <td>${escHtml(r.provider)}</td>
        <td>$${inUsd.toFixed(4)}</td>
        <td>$${outUsd.toFixed(4)}</td>
        <td class="cached">${crCell}</td>
        <td>$${reqUsd.toFixed(4)}</td>
        <td>${escHtml(reqSatsLabel)}</td>
        <td>$${moUsd.toFixed(2)}</td>
      </tr>`;
    })
    .join('\n');
}
