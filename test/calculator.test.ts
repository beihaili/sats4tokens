import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadCanonicalCatalog, getCatalogModel } from '../src/catalog.ts';
import { satsFor } from '../src/ledger.ts';
// @ts-expect-error Browser ESM module without standalone .d.ts
import * as calcCore from '../web/calc-core.js';

const {
  DEFAULT_EUR_PER_UNIT,
  DEFAULT_USD_PER_EUR,
  DEFAULT_BTC_USD,
  assertNonNegFinite,
  assertPosFinite,
  modelRatesUsd,
  satsFromUsd,
  stableCentsQuote,
  recommendTier,
  validateCalcParams,
  computeModelCost,
  compareAllModels,
  encodeCalcQuery,
  decodeCalcQuery,
  exactMicroUsdQuote,
} = calcCore as Record<string, (...args: unknown[]) => unknown>;

function makePrng(seedInit: number): () => number {
  let s = seedInit >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

test('canonical catalog has exactly 51 unique public models with valid pricing fields', () => {
  const catalog = loadCanonicalCatalog();
  assert.equal(catalog.modelCount, 51);
  assert.equal(catalog.models.length, 51);
  assert.equal(catalog.defaultUsdPerEur, 1.07);
  assert.equal(catalog.defaultBtcUsd, 96_000);
  assert.ok(Math.abs(catalog.eurPerUnit - 1 / 7.5) < 1e-12);

  const ids = new Set(catalog.models.map((m) => m.model));
  assert.equal(ids.size, 51, 'all 51 model IDs must be unique');

  for (const m of catalog.models) {
    assert.ok(!m.model.includes('kiro'), `internal suffix leaked in ${m.model}`);
    if (m.category === 'image') {
      assert.equal(typeof m.perCallUnits, 'number');
      assert.ok((m.perCallUnits ?? 0) > 0);
    } else {
      assert.equal(typeof m.inputUnitsPer1M, 'number', `${m.model} missing inputUnitsPer1M`);
      assert.equal(typeof m.outputUnitsPer1M, 'number', `${m.model} missing outputUnitsPer1M`);
      assert.ok((m.inputUnitsPer1M ?? -1) >= 0);
      assert.ok((m.outputUnitsPer1M ?? -1) >= 0);
    }
  }

  assert.ok(getCatalogModel('claude-opus-5-5'));
  assert.ok(getCatalogModel('claude-sonnet-5-5'));
  assert.ok(getCatalogModel('gpt-6.1-sol'));
  assert.ok(getCatalogModel('deepseek-flash'));
  assert.ok(getCatalogModel('deepseek-v4.1-flash-uncensored'));
  assert.equal(getCatalogModel('non-existent-model'), undefined);
});

test('per-request, 4-rail, cache savings, and sats ceiling match canonical backend formulas', () => {
  const catalog = loadCanonicalCatalog();
  const sonnet = getCatalogModel('claude-sonnet-5-5')!;

  const rates = modelRatesUsd(sonnet, 1.07, catalog.eurPerUnit) as {
    inputUsdPer1M: number;
    outputUsdPer1M: number;
    cacheReadUsdPer1M: number;
    discountPct: number;
  };
  const expectedInUsd = (5.09 / 7.5) * 1.07;
  const expectedOutUsd = (25.45 / 7.5) * 1.07;
  const expectedCacheUsd = (0.509 / 7.5) * 1.07;
  assert.ok(Math.abs(rates.inputUsdPer1M - expectedInUsd) < 1e-9);
  assert.ok(Math.abs(rates.outputUsdPer1M - expectedOutUsd) < 1e-9);
  assert.ok(Math.abs(rates.cacheReadUsdPer1M - expectedCacheUsd) < 1e-9);
  assert.ok(rates.discountPct >= 60 && rates.discountPct <= 70);

  const warm = computeModelCost(sonnet, {
    promptTokens: 20_000,
    outputTokens: 1_500,
    cacheEnabled: true,
    cacheHitRate: 0.8,
    btcUsd: 96_000,
    usdPerEur: 1.07,
    requestsPerDay: 40,
    daysPerMonth: 22,
  }, catalog.eurPerUnit) as {
    tokens: { cachedTokens: number; uncachedTokens: number };
    perRequest: { usd: number; exactSats: number; invoiceSats: number; cacheSavingsUsd: number };
    monthly: { requests: number; usd: number; listSavingsPct: number };
    rails: { usdc: { perRequestUsd: number }; usdt: { perRequestUsd: number } };
    recommendedTier: { tier: string; bonusPct: number; creditUsd: number };
  };

  const cold = computeModelCost(sonnet, {
    promptTokens: 20_000,
    outputTokens: 1_500,
    cacheEnabled: false,
    cacheHitRate: 0.8,
    btcUsd: 96_000,
    usdPerEur: 1.07,
    requestsPerDay: 40,
    daysPerMonth: 22,
  }, catalog.eurPerUnit) as typeof warm;

  assert.equal(warm.tokens.cachedTokens, 16_000);
  assert.equal(warm.tokens.uncachedTokens, 4_000);
  assert.ok(warm.perRequest.usd < cold.perRequest.usd);
  assert.ok(Math.abs(warm.perRequest.usd + warm.perRequest.cacheSavingsUsd - cold.perRequest.usd) < 1e-12);
  assert.equal(warm.rails.usdc.perRequestUsd, warm.rails.usdt.perRequestUsd);
  assert.equal(warm.monthly.requests, 880);
  assert.ok(warm.monthly.listSavingsPct >= 60);
  assert.equal(warm.recommendedTier.tier, '10');
  assert.equal(warm.recommendedTier.bonusPct, 5);
  assert.equal(warm.recommendedTier.creditUsd, 10.5);

  // Sats parity with src/ledger.ts satsFor(usd, btcUsd)
  assert.equal((satsFromUsd(1, 96_000) as { invoiceSats: number }).invoiceSats, satsFor('1', 96_000));
  assert.equal((satsFromUsd(10, 96_000) as { invoiceSats: number }).invoiceSats, satsFor('10', 96_000));
  assert.equal((satsFromUsd(100, 96_000) as { invoiceSats: number }).invoiceSats, satsFor('100', 96_000));
  assert.equal(stableCentsQuote(0), 0);
  assert.equal(stableCentsQuote(1.0001), 1.01);
});

test('image per-call pricing and EU-exclusive deepseek-v4.1-flash-uncensored compute cleanly', () => {
  const catalog = loadCanonicalCatalog();
  const img = getCatalogModel('grok-imagine-image')!;
  const resImg = computeModelCost(img, {
    promptTokens: 50_000,
    outputTokens: 8_000,
    cacheEnabled: true,
    cacheHitRate: 0.9,
    btcUsd: 96_000,
    usdPerEur: 1.07,
    requestsPerDay: 10,
    daysPerMonth: 20,
  }, catalog.eurPerUnit) as { isPerCall: boolean; perRequest: { usd: number; cacheSavingsUsd: number } };
  assert.equal(resImg.isPerCall, true);
  assert.equal(resImg.perRequest.cacheSavingsUsd, 0);
  assert.ok(resImg.perRequest.usd > 0.01 && resImg.perRequest.usd < 0.05);

  const unc = getCatalogModel('deepseek-v4.1-flash-uncensored')!;
  const resUnc = computeModelCost(unc, {
    promptTokens: 10_000,
    outputTokens: 1_000,
    cacheEnabled: true,
    cacheHitRate: 0.8,
  }, catalog.eurPerUnit) as { perRequest: { usd: number }; rates: { inputEurPer1M: number; outputEurPer1M: number } };
  assert.ok(Math.abs(resUnc.rates.inputEurPer1M - 3.54 / 7.5) < 1e-9);
  assert.ok(Math.abs(resUnc.rates.outputEurPer1M - 14.1 / 7.5) < 1e-9);
  assert.ok(resUnc.perRequest.usd > 0);

  const tierBig = recommendTier(250, 0.25) as { tier: string; priceUsd: number };
  assert.equal(tierBig.tier, '500');
  assert.equal(tierBig.priceUsd, 500);
});

test('fuzz: reject NaN, Inf, -Inf, booleans, negative numbers, and overflow across 3500+ inputs', () => {
  const badValues: unknown[] = [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -1,
    -0.0001,
    true,
    false,
    null,
    undefined,
    '',
    'NaN',
    'Infinity',
    '-5',
    '1e50',
    '10px',
    {},
    [],
    Number.MAX_SAFE_INTEGER * 2,
  ];
  for (const v of badValues) {
    assert.throws(() => assertNonNegFinite(v, 'x', 1e9), RangeError);
    assert.throws(() => assertPosFinite(v, 'x', 1e9), RangeError);
  }
  assert.throws(() => assertPosFinite(0, 'x'), RangeError);
  assert.throws(() => assertPosFinite('0', 'x'), RangeError);
  assert.throws(() => validateCalcParams({ btcUsd: 0 }), RangeError);
  assert.throws(() => validateCalcParams({ promptTokens: Number.NaN }), RangeError);
  assert.throws(() => validateCalcParams({ daysPerMonth: 0 }), RangeError);
  assert.throws(() => validateCalcParams({ daysPerMonth: 99 }), RangeError);

  const catalog = loadCanonicalCatalog();
  const rng = makePrng(0x20261226);

  for (let i = 0; i < 3_500; i++) {
    const model = catalog.models[Math.floor(rng() * catalog.models.length)];
    const raw = {
      model: model.model,
      promptTokens: Math.floor(rng() * 300_000),
      outputTokens: Math.floor(rng() * 32_000),
      cacheEnabled: rng() > 0.3,
      cacheHitRate: Math.round(rng() * 100) / 100,
      btcUsd: 10_000 + Math.floor(rng() * 250_000),
      usdPerEur: 0.8 + rng() * 0.6,
      requestsPerDay: Math.floor(rng() * 500),
      daysPerMonth: 1 + Math.floor(rng() * 31),
    };
    const res = computeModelCost(model, raw, catalog.eurPerUnit) as {
      perRequest: { usd: number; exactSats: number; invoiceSats: number; cacheSavingsUsd: number };
      monthly: { usd: number; invoiceSats: number };
    };
    assert.ok(Number.isFinite(res.perRequest.usd) && res.perRequest.usd >= 0);
    assert.ok(Number.isFinite(res.perRequest.exactSats) && res.perRequest.exactSats >= 0);
    assert.ok(Number.isSafeInteger(res.perRequest.invoiceSats) && res.perRequest.invoiceSats >= 0);
    assert.ok(Number.isFinite(res.monthly.usd) && res.monthly.usd >= 0);
    assert.ok(Number.isFinite(res.perRequest.cacheSavingsUsd) && res.perRequest.cacheSavingsUsd >= 0);
  }

  const all = compareAllModels(catalog.models, {}, DEFAULT_EUR_PER_UNIT) as unknown[];
  assert.equal(all.length, 51);
});

test('URL state encode/decode roundtrip rejects prototype pollution and clamps non-strict junk', () => {
  const catalog = loadCanonicalCatalog();

  const encoded = encodeCalcQuery({
    model: 'gpt-6.1-sol',
    promptTokens: 64_000,
    outputTokens: 4_096,
    cacheEnabled: true,
    cacheHitRate: 0.85,
    btcUsd: 102_500,
    requestsPerDay: 75,
    daysPerMonth: 25,
    currency: 'eur',
  }) as string;

  const decoded = decodeCalcQuery(encoded, catalog.models, true) as {
    valid: boolean;
    state: Record<string, unknown>;
  };
  assert.equal(decoded.valid, true);
  assert.equal(decoded.state.model, 'gpt-6.1-sol');
  assert.equal(decoded.state.promptTokens, 64_000);
  assert.equal(decoded.state.outputTokens, 4_096);
  assert.equal(decoded.state.cacheEnabled, true);
  assert.equal(decoded.state.cacheHitRate, 0.85);
  assert.equal(decoded.state.btcUsd, 102_500);
  assert.equal(decoded.state.requestsPerDay, 75);
  assert.equal(decoded.state.daysPerMonth, 25);
  assert.equal(decoded.state.currency, 'eur');

  // Strict rejects invalid, negative, NaN, unknown models, or __proto__ keys
  assert.throws(() => decodeCalcQuery('__proto__=polluted', catalog.models, true), TypeError);
  assert.throws(() => decodeCalcQuery('model=__proto__', catalog.models, true), RangeError);
  assert.throws(() => decodeCalcQuery('in=-10', catalog.models, true), RangeError);
  assert.throws(() => decodeCalcQuery('btc=0', catalog.models, true), RangeError);
  assert.throws(() => decodeCalcQuery('cache=NaN', catalog.models, true), RangeError);
  assert.throws(() => decodeCalcQuery('model=does-not-exist', catalog.models, true), RangeError);

  // Non-strict handles hostile query strings gracefully without mutating Object.prototype
  const dirty = decodeCalcQuery(
    '__proto__=evil&constructor=evil&model=evil&in=999999999999&out=NaN&cache=999&cacheOn=bogus&btc=-50&days=99&cur=gbp',
    catalog.models,
    false,
  ) as { valid: boolean; issues: string[]; state: { promptTokens: number; cacheHitRate: number; btcUsd: number; model: string } };
  assert.equal(dirty.valid, false);
  assert.ok(dirty.issues.length >= 6);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(dirty.state.model, 'claude-sonnet-5-5');
  assert.equal(dirty.state.promptTokens, 10_000_000);
  assert.equal(dirty.state.cacheHitRate, 1);
  assert.equal(dirty.state.btcUsd, 100);

  // Additional hardened strict URL rejections
  assert.throws(() => decodeCalcQuery('__defineGetter__=1', catalog.models, true), TypeError);
  assert.throws(() => decodeCalcQuery('in=10&in=20', catalog.models, true), TypeError);
  assert.throws(() => decodeCalcQuery('in=%E0%A4%A', catalog.models, true), URIError);
  assert.throws(() => decodeCalcQuery('unknown=123', catalog.models, true), RangeError);
  assert.throws(() => decodeCalcQuery('model=gpt-6.1-sol&in=<script>', catalog.models, true), TypeError);
  assert.throws(() => decodeCalcQuery(`in=10&out=${'9'.repeat(200)}`, catalog.models, true), RangeError);
  assert.throws(() => decodeCalcQuery('in=1&'.repeat(40), catalog.models, true), RangeError);
});

test('Astra BigInt rational oracle: passes golden precision & security vectors V01-V09 cleanly', () => {
  const m01 = { inputMicroUsdPer1M: 50_000n, outputMicroUsdPer1M: 100_000n, cacheReadMultiplier: [1n, 10n], cacheWriteMultiplier: [5n, 4n] };
  const m02 = { inputMicroUsdPer1M: 1_000_000n, outputMicroUsdPer1M: 2_000_000n, cacheReadMultiplier: [1n, 10n], cacheWriteMultiplier: [5n, 4n] };
  const m03 = { inputMicroUsdPer1M: 150_000_000n, outputMicroUsdPer1M: 150_000_000n, cacheReadMultiplier: [1n, 10n], cacheWriteMultiplier: [2n, 1n] };

  type ExactRes = {
    costMicroUsdExact: { num: string; den: string };
    settledAtomicUnits: string;
    satCeil: string;
    msatExact: { num: string; den: string };
    cashuSats: string;
  };

  // V01
  const v01 = exactMicroUsdQuote({ ...m01, promptTokens: 1_000_000, btcUsdMicro: 100_000_000_000n }) as ExactRes;
  assert.deepEqual(v01.costMicroUsdExact, { num: '50000', den: '1' });
  assert.equal(v01.settledAtomicUnits, '50000');
  assert.equal(v01.satCeil, '50');
  assert.equal(v01.cashuSats, '50');

  // V02 (sub-unit rational precision: 1/20 micro-USD => 1 atomic unit, 1 sat ceil, 1/20 msat)
  const v02 = exactMicroUsdQuote({ ...m01, promptTokens: 1, btcUsdMicro: 100_000_000_000n }) as ExactRes;
  assert.deepEqual(v02.costMicroUsdExact, { num: '1', den: '20' });
  assert.equal(v02.settledAtomicUnits, '1');
  assert.equal(v02.satCeil, '1');
  assert.deepEqual(v02.msatExact, { num: '1', den: '20' });
  assert.equal(v02.cashuSats, '1');

  // V03
  const v03 = exactMicroUsdQuote({ ...m02, cacheReadTokens: 1_000_000, btcUsdMicro: 100_000_000_000n }) as ExactRes;
  assert.deepEqual(v03.costMicroUsdExact, { num: '100000', den: '1' });
  assert.equal(v03.settledAtomicUnits, '100000');
  assert.equal(v03.satCeil, '100');
  assert.equal(v03.cashuSats, '100');

  // V04
  const v04 = exactMicroUsdQuote({ ...m02, cacheWriteTokens: 1_000_000, btcUsdMicro: 100_000_000_000n }) as ExactRes;
  assert.deepEqual(v04.costMicroUsdExact, { num: '1250000', den: '1' });
  assert.equal(v04.settledAtomicUnits, '1250000');
  assert.equal(v04.satCeil, '1250');
  assert.equal(v04.cashuSats, '1250');

  // V05
  const v05 = exactMicroUsdQuote({ ...m03, completionTokens: 123, btcUsdMicro: 1_000_000_000_000n }) as ExactRes;
  assert.deepEqual(v05.costMicroUsdExact, { num: '18450', den: '1' });
  assert.equal(v05.settledAtomicUnits, '18450');
  assert.equal(v05.satCeil, '2');
  assert.deepEqual(v05.msatExact, { num: '1845', den: '1' });
  assert.equal(v05.cashuSats, '2');

  // V06
  const v06 = exactMicroUsdQuote({ ...m02, promptTokens: 1_000_000, btcUsdMicro: 10_000_000_000_000n }) as ExactRes;
  assert.deepEqual(v06.costMicroUsdExact, { num: '1000000', den: '1' });
  assert.equal(v06.settledAtomicUnits, '1000000');
  assert.equal(v06.satCeil, '10');
  assert.equal(v06.cashuSats, '10');

  // V07
  const v07 = exactMicroUsdQuote({ ...m01, promptTokens: 200_000, btcUsdMicro: 1_000_000_000n }) as ExactRes;
  assert.deepEqual(v07.costMicroUsdExact, { num: '10000', den: '1' });
  assert.equal(v07.settledAtomicUnits, '10000');
  assert.equal(v07.satCeil, '1000');
  assert.equal(v07.cashuSats, '1000');

  // V08 (fractional rational sum 545/4 micro-USD)
  const v08 = exactMicroUsdQuote({
    ...m02,
    promptTokens: 100,
    cacheReadTokens: 50,
    cacheWriteTokens: 25,
    btcUsdMicro: 100_000_000_000n,
  }) as ExactRes;
  assert.deepEqual(v08.costMicroUsdExact, { num: '545', den: '4' });
  assert.equal(v08.settledAtomicUnits, '137');
  assert.equal(v08.satCeil, '1');
  assert.equal(v08.cashuSats, '1');

  // V09 (strict NaN rejection + zero tokens return zero)
  const catalog = loadCanonicalCatalog();
  assert.throws(() => decodeCalcQuery('model=claude-sonnet-5-5&in=NaN', catalog.models, true), RangeError);
  const zero = exactMicroUsdQuote({ ...m01, promptTokens: 0, btcUsdMicro: 100_000_000_000n }) as ExactRes;
  assert.equal(zero.settledAtomicUnits, '0');
  assert.equal(zero.satCeil, '0');
});

test('hardening P0/P1: exact rational ceiling, BigInt string bounds, strict boolean & URL bypass guards', () => {
  const catalog = loadCanonicalCatalog();

  // Exact ceiling without .toFixed(6) truncation (Astra P1 #1)
  assert.equal((satsFromUsd(1.0000004, 100_000_000) as { invoiceSats: number }).invoiceSats, 2);
  assert.equal((satsFromUsd(1, 100_000) as { invoiceSats: number }).invoiceSats, 1000);
  assert.equal((satsFromUsd(1e-12, 1e9) as { invoiceSats: number }).invoiceSats, 1);
  assert.equal(stableCentsQuote(1.000000001), 1.01);
  assert.equal(stableCentsQuote(1), 1);

  // BigInt oracle string upper bound (14 digits) & strict multiplier/null/whitespace validation
  const strMaxBtc = exactMicroUsdQuote({
    inputMicroUsdPer1M: '1000000',
    outputMicroUsdPer1M: '2000000',
    promptTokens: '1000000',
    btcUsdMicro: '10000000000000',
  }) as { satCeil: string; settledAtomicUnits: string };
  assert.equal(strMaxBtc.settledAtomicUnits, '1000000');
  assert.equal(strMaxBtc.satCeil, '10');

  assert.throws(() =>
    exactMicroUsdQuote({
      inputMicroUsdPer1M: 1_000_000n,
      outputMicroUsdPer1M: 2_000_000n,
      promptTokens: '1e6',
      btcUsdMicro: 100_000_000_000n,
    }),
  RangeError);
  assert.throws(() =>
    exactMicroUsdQuote({
      inputMicroUsdPer1M: 1_000_000n,
      outputMicroUsdPer1M: 2_000_000n,
      promptTokens: '100\n',
      btcUsdMicro: 100_000_000_000n,
    }),
  RangeError);
  assert.throws(() =>
    exactMicroUsdQuote({
      inputMicroUsdPer1M: 1_000_000n,
      outputMicroUsdPer1M: 2_000_000n,
      promptTokens: null,
      btcUsdMicro: 100_000_000_000n,
    }),
  TypeError);
  assert.throws(() =>
    exactMicroUsdQuote({
      inputMicroUsdPer1M: 1_000_000n,
      outputMicroUsdPer1M: 2_000_000n,
      promptTokens: 1,
      btcUsdMicro: 0n,
    }),
  RangeError);
  assert.throws(() =>
    exactMicroUsdQuote({
      inputMicroUsdPer1M: 1_000_000n,
      outputMicroUsdPer1M: 2_000_000n,
      promptTokens: 1,
      btcUsdMicro: 100_000_000_000n,
      cacheReadMultiplier: 'bad',
    }),
  TypeError);
  assert.throws(() =>
    exactMicroUsdQuote({
      inputMicroUsdPer1M: 1_000_000n,
      outputMicroUsdPer1M: 2_000_000n,
      promptTokens: 1,
      btcUsdMicro: 100_000_000_000n,
      cacheWriteMultiplier: [5n, 4n, 1n],
    }),
  TypeError);

  // Strict boolean & cacheHitRate > 1 rejection (Astra P2 #1)
  assert.equal((validateCalcParams({ cacheEnabled: 'false' }) as { cacheEnabled: boolean }).cacheEnabled, false);
  assert.equal((validateCalcParams({ cacheEnabled: '0' }) as { cacheEnabled: boolean }).cacheEnabled, false);
  assert.equal((validateCalcParams({ cacheEnabled: 'true' }) as { cacheEnabled: boolean }).cacheEnabled, true);
  assert.throws(() => validateCalcParams({ cacheEnabled: 'maybe' }), TypeError);
  assert.throws(() => validateCalcParams({ cacheHitRate: 1.01 }), RangeError);
  assert.throws(() => validateCalcParams({ cacheHitRate: -0.01 }), RangeError);
  assert.throws(() => validateCalcParams({ model: '__proto__' }), TypeError);

  // Malformed listUsd must not produce NaN or negative discountPct
  const weirdList = computeModelCost(
    { ...getCatalogModel('claude-sonnet-5-5')!, listUsd: [Number.NaN, -5] },
    { promptTokens: 10_000, outputTokens: 500 },
    catalog.eurPerUnit,
  ) as { rates: { discountPct: number | null }; monthly: { listUsd: number | null; listSavingsPct: number | null } };
  assert.equal(weirdList.rates.discountPct, null);
  assert.equal(weirdList.monthly.listUsd, null);
  assert.equal(weirdList.monthly.listSavingsPct, null);

  // URL percent-encoded XSS, non-strict stripping, 32-param enforcement, UTF-8 byte cap, empty keys, proto keys
  assert.throws(() => decodeCalcQuery('model=%3Cimg%20src=x%20onerror=alert(1)%3E', [], true), TypeError);
  assert.throws(() => decodeCalcQuery('model=javascript%3Aalert(1)', [], true), TypeError);
  assert.throws(() => decodeCalcQuery('model=claude-sonnet-5-5%00', catalog.models, true), TypeError);
  assert.throws(() => decodeCalcQuery('=evil&in=10', catalog.models, true), TypeError);
  assert.throws(() => decodeCalcQuery('__proto__[polluted]=1', catalog.models, true), TypeError);
  assert.throws(() => decodeCalcQuery('%5f%5fproto%5f%5f=1', catalog.models, true), TypeError);
  assert.throws(() => decodeCalcQuery('__lookupGetter__=1', catalog.models, true), TypeError);
  assert.throws(() => decodeCalcQuery(`model=${'é'.repeat(80)}`, [], true), RangeError); // 160 UTF-8 bytes > 128

  const stripped = decodeCalcQuery('model=<script>alert(1)</script>', [], false) as {
    valid: boolean;
    state: { model: string };
  };
  assert.equal(stripped.valid, false);
  assert.equal(stripped.state.model, 'claude-sonnet-5-5');

  const strippedEnc = decodeCalcQuery('model=%3Cscript%3Ealert(1)%3C/script%3E', [], false) as {
    valid: boolean;
    state: { model: string };
  };
  assert.equal(strippedEnc.valid, false);
  assert.equal(strippedEnc.state.model, 'claude-sonnet-5-5');

  const excessQuery = Array.from({ length: 32 }, (_, i) => `k${i}=1`).join('&') + '&in=999999';
  const excess = decodeCalcQuery(excessQuery, catalog.models, false) as {
    valid: boolean;
    state: { promptTokens: number };
  };
  assert.equal(excess.valid, false);
  assert.equal(excess.state.promptTokens, 20_000, 'parameters beyond index 32 must be ignored');

  // Immutability of canonical catalog singleton (Astra P1 #7)
  assert.throws(() => {
    (catalog.models as unknown as Array<{ model: string }>)[0].model = '__tampered__';
  }, TypeError);
  assert.notEqual(loadCanonicalCatalog().models[0].model, '__tampered__');
});

test('mergeLiveModelRate preserves canonical cacheRead when omitted from live /api/models rows and isolates perCallUnits', async () => {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-calc-live-'));
  try {
    const calcCoreUrl = pathToFileURL(path.join(repoRoot, 'web', 'calc-core.js')).href;
    const setupUrl = pathToFileURL(path.join(repoRoot, 'web', 'setup.js')).href;
    const src = fs.readFileSync(path.join(repoRoot, 'web', 'calculator.js'), 'utf8')
      .replace(/from\s+'\/calc-core\.js[^']*'/g, `from '${calcCoreUrl}'`)
      .replace(/from\s+'\/setup\.js[^']*'/g, `from '${setupUrl}'`);
    const modPath = path.join(tmpDir, 'calculator.mjs');
    fs.writeFileSync(modPath, src);
    const { mergeLiveModelRate } = (await import(pathToFileURL(modPath).href)) as {
      mergeLiveModelRate: (cat: object, live: Record<string, unknown> | undefined) => Record<string, unknown>;
    };

    const sonnet = getCatalogModel('claude-sonnet-5-5')!;
    const mergedMissingCache = mergeLiveModelRate(sonnet, { model: sonnet.model, input: 1.5, output: 7.5 });
    const missingRates = modelRatesUsd(mergedMissingCache, 1.07, DEFAULT_EUR_PER_UNIT) as {
      inputEurPer1M: number;
      cacheReadEurPer1M: number;
    };
    assert.equal(mergedMissingCache.cacheRead, undefined);
    assert.equal(mergedMissingCache.cacheReadUnitsPer1M, sonnet.cacheReadUnitsPer1M);
    assert.equal(mergedMissingCache.perCallUnits, null);
    assert.equal(mergedMissingCache.liveCacheReadFallback, true);
    assert.ok(Math.abs(missingRates.cacheReadEurPer1M - (sonnet.cacheReadUnitsPer1M ?? 0) * Number(DEFAULT_EUR_PER_UNIT)) < 1e-12);
    assert.notEqual(missingRates.cacheReadEurPer1M, missingRates.inputEurPer1M);

    const mergedWithZeroCache = mergeLiveModelRate(sonnet, { model: sonnet.model, input: 1.5, output: 7.5, cacheRead: 0 });
    const zeroRates = modelRatesUsd(mergedWithZeroCache, 1.07, DEFAULT_EUR_PER_UNIT) as { cacheReadEurPer1M: number };
    assert.equal(mergedWithZeroCache.liveCacheReadFallback, false);
    assert.equal(zeroRates.cacheReadEurPer1M, 0);

    const mergedPerCall = mergeLiveModelRate(sonnet, { model: sonnet.model, perCall: 0.04 });
    const imgRates = modelRatesUsd(mergedPerCall, 1.07, DEFAULT_EUR_PER_UNIT) as { isPerCall: boolean; perCallEur: number };
    assert.equal(imgRates.isPerCall, true);
    assert.equal(imgRates.perCallEur, 0.04);
    assert.equal(mergedPerCall.liveCacheReadFallback, false);

    // Partial/malformed live entries keep canonical catalog row intact.
    assert.equal(mergeLiveModelRate(sonnet, { model: sonnet.model, input: 1.5 }), sonnet);
    assert.equal(mergeLiveModelRate(sonnet, undefined), sonnet);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
