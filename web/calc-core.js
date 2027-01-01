// Pure, zero-dependency cost calculation & URL query state engine for the 51-model calculator.
// Shared between the browser (/calculator, /playground) and Node unit/fuzz test suites.

export const DEFAULT_EUR_PER_UNIT = 1 / 7.5;
export const DEFAULT_USD_PER_EUR = 1.07;
export const DEFAULT_BTC_USD = 96_000;
export const TIERS = ['1', '10', '100', '500'];
export const TIER_BONUSES = Object.freeze({ '1': 0, '10': 5, '100': 10, '500': 10 });
const TIER_TABLE = Object.freeze(TIERS.map((t) => {
  const priceUsd = Number(t);
  const bonusPct = TIER_BONUSES[t] ?? 0;
  return Object.freeze({ tier: t, priceUsd, bonusPct, creditUsd: priceUsd * (1 + bonusPct / 100) });
}));
const POW10_BIG = Array.from({ length: 326 }, (_, i) => 10n ** BigInt(i));
const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);

export const DEFAULT_CALC_PARAMS = Object.freeze({
  model: 'claude-sonnet-5-5',
  promptTokens: 20_000,
  outputTokens: 1_500,
  cacheEnabled: true,
  cacheHitRate: 0.8,
  btcUsd: DEFAULT_BTC_USD,
  usdPerEur: DEFAULT_USD_PER_EUR,
  requestsPerDay: 40,
  daysPerMonth: 22,
  currency: 'usd',
});

const STRICT_NUM_RE = /^-?\d+(?:\.\d+)?$/;
const STRICT_ASCII_INT_RE = /^(0|[1-9]\d{0,15})$/;
const SAFE_MODEL_ID_RE = /^[a-zA-Z0-9._:-]{1,80}$/;
const UNSAFE_QUERY_RE = /[\x00-\x1f\x7f<>]|javascript:|\bon[a-z]+\s*=/i;
const UTF8_ENCODER = new TextEncoder();
const ALLOWED_QUERY_KEYS = new Set(['model', 'in', 'out', 'cache', 'cacheOn', 'btc', 'req', 'days', 'cur']);
const PROTO_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
]);

function isProtoKey(key) {
  return PROTO_KEYS.has(key) || /(?:^|[.[\]])(?:__proto__|prototype|constructor|__defineGetter__|__defineSetter__|__lookupGetter__|__lookupSetter__)(?:$|[.[\]])/.test(key);
}

function utf8ByteLength(str) {
  return UTF8_ENCODER.encode(str).length;
}

function hasUnpairedSurrogate(str) {
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 >= str.length) return true;
      const next = str.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function pow10Big(exp) {
  return exp < POW10_BIG.length ? POW10_BIG[exp] : 10n ** BigInt(exp);
}

function decimalToRational(n) {
  if (n === 0) return [0n, 1n];
  const s = String(n);
  const eIdx = s.indexOf('e') >= 0 ? s.indexOf('e') : s.indexOf('E');
  const mEnd = eIdx >= 0 ? eIdx : s.length;
  const exp = eIdx >= 0 ? Number.parseInt(s.slice(eIdx + 1), 10) : 0;
  const dotIdx = s.indexOf('.');
  let digits;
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

function satsCeilExact(amt, spot, exactSats) {
  if (exactSats >= 1e-9 && exactSats < 1e12) {
    const margin = exactSats * 1e-11;
    const cLo = Math.ceil(exactSats - margin);
    const cHi = Math.ceil(exactSats + margin);
    if (cLo === cHi && cLo >= 1) return cLo;
  } else if (exactSats > 0 && exactSats < 1e-9) {
    return 1;
  }
  const [uNum, uDen] = decimalToRational(amt);
  const [bNum, bDen] = decimalToRational(spot);
  const ceilBig = ceilDivBigInt(uNum * bDen * 100_000_000n, uDen * bNum);
  if (ceilBig > MAX_SAFE_BIG) throw new RangeError('sats conversion overflow');
  return Math.max(1, Number(ceilBig));
}

function stableCentsExact(amt) {
  if (amt === 0) return 0;
  const scaled = amt * 100;
  if (scaled >= 1e-9 && scaled < 1e12) {
    const margin = scaled * 1e-11;
    const cLo = Math.ceil(scaled - margin);
    const cHi = Math.ceil(scaled + margin);
    if (cLo === cHi && cLo >= 1) return cLo / 100;
  } else if (scaled > 0 && scaled < 1e-9) {
    return 0.01;
  }
  const [uNum, uDen] = decimalToRational(amt);
  const cents = ceilDivBigInt(uNum * 100n, uDen);
  if (cents > MAX_SAFE_BIG) throw new RangeError('stablecoin quote overflow');
  return Number(cents) / 100;
}

function satsFromValidated(amt, spot) {
  if (amt === 0) return { exactSats: 0, invoiceSats: 0 };
  const exactSats = (amt / spot) * 1e8;
  if (!Number.isFinite(exactSats) || exactSats > Number.MAX_SAFE_INTEGER) {
    throw new RangeError('sats conversion overflow');
  }
  return { exactSats, invoiceSats: satsCeilExact(amt, spot, exactSats) };
}

function recommendTierValidated(budget, perCall) {
  let chosenIdx = TIER_TABLE.length - 1;
  for (let i = 0; i < TIER_TABLE.length; i++) {
    if (TIER_TABLE[i].creditUsd >= budget) {
      chosenIdx = i;
      break;
    }
  }
  const row = TIER_TABLE[chosenIdx];
  const requestsCovered = perCall > 0 ? Math.floor(row.creditUsd / perCall) : Infinity;
  return {
    chosenIdx,
    tier: row.tier,
    priceUsd: row.priceUsd,
    bonusPct: row.bonusPct,
    creditUsd: row.creditUsd,
    requestsCovered,
    topupsNeededPerMonth: row.creditUsd > 0 && budget > row.creditUsd ? Math.ceil(budget / row.creditUsd) : 1,
  };
}

function parseStrictBool(value, label) {
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === '1' || value === 1) return true;
  if (value === 'false' || value === '0' || value === 0) return false;
  throw new TypeError(`${label} must be a boolean`);
}

/** Validate and coerce a finite non-negative number (rejects NaN, Inf, booleans, negative, overflow). */
export function assertNonNegFinite(value, label, max = 1e12) {
  if (typeof value === 'boolean' || value === null || value === undefined || value === '') {
    throw new RangeError(`${label} must be a valid non-negative number`);
  }
  const n = typeof value === 'string' ? (STRICT_NUM_RE.test(value.trim()) ? Number(value.trim()) : Number.NaN) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > max) {
    throw new RangeError(`${label} must be finite and within [0, ${max}]`);
  }
  return n;
}

/** Validate and coerce a strictly positive finite number. */
export function assertPosFinite(value, label, max = 1e12) {
  const n = assertNonNegFinite(value, label, max);
  if (!(n > 0)) throw new RangeError(`${label} must be greater than 0`);
  return n;
}

/** Derive USD and EUR rates per 1M tokens (or per call for image models) from a canonical or live model entry. */
function modelRatesValidated(model, fx, unitEur) {
  if (!model || typeof model !== 'object' || typeof model.model !== 'string' || !model.model.trim()) {
    throw new TypeError('Invalid model descriptor');
  }

  if (typeof model.perCallUnits === 'number' || typeof model.perCall === 'number') {
    const eur = typeof model.perCall === 'number'
      ? assertNonNegFinite(model.perCall, 'perCall', 1e6)
      : assertNonNegFinite(model.perCallUnits, 'perCallUnits', 1e6) * unitEur;
    return {
      isPerCall: true,
      inputEurPer1M: null,
      outputEurPer1M: null,
      cacheReadEurPer1M: null,
      perCallEur: eur,
      inputUsdPer1M: null,
      outputUsdPer1M: null,
      cacheReadUsdPer1M: null,
      perCallUsd: eur * fx,
      discountPct: null,
    };
  }

  const inEur = typeof model.input === 'number'
    ? assertNonNegFinite(model.input, 'input', 1e6)
    : assertNonNegFinite(model.inputUnitsPer1M, 'inputUnitsPer1M', 1e6) * unitEur;
  const outEur = typeof model.output === 'number'
    ? assertNonNegFinite(model.output, 'output', 1e6)
    : assertNonNegFinite(model.outputUnitsPer1M, 'outputUnitsPer1M', 1e6) * unitEur;
  const cacheEur = typeof model.cacheRead === 'number'
    ? assertNonNegFinite(model.cacheRead, 'cacheRead', 1e6)
    : (typeof model.cacheReadUnitsPer1M === 'number'
      ? assertNonNegFinite(model.cacheReadUnitsPer1M, 'cacheReadUnitsPer1M', 1e6) * unitEur
      : inEur);

  const inUsd = inEur * fx;
  const outUsd = outEur * fx;
  const cacheUsd = cacheEur * fx;
  let discountPct = null;
  const listUsd = model.listUsd;
  if (Array.isArray(listUsd) && listUsd.length === 2) {
    const listIn = Number(listUsd[0]);
    const listOut = Number(listUsd[1]);
    if (Number.isFinite(listIn) && listIn >= 0 && Number.isFinite(listOut) && listOut > 0) {
      discountPct = Math.max(0, Math.floor((1 - outUsd / listOut) * 100));
    }
  }

  return {
    isPerCall: false,
    inputEurPer1M: inEur,
    outputEurPer1M: outEur,
    cacheReadEurPer1M: cacheEur,
    perCallEur: null,
    inputUsdPer1M: inUsd,
    outputUsdPer1M: outUsd,
    cacheReadUsdPer1M: cacheUsd,
    perCallUsd: null,
    discountPct,
  };
}

export function modelRatesUsd(model, usdPerEur = DEFAULT_USD_PER_EUR, eurPerUnit = DEFAULT_EUR_PER_UNIT) {
  const fx = assertPosFinite(usdPerEur, 'usdPerEur', 1e6);
  const unitEur = assertPosFinite(eurPerUnit, 'eurPerUnit', 1e6);
  return modelRatesValidated(model, fx, unitEur);
}

/** Convert USD amount to exact fractional sats and exact rational ceiling sats (1-sat min for positive USD). */
export function satsFromUsd(usd, btcUsd) {
  const amt = assertNonNegFinite(usd, 'usd', 1e12);
  const spot = assertPosFinite(btcUsd, 'btcUsd', 1e9);
  return satsFromValidated(amt, spot);
}

/** Exact rational ceiling to cent matching stablecoin exact-amount quoting (src/stable.ts). */
export function stableCentsQuote(usd) {
  const amt = assertNonNegFinite(usd, 'usd', 1e12);
  return stableCentsExact(amt);
}

/** Pick the smallest Sats4Tokens tier ($1/$10/$100/$500) whose credited value covers monthlyUsd. */
export function recommendTier(monthlyUsd, perRequestUsd) {
  const budget = assertNonNegFinite(monthlyUsd, 'monthlyUsd', 1e12);
  const perCall = assertNonNegFinite(perRequestUsd, 'perRequestUsd', 1e12);
  const r = recommendTierValidated(budget, perCall);
  return {
    tier: r.tier,
    priceUsd: r.priceUsd,
    bonusPct: r.bonusPct,
    creditUsd: r.creditUsd,
    requestsCovered: r.requestsCovered,
    topupsNeededPerMonth: r.topupsNeededPerMonth,
  };
}

/** Normalize and strictly validate calculator inputs. */
export function validateCalcParams(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('Calculator params must be an object');
  }
  const merged = { ...DEFAULT_CALC_PARAMS, ...raw };
  const rawModel = merged.model === undefined || merged.model === '' ? DEFAULT_CALC_PARAMS.model : merged.model;
  if (typeof rawModel !== 'string') throw new TypeError('model must be a string');
  const model = rawModel.trim();
  if (!model || isProtoKey(model) || UNSAFE_QUERY_RE.test(model) || !SAFE_MODEL_ID_RE.test(model)) {
    throw new TypeError(`Invalid model identifier: ${model.slice(0, 32)}`);
  }
  const promptTokens = Math.round(assertNonNegFinite(merged.promptTokens, 'promptTokens', 10_000_000)) || 0;
  const outputTokens = Math.round(assertNonNegFinite(merged.outputTokens, 'outputTokens', 1_000_000)) || 0;
  const cacheEnabled = parseStrictBool(merged.cacheEnabled, 'cacheEnabled');
  const cacheHitRate = assertNonNegFinite(merged.cacheHitRate, 'cacheHitRate', 1) || 0;
  const effectiveCacheRate = cacheEnabled ? cacheHitRate : 0;
  const btcUsd = assertPosFinite(merged.btcUsd, 'btcUsd', 100_000_000);
  const usdPerEur = assertPosFinite(merged.usdPerEur, 'usdPerEur', 1000);
  const requestsPerDay = assertNonNegFinite(merged.requestsPerDay, 'requestsPerDay', 1_000_000) || 0;
  const daysPerMonth = assertPosFinite(merged.daysPerMonth, 'daysPerMonth', 31);
  const currency = merged.currency === 'eur' ? 'eur' : 'usd';
  return {
    model,
    promptTokens,
    outputTokens,
    cacheEnabled,
    cacheHitRate,
    effectiveCacheRate,
    btcUsd,
    usdPerEur,
    requestsPerDay,
    daysPerMonth,
    currency,
  };
}

function computeModelCostValidated(model, p, unitEur, cachedTokens, uncachedTokens, monthlyRequests, tierInvoiceSats) {
  const rates = modelRatesValidated(model, p.usdPerEur, unitEur);

  let inputCostUsd = 0;
  let cacheReadCostUsd = 0;
  let outputCostUsd = 0;
  let perRequestUsd = 0;
  let uncachedRequestUsd = 0;
  let modelCachedTokens = 0;
  let modelUncachedTokens = p.promptTokens;

  if (rates.isPerCall) {
    perRequestUsd = rates.perCallUsd;
    uncachedRequestUsd = rates.perCallUsd;
  } else {
    modelCachedTokens = cachedTokens;
    modelUncachedTokens = uncachedTokens;
    inputCostUsd = (uncachedTokens * rates.inputUsdPer1M) / 1_000_000;
    cacheReadCostUsd = (cachedTokens * rates.cacheReadUsdPer1M) / 1_000_000;
    outputCostUsd = (p.outputTokens * rates.outputUsdPer1M) / 1_000_000;
    perRequestUsd = inputCostUsd + cacheReadCostUsd + outputCostUsd;
    uncachedRequestUsd = (p.promptTokens * rates.inputUsdPer1M + p.outputTokens * rates.outputUsdPer1M) / 1_000_000;
  }

  const perRequestEur = perRequestUsd / p.usdPerEur;
  const cacheSavingsUsd = Math.max(0, uncachedRequestUsd - perRequestUsd);
  const cacheSavingsPct = uncachedRequestUsd > 0 ? (cacheSavingsUsd / uncachedRequestUsd) * 100 : 0;

  const monthlyUsd = perRequestUsd * monthlyRequests;
  const monthlyEur = monthlyUsd / p.usdPerEur;
  const monthlyUncachedUsd = uncachedRequestUsd * monthlyRequests;
  const monthlyCacheSavedUsd = Math.max(0, monthlyUncachedUsd - monthlyUsd);

  const perReqSats = satsFromValidated(perRequestUsd, p.btcUsd);
  const monthlySats = satsFromValidated(monthlyUsd, p.btcUsd);
  const monthlyCheckoutUsd = stableCentsExact(monthlyUsd);

  let listMonthlyUsd = null;
  let listSavingsPct = null;
  const listUsd = model.listUsd;
  if (!rates.isPerCall && Array.isArray(listUsd) && listUsd.length === 2) {
    const listIn = Number(listUsd[0]);
    const listOut = Number(listUsd[1]);
    if (Number.isFinite(listIn) && listIn >= 0 && Number.isFinite(listOut) && listOut > 0) {
      const listCacheIn = listIn * 0.1;
      const listPerRequestUsd = (modelUncachedTokens * listIn + modelCachedTokens * listCacheIn + p.outputTokens * listOut) / 1_000_000;
      listMonthlyUsd = listPerRequestUsd * monthlyRequests;
      if (listPerRequestUsd > 0) {
        listSavingsPct = Math.max(0, Math.floor((1 - perRequestUsd / listPerRequestUsd) * 100));
      }
    }
  }

  const tierRec = recommendTierValidated(monthlyUsd, perRequestUsd);
  const tierSatsVal = tierInvoiceSats
    ? tierInvoiceSats[tierRec.chosenIdx]
    : satsFromValidated(tierRec.priceUsd, p.btcUsd).invoiceSats;
  const longContextTriggered = Boolean(
    model.longContextThreshold && p.promptTokens > model.longContextThreshold,
  );

  return {
    model: model.model,
    label: model.label || model.model,
    vendor: model.vendor || 'Other',
    isPerCall: rates.isPerCall,
    longContextTriggered,
    longContextThreshold: model.longContextThreshold ?? null,
    codexOnly: Boolean(model.codexOnly),
    claudeCodeOnly: Boolean(model.claudeCodeOnly),
    rates,
    tokens: {
      promptTokens: p.promptTokens,
      uncachedTokens: modelUncachedTokens,
      cachedTokens: modelCachedTokens,
      outputTokens: p.outputTokens,
      effectiveCacheRate: p.effectiveCacheRate,
    },
    perRequest: {
      usd: perRequestUsd,
      eur: perRequestEur,
      inputCostUsd,
      cacheReadCostUsd,
      outputCostUsd,
      uncachedUsd: uncachedRequestUsd,
      cacheSavingsUsd,
      cacheSavingsPct,
      exactSats: perReqSats.exactSats,
      invoiceSats: perReqSats.invoiceSats,
      callsPerDollar: perRequestUsd > 0 ? Math.floor(1 / perRequestUsd) : Infinity,
    },
    monthly: {
      requests: monthlyRequests,
      usd: monthlyUsd,
      eur: monthlyEur,
      uncachedUsd: monthlyUncachedUsd,
      cacheSavedUsd: monthlyCacheSavedUsd,
      exactSats: monthlySats.exactSats,
      invoiceSats: monthlySats.invoiceSats,
      listUsd: listMonthlyUsd,
      listSavingsPct,
    },
    rails: {
      usdc: {
        id: 'usdc',
        label: 'USDC (Base / Solana)',
        perRequestUsd,
        monthlyUsd,
        monthlyCheckoutUsd,
        tierUsd: tierRec.priceUsd,
        feeNote: '0% gateway fee · watch-only on-chain',
      },
      usdt: {
        id: 'usdt',
        label: 'USDT (Tron TRC-20 / Solana)',
        perRequestUsd,
        monthlyUsd,
        monthlyCheckoutUsd,
        tierUsd: tierRec.priceUsd,
        feeNote: '0% gateway fee · exact-cent transfer match',
      },
      lightning: {
        id: 'lightning',
        label: 'Lightning (BOLT11 sats)',
        perRequestSats: perReqSats.exactSats,
        perRequestInvoiceSats: perReqSats.invoiceSats,
        monthlySats: monthlySats.invoiceSats,
        tierSats: tierSatsVal,
        btcUsd: p.btcUsd,
        feeNote: 'Instant NUT-04 quote · 0% gateway fee',
      },
      cashu: {
        id: 'cashu',
        label: 'Cashu eCash (NUT-03/13)',
        perRequestSats: perReqSats.exactSats,
        perRequestInvoiceSats: perReqSats.invoiceSats,
        monthlySats: monthlySats.invoiceSats,
        tierSats: tierSatsVal,
        btcUsd: p.btcUsd,
        feeNote: 'Blind-signed ecash · exact-amount checkout',
      },
    },
    recommendedTier: {
      tier: tierRec.tier,
      priceUsd: tierRec.priceUsd,
      bonusPct: tierRec.bonusPct,
      creditUsd: tierRec.creditUsd,
      requestsCovered: tierRec.requestsCovered,
      topupsNeededPerMonth: tierRec.topupsNeededPerMonth,
      sats: tierSatsVal,
    },
  };
}

/** Compute per-request cost, 4-rail payment comparison, cache savings, and monthly budget. */
export function computeModelCost(model, rawParams = {}, eurPerUnit = DEFAULT_EUR_PER_UNIT) {
  const p = validateCalcParams(rawParams);
  const unitEur = assertPosFinite(eurPerUnit, 'eurPerUnit', 1e6);
  const cachedTokens = Math.round(p.promptTokens * p.effectiveCacheRate);
  const uncachedTokens = p.promptTokens - cachedTokens;
  const monthlyRequests = p.requestsPerDay * p.daysPerMonth;
  return computeModelCostValidated(model, p, unitEur, cachedTokens, uncachedTokens, monthlyRequests, null);
}

/** Evaluate all catalog models under one parameter set for side-by-side comparison. */
export function compareAllModels(models, rawParams = {}, eurPerUnit = DEFAULT_EUR_PER_UNIT) {
  if (!Array.isArray(models)) throw new TypeError('models must be an array');
  const p = validateCalcParams(rawParams);
  const unitEur = assertPosFinite(eurPerUnit, 'eurPerUnit', 1e6);
  const cachedTokens = Math.round(p.promptTokens * p.effectiveCacheRate);
  const uncachedTokens = p.promptTokens - cachedTokens;
  const monthlyRequests = p.requestsPerDay * p.daysPerMonth;
  const tierInvoiceSats = [
    satsFromValidated(TIER_TABLE[0].priceUsd, p.btcUsd).invoiceSats,
    satsFromValidated(TIER_TABLE[1].priceUsd, p.btcUsd).invoiceSats,
    satsFromValidated(TIER_TABLE[2].priceUsd, p.btcUsd).invoiceSats,
    satsFromValidated(TIER_TABLE[3].priceUsd, p.btcUsd).invoiceSats,
  ];
  const len = models.length;
  const out = new Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = computeModelCostValidated(models[i], p, unitEur, cachedTokens, uncachedTokens, monthlyRequests, tierInvoiceSats);
  }
  return out;
}

/** Encode calculator state into a canonical shareable URL query string (without leading ?). */
export function encodeCalcQuery(rawParams = {}) {
  const p = validateCalcParams(rawParams);
  const q = new URLSearchParams();
  q.set('model', p.model);
  q.set('in', String(p.promptTokens));
  q.set('out', String(p.outputTokens));
  q.set('cache', String(Math.round(p.cacheHitRate * 100)));
  q.set('cacheOn', p.cacheEnabled ? '1' : '0');
  q.set('btc', String(Math.round(p.btcUsd)));
  q.set('req', String(p.requestsPerDay));
  q.set('days', String(p.daysPerMonth));
  q.set('cur', p.currency);
  return q.toString();
}

/** Parse shareable URL query string safely. If strict=true, throws on any invalid/malicious param. */
export function decodeCalcQuery(search, models = [], strict = false) {
  const rawStr = String(search ?? '').replace(/^\?/, '');
  const issues = [];
  const validModels = new Set((models || []).map((m) => m.model));
  const out = Object.assign(Object.create(null), DEFAULT_CALC_PARAMS);

  if (utf8ByteLength(rawStr) > 4096) {
    if (strict) throw new RangeError('Query string exceeds 4096 bytes');
    issues.push('query truncated');
  }
  if (hasUnpairedSurrogate(rawStr) || UNSAFE_QUERY_RE.test(rawStr)) {
    if (strict) throw new TypeError('Forbidden characters in query string');
    issues.push('stripped unsafe chars');
  }

  let bounded = rawStr.slice(0, 4096);
  while (utf8ByteLength(bounded) > 4096) {
    bounded = bounded.slice(0, -1);
  }
  const rawParts = bounded ? bounded.split('&') : [];
  if (rawParts.length > 32) {
    if (strict) throw new RangeError('Too many query parameters');
    issues.push('excess params ignored');
  }

  const parsedParams = new Map();
  const seenKeys = new Set();
  for (const part of rawParts.slice(0, 32)) {
    if (part === '') {
      if (strict) throw new TypeError('Empty query parameter');
      continue;
    }
    const eqIdx = part.indexOf('=');
    const rawKey = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
    const rawVal = eqIdx >= 0 ? part.slice(eqIdx + 1) : '';
    let decKey;
    let decVal;
    try {
      decKey = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      decVal = decodeURIComponent(rawVal.replace(/\+/g, ' '));
    } catch {
      if (strict) throw new URIError('Malformed percent-encoding in query parameter');
      issues.push('malformed percent encoding');
      continue;
    }
    if (!decKey) {
      if (strict) throw new TypeError('Empty query parameter key');
      issues.push('ignored empty key');
      continue;
    }
    if (isProtoKey(decKey) || isProtoKey(rawKey)) {
      if (strict) throw new TypeError(`Forbidden query parameter: ${decKey}`);
      issues.push(`ignored forbidden key ${decKey}`);
      continue;
    }
    if (
      UNSAFE_QUERY_RE.test(rawKey)
      || UNSAFE_QUERY_RE.test(rawVal)
      || UNSAFE_QUERY_RE.test(decKey)
      || UNSAFE_QUERY_RE.test(decVal)
      || hasUnpairedSurrogate(decKey)
      || hasUnpairedSurrogate(decVal)
    ) {
      if (strict) throw new TypeError('Forbidden characters in query string');
      issues.push('stripped unsafe chars');
      continue;
    }
    if (utf8ByteLength(rawVal) > 128 || utf8ByteLength(decVal) > 128) {
      if (strict) throw new RangeError(`Query parameter ${decKey} exceeds 128 bytes`);
      issues.push(`oversized ${decKey}`);
      continue;
    }
    if (!ALLOWED_QUERY_KEYS.has(decKey)) {
      if (strict) throw new RangeError(`Unknown query parameter: ${decKey}`);
      continue;
    }
    if (seenKeys.has(decKey)) {
      if (strict) throw new TypeError(`Duplicate query parameter: ${decKey}`);
      issues.push(`duplicate ${decKey}`);
      continue;
    }
    seenKeys.add(decKey);
    parsedParams.set(decKey, decVal);
  }

  const takeInt = (key, field, min, max, fallback) => {
    if (!parsedParams.has(key)) return;
    const raw = parsedParams.get(key) ?? '';
    if (!STRICT_NUM_RE.test(raw.trim())) {
      if (strict) throw new RangeError(`Invalid ${key}: ${raw}`);
      issues.push(`invalid ${key}`);
      out[field] = fallback;
      return;
    }
    const n = Number(raw.trim());
    if (!Number.isFinite(n) || n < min || n > max) {
      if (strict) throw new RangeError(`${key} out of range [${min}, ${max}]`);
      issues.push(`${key} clamped`);
      const clamped = Math.min(max, Math.max(min, Number.isFinite(n) ? n : fallback));
      out[field] = clamped === 0 ? 0 : clamped;
      return;
    }
    const rounded = Math.round(n);
    out[field] = rounded === 0 ? 0 : rounded;
  };

  if (parsedParams.has('model')) {
    const m = String(parsedParams.get('model') ?? '').trim();
    if (isProtoKey(m) || !SAFE_MODEL_ID_RE.test(m) || (validModels.size > 0 && !validModels.has(m))) {
      if (strict) throw new RangeError(`Unknown model: ${m}`);
      issues.push(`unknown model ${m}`);
    } else if (m) {
      out.model = m;
    }
  }

  takeInt('in', 'promptTokens', 0, 10_000_000, DEFAULT_CALC_PARAMS.promptTokens);
  takeInt('out', 'outputTokens', 0, 1_000_000, DEFAULT_CALC_PARAMS.outputTokens);
  if (parsedParams.has('cache')) {
    const raw = parsedParams.get('cache') ?? '';
    if (!STRICT_NUM_RE.test(raw.trim())) {
      if (strict) throw new RangeError(`Invalid cache: ${raw}`);
      issues.push('invalid cache');
    } else {
      const pct = Number(raw.trim());
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
        if (strict) throw new RangeError('cache out of range [0, 100]');
        issues.push('cache clamped');
        const clamped = Math.min(1, Math.max(0, Number.isFinite(pct) ? pct / 100 : DEFAULT_CALC_PARAMS.cacheHitRate));
        out.cacheHitRate = clamped === 0 ? 0 : clamped;
      } else {
        out.cacheHitRate = pct === 0 ? 0 : pct / 100;
      }
    }
  }
  if (parsedParams.has('cacheOn')) {
    const v = parsedParams.get('cacheOn');
    if (v !== '0' && v !== '1' && v !== 'true' && v !== 'false') {
      if (strict) throw new RangeError(`Invalid cacheOn: ${v}`);
      issues.push('invalid cacheOn');
    } else {
      out.cacheEnabled = v === '1' || v === 'true';
    }
  }
  takeInt('btc', 'btcUsd', 100, 100_000_000, DEFAULT_CALC_PARAMS.btcUsd);
  takeInt('req', 'requestsPerDay', 0, 1_000_000, DEFAULT_CALC_PARAMS.requestsPerDay);
  takeInt('days', 'daysPerMonth', 1, 31, DEFAULT_CALC_PARAMS.daysPerMonth);
  if (parsedParams.has('cur')) {
    const cur = String(parsedParams.get('cur') ?? '').toLowerCase();
    if (cur !== 'usd' && cur !== 'eur') {
      if (strict) throw new RangeError(`Invalid currency: ${cur}`);
      issues.push('invalid cur');
    } else {
      out.currency = cur;
    }
  }

  return {
    state: validateCalcParams(out),
    valid: issues.length === 0,
    issues,
  };
}

/** Format USD cleanly ($1.23, $0.0042, $0.000018). */
export function fmtUsd(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v === 0) return '$0.00';
  if (v >= 1) return '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (v >= 0.01) return '$' + v.toFixed(4);
  return '$' + v.toFixed(6);
}

/** Format sats cleanly (0.42 sat for sub-sat calls, integer with thousands separator otherwise). */
export function fmtSats(exactSats, invoiceSats) {
  const e = Number(exactSats);
  if (!Number.isFinite(e) || e <= 0) return '0 sat';
  if (e < 1) return `${e.toFixed(2)} sat (1 sat min)`;
  return `${Math.round(invoiceSats ?? Math.ceil(e)).toLocaleString('en-US')} sat`;
}

function gcdBigInt(a, b) {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

function ceilDivBigInt(num, den) {
  if (den <= 0n) throw new RangeError('Denominator must be positive');
  if (num === 0n) return 0n;
  return (num + den - 1n) / den;
}

function toBigIntRange(val, label, min, max) {
  if (typeof val === 'bigint') {
    if (val < min || val > max) throw new RangeError(`${label} out of range`);
    return val;
  }
  if (typeof val === 'number') {
    if (!Number.isSafeInteger(val) || val < 0) throw new RangeError(`${label} must be a safe non-negative integer`);
    const b = BigInt(val);
    if (b < min || b > max) throw new RangeError(`${label} out of range`);
    return b;
  }
  if (typeof val === 'string') {
    if (!STRICT_ASCII_INT_RE.test(val)) throw new RangeError(`${label} must be strict ASCII integer`);
    const b = BigInt(val);
    if (b < min || b > max) throw new RangeError(`${label} out of range`);
    return b;
  }
  throw new TypeError(`${label} must be bigint, safe integer, or ASCII integer string`);
}

function parseRatioTuple(raw, label, fallback) {
  if (raw === undefined) return fallback;
  if (!Array.isArray(raw) || raw.length !== 2) {
    throw new TypeError(`${label} must be a 2-element [numerator, denominator] tuple`);
  }
  return raw;
}

/**
 * Exact IEEE-754-free BigInt rational calculator oracle matching the formal micro-USD specification.
 * Token buckets (promptTokens = uncached input, completionTokens, cacheReadTokens, cacheWriteTokens)
 * are disjoint additive billing counters.
 * Computes reduced N/D micro-USD, ceil(N/D) USDC/USDT atomic units, sat_ceil, msat_exact, and cashu_sats.
 */
export function exactMicroUsdQuote(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new TypeError('Quote spec must be an object');
  }
  const pSpec = spec.promptTokens;
  const promptTok = typeof pSpec === 'number' && Number.isSafeInteger(pSpec) && pSpec >= 0 && pSpec <= 1_000_000_000
    ? BigInt(pSpec)
    : toBigIntRange(pSpec === undefined ? 0 : pSpec, 'promptTokens', 0n, 1_000_000_000n);
  const cSpec = spec.completionTokens;
  const compTok = typeof cSpec === 'number' && Number.isSafeInteger(cSpec) && cSpec >= 0 && cSpec <= 1_000_000_000
    ? BigInt(cSpec)
    : toBigIntRange(cSpec === undefined ? 0 : cSpec, 'completionTokens', 0n, 1_000_000_000n);
  const crSpec = spec.cacheReadTokens;
  const crTok = typeof crSpec === 'number' && Number.isSafeInteger(crSpec) && crSpec >= 0 && crSpec <= 1_000_000_000
    ? BigInt(crSpec)
    : toBigIntRange(crSpec === undefined ? 0 : crSpec, 'cacheReadTokens', 0n, 1_000_000_000n);
  const cwSpec = spec.cacheWriteTokens;
  const cwTok = typeof cwSpec === 'number' && Number.isSafeInteger(cwSpec) && cwSpec >= 0 && cwSpec <= 1_000_000_000
    ? BigInt(cwSpec)
    : toBigIntRange(cwSpec === undefined ? 0 : cwSpec, 'cacheWriteTokens', 0n, 1_000_000_000n);
  if (promptTok + compTok + crTok + cwTok > 2_000_000_000n) {
    throw new RangeError('Total tokens exceed 2_000_000_000');
  }

  const inMicro = toBigIntRange(spec.inputMicroUsdPer1M, 'inputMicroUsdPer1M', 0n, 10_000_000_000n);
  const outMicro = toBigIntRange(spec.outputMicroUsdPer1M, 'outputMicroUsdPer1M', 0n, 10_000_000_000n);
  const btcMicro = toBigIntRange(spec.btcUsdMicro, 'btcUsdMicro', 1_000_000_000n, 10_000_000_000_000n);

  const crRaw = spec.cacheReadMultiplier;
  let crNum = 1n;
  let crDen = 10n;
  if (crRaw !== undefined) {
    const crMult = parseRatioTuple(crRaw, 'cacheReadMultiplier', null);
    crNum = toBigIntRange(crMult[0], 'cacheReadNum', 0n, 1000n);
    crDen = toBigIntRange(crMult[1], 'cacheReadDen', 1n, 1000n);
  }
  const cwRaw = spec.cacheWriteMultiplier;
  let cwNum = 5n;
  let cwDen = 4n;
  if (cwRaw !== undefined) {
    const cwMult = parseRatioTuple(cwRaw, 'cacheWriteMultiplier', null);
    cwNum = toBigIntRange(cwMult[0], 'cacheWriteNum', 0n, 1000n);
    cwDen = toBigIntRange(cwMult[1], 'cacheWriteDen', 1n, 1000n);
  }

  let num;
  let den;
  if (crTok === 0n && cwTok === 0n) {
    num = promptTok * inMicro + compTok * outMicro;
    den = 1_000_000n;
  } else if (cwTok === 0n) {
    num = (promptTok * inMicro + compTok * outMicro) * crDen + crTok * inMicro * crNum;
    den = 1_000_000n * crDen;
  } else if (crTok === 0n) {
    num = (promptTok * inMicro + compTok * outMicro) * cwDen + cwTok * inMicro * cwNum;
    den = 1_000_000n * cwDen;
  } else {
    num = (promptTok * inMicro + compTok * outMicro) * crDen * cwDen
      + crTok * inMicro * crNum * cwDen
      + cwTok * inMicro * cwNum * crDen;
    den = 1_000_000n * crDen * cwDen;
  }
  if (num === 0n) {
    den = 1n;
  } else {
    const g = gcdBigInt(num, den);
    if (g !== 1n) {
      num /= g;
      den /= g;
    }
  }

  const settledAtomicUnits = num === 0n ? 0n : ceilDivBigInt(num, den);
  const satNumRaw = num * 100_000_000n;
  const satDenRaw = den * btcMicro;
  const satCeil = num === 0n ? 0n : ceilDivBigInt(satNumRaw, satDenRaw);

  const msatNumRaw = satNumRaw * 1000n;
  const mg = num === 0n ? 1n : gcdBigInt(msatNumRaw, satDenRaw);

  const satCeilStr = satCeil.toString();
  return {
    costMicroUsdExact: { num: num.toString(), den: den.toString() },
    settledAtomicUnits: settledAtomicUnits.toString(),
    satCeil: satCeilStr,
    msatExact: { num: (num === 0n ? 0n : msatNumRaw / mg).toString(), den: (num === 0n ? 1n : satDenRaw / mg).toString() },
    cashuSats: satCeilStr,
  };
}
