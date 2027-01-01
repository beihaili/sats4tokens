import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
// @ts-expect-error Node stdlib ESM script without standalone .d.ts
import * as guardModule from '../scripts/cashu-mint-guard.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'cashu-mint-guard.mjs');

interface MintState {
  id: string;
  url: string;
  state: 'HEALTHY' | 'DEGRADED' | 'QUARANTINED' | 'RECOVERING';
  hot_float_sats: number;
  active_keyset_id: string | null;
  frozen_keyset_ids: string[];
  swap_drain_until_ms: number;
  swap_drain_count: number;
  failure_count: number;
  healthy_streak: number;
}

interface GuardConfig {
  version?: number;
  sweep_fee_sats?: number | bigint;
  max_mint_float_sats?: number | bigint;
  degraded_quote_ceiling_sats?: number | bigint;
  swap_drain_ms?: number;
  max_swap_drain_proofs?: number;
  require_multi_mint_quorum?: boolean;
  mints?: MintState[];
}

interface GuardApi {
  STATES: readonly string[];
  MIN_INVOICE_SATS: bigint;
  LOW_VALUE_MAX_SATS: bigint;
  OPTIMAL_MIN_SATS: bigint;
  MAX_INPUT_FEE_PPK: number;
  CASHU_ERR_KEYSET_INACTIVE: number;
  DEFAULT_MAX_JSON_BYTES: number;
  MAX_JSON_FILE_BYTES_CAP: number;
  ceilDiv: (a: bigint, b: bigint) => bigint;
  sweepThreshold: (fee: bigint) => bigint;
  parseStrictJson: (text: string, opts?: { maxBytes?: number; maxDepth?: number }) => unknown;
  readBoundedTextFile: (filePath: string, opts?: { maxBytes?: number }) => string;
  readStrictJsonFile: (filePath: string, opts?: { maxBytes?: number; maxDepth?: number }) => unknown;
  isValidSatKeyset: (keyset: unknown) => boolean;
  selectActiveSatKeyset: (keysets: unknown, frozenKeysetIds?: string[]) => { id: string } | null;
  applyKeysetObservation: (mint: MintState, keysets: unknown[], nowMs: number, config: GuardConfig) => MintState;
  freezeOn12005: (mint: MintState, keysetId: string, nowMs: number, config: GuardConfig) => MintState;
  handleCashuError: (
    mint: MintState,
    errorPayload: { code?: number } | null,
    keysetId: string,
    nowMs: number,
    config: GuardConfig,
  ) => { frozen: boolean; retry_mint: boolean; refresh_keysets: boolean; keyset_id: string };
  canMintWithKeyset: (mint: MintState, keysetId: string) => boolean;
  allowProofDrain: (mint: MintState, proof: { keyset_id: string }, nowMs: number, config: GuardConfig) => boolean;
  recordProofDrain: (mint: MintState, proof: { keyset_id: string }, nowMs: number, config: GuardConfig) => boolean;
  classifyProbeError: (err: { code?: string; message?: string } | null) => 'NXDOMAIN' | 'TLS' | 'TRANSIENT';
  applyProbe: (mint: MintState, probe: { ok?: boolean; error_class?: string | null; info_ok?: boolean; keysets_ok?: boolean }) => MintState;
  quoteDecision: (input: {
    quoteSats: unknown;
    mints: Partial<MintState>[];
    config?: GuardConfig;
  }) => {
    status: string;
    http: number;
    routing_mode?: string;
    warnings?: string[];
    candidates?: string[];
    mint_id?: string;
    projected_float_sats?: string;
    sweep_threshold_sats?: string;
    paused_mints?: string[];
    sweep_required_mints?: string[];
  };
  isForbiddenAddress: (address: string) => boolean;
  validateMintUrlSyntax: (rawUrl: string) => { url: URL; hostname: string };
  validateMintUrl: (
    rawUrl: string,
    opts?: { lookup?: (host: string, options: { all: boolean; verbatim: boolean }) => Promise<Array<{ address: string }>> },
  ) => Promise<{ url: URL; hostname: string; addresses: string[] }>;
  fetchMintJson: (
    rawUrl: string,
    endpointPath: string,
    opts?: {
      lookup?: (host: string, options: { all: boolean; verbatim: boolean }) => Promise<Array<{ address: string }>>;
      timeoutMs?: number;
      maxBytes?: number;
      requestImpl?: (opts: Record<string, unknown>, onRes: (res: EventEmitter & { statusCode?: number; resume: () => void; destroy: () => void }) => void) => EventEmitter & { end: () => void; destroy: (err?: Error) => void };
    },
  ) => Promise<unknown>;
  validateGuardState: (state: unknown) => GuardConfig;
  runCli: (
    argv: string[],
    opts?: { lookup?: (host: string, options: { all: boolean; verbatim: boolean }) => Promise<Array<{ address: string }>> },
  ) => Promise<{ code: number; stdout: string }>;
}

const G = guardModule as unknown as GuardApi;

function makeMint(overrides: Partial<MintState> = {}): MintState {
  return {
    id: 'mint-a',
    url: 'https://mint-a.example',
    state: 'HEALTHY',
    hot_float_sats: 0,
    active_keyset_id: 'ks-a',
    frozen_keyset_ids: [],
    swap_drain_until_ms: 0,
    swap_drain_count: 0,
    failure_count: 0,
    healthy_streak: 6,
    ...overrides,
  };
}

function makeState(overrides: Partial<GuardConfig> = {}): Required<GuardConfig> {
  return {
    version: 1,
    sweep_fee_sats: 10,
    max_mint_float_sats: 250_000,
    degraded_quote_ceiling_sats: 10_000,
    swap_drain_ms: 60_000,
    max_swap_drain_proofs: 50,
    mints: [
      makeMint({ id: 'mint-a', url: 'https://mint-a.example', active_keyset_id: 'ks-a' }),
      makeMint({ id: 'mint-b', url: 'https://mint-b.example', active_keyset_id: 'ks-b' }),
    ],
    ...overrides,
  } as Required<GuardConfig>;
}

// ============================================================================
// Astra W3-115 Vectors V01 - V12
// ============================================================================

test('V01: two healthy sat mints form quorum and accept >= 400 sats with zero warnings', () => {
  const res = G.quoteDecision({
    quoteSats: 400,
    mints: [
      { id: 'mint-b', state: 'HEALTHY', active_keyset_id: 'ks-b' },
      { id: 'mint-a', state: 'HEALTHY', active_keyset_id: 'ks-a' },
    ],
    config: { sweep_fee_sats: 10, max_mint_float_sats: 250_000, degraded_quote_ceiling_sats: 10_000 },
  });

  assert.equal(res.status, 'ACCEPT');
  assert.equal(res.http, 200);
  assert.equal(res.routing_mode, 'NORMAL');
  assert.deepEqual(res.warnings, []);
  assert.deepEqual(res.candidates, ['mint-a', 'mint-b']);
});

test('V02: invoice floor strictly rejects quote_sats < 200 with HTTP 422', () => {
  const mints = [
    makeMint({ id: 'mint-a', active_keyset_id: 'ks-a' }),
    makeMint({ id: 'mint-b', active_keyset_id: 'ks-b' }),
  ];

  for (const quoteSats of [0, 1, 199, 199n]) {
    const res = G.quoteDecision({ quoteSats, mints });
    assert.equal(res.status, 'REJECT_LOW_INVOICE');
    assert.equal(res.http, 422);
  }
});

test('V03: quotes in 200..399 sats accept with LOW_VALUE_INVOICE warning; 400 has no warning', () => {
  const mints = [
    makeMint({ id: 'mint-a', active_keyset_id: 'ks-a' }),
    makeMint({ id: 'mint-b', active_keyset_id: 'ks-b' }),
  ];

  for (const quoteSats of [200, 250, 399]) {
    const res = G.quoteDecision({ quoteSats, mints });
    assert.equal(res.status, 'ACCEPT');
    assert.equal(res.http, 200);
    assert.deepEqual(res.warnings, ['LOW_VALUE_INVOICE']);
  }

  const optimal = G.quoteDecision({ quoteSats: 400, mints });
  assert.equal(optimal.status, 'ACCEPT');
  assert.deepEqual(optimal.warnings, []);
});

test('V04: retired keyset rotation + Cashu 12005 freezes old keyset for swap-drain only and routes new mints to ks-new', () => {
  const cfg = { swap_drain_ms: 30_000, max_swap_drain_proofs: 2 };
  const mint = makeMint({ id: 'mint-rot', active_keyset_id: 'ks-old', frozen_keyset_ids: [] });

  G.applyKeysetObservation(
    mint,
    [
      { id: 'ks-old', active: false, unit: 'sat', input_fee_ppk: 0 },
      { id: 'ks-new', active: true, unit: 'sat', input_fee_ppk: 0 },
    ],
    1_000,
    cfg,
  );

  assert.equal(mint.active_keyset_id, 'ks-new');
  assert.deepEqual(mint.frozen_keyset_ids, ['ks-old']);
  assert.equal(mint.swap_drain_until_ms, 31_000);
  assert.equal(mint.swap_drain_count, 0);

  // Subsequent 12005 for ks-old must keep ks-old frozen without resetting drain window/count or clearing ks-new
  assert.equal(G.recordProofDrain(mint, { keyset_id: 'ks-old' }, 5_000, cfg), true);
  assert.equal(mint.swap_drain_count, 1);

  const errRes = G.handleCashuError(mint, { code: 12005 }, 'ks-old', 10_000, cfg);
  assert.deepEqual(errRes, {
    frozen: true,
    retry_mint: false,
    refresh_keysets: true,
    keyset_id: 'ks-old',
  });
  assert.equal(mint.active_keyset_id, 'ks-new');
  assert.deepEqual(mint.frozen_keyset_ids, ['ks-old']);
  assert.equal(mint.swap_drain_until_ms, 31_000);
  assert.equal(mint.swap_drain_count, 1);

  assert.equal(G.canMintWithKeyset(mint, 'ks-old'), false);
  assert.equal(G.canMintWithKeyset(mint, 'ks-new'), true);
  assert.equal(G.allowProofDrain(mint, { keyset_id: 'ks-old' }, 31_000, cfg), true);
  assert.equal(G.allowProofDrain(mint, { keyset_id: 'ks-new' }, 31_000, cfg), false);

  // 12005 arriving BEFORE /v1/keysets refresh must immediately clear active_keyset_id and block minting
  const unrefreshed = makeMint({ id: 'mint-12005', active_keyset_id: 'ks-live', frozen_keyset_ids: [] });
  const preRefresh = G.handleCashuError(unrefreshed, { code: 12005 }, 'ks-live', 2_000, cfg);
  assert.equal(preRefresh.frozen, true);
  assert.equal(unrefreshed.active_keyset_id, null);
  assert.deepEqual(unrefreshed.frozen_keyset_ids, ['ks-live']);
  assert.equal(G.canMintWithKeyset(unrefreshed, 'ks-live'), false);

  // Stale /v1/keysets still advertising ks-live as active MUST NOT re-activate frozen keyset
  G.applyKeysetObservation(
    unrefreshed,
    [{ id: 'ks-live', active: true, unit: 'sat', input_fee_ppk: 0 }],
    3_000,
    cfg,
  );
  assert.equal(unrefreshed.active_keyset_id, null);
});

test('V05: NXDOMAIN on mint.routstr.com quarantines immediately and fails over to healthy secondary', () => {
  const primary = makeMint({
    id: 'routstr',
    url: 'https://mint.routstr.com',
    state: 'HEALTHY',
    active_keyset_id: 'ks-routstr',
  });
  const secondary = makeMint({
    id: 'healthy-secondary',
    url: 'https://mint-secondary.example',
    state: 'HEALTHY',
    active_keyset_id: 'ks-secondary',
  });

  G.applyProbe(primary, { ok: false, error_class: 'NXDOMAIN' });
  assert.equal(primary.state, 'QUARANTINED');
  assert.equal(primary.healthy_streak, 0);
  assert.equal(primary.failure_count, 1);

  const decision = G.quoteDecision({
    quoteSats: 400,
    mints: [primary, secondary],
    config: { sweep_fee_sats: 10, max_mint_float_sats: 250_000, degraded_quote_ceiling_sats: 10_000 },
  });

  assert.equal(decision.status, 'ACCEPT');
  assert.equal(decision.http, 200);
  assert.equal(decision.routing_mode, 'DEGRADED_SINGLE_MINT');
  assert.deepEqual(decision.candidates, ['healthy-secondary']);
  assert.deepEqual(decision.warnings, ['DEGRADED_SINGLE_MINT']);
  assert.ok(!decision.candidates?.includes('routstr'));
});

test('V06: zero healthy sat mints fails closed with FAIL_CLOSED_MAINTENANCE HTTP 503', () => {
  const res = G.quoteDecision({
    quoteSats: 400,
    mints: [
      makeMint({ id: 'mint-a', state: 'QUARANTINED' }),
      makeMint({ id: 'mint-b', state: 'DEGRADED' }),
      makeMint({ id: 'mint-c', state: 'RECOVERING' }),
      makeMint({ id: 'mint-d', state: 'HEALTHY', active_keyset_id: null }),
    ],
  });

  assert.equal(res.status, 'FAIL_CLOSED_MAINTENANCE');
  assert.equal(res.http, 503);
  assert.deepEqual(res.candidates, []);
});

test('V07: exact BigInt sweep threshold T* = ceil(11 * C_s / 3) boundary values', () => {
  assert.equal(G.sweepThreshold(0n), 0n);
  assert.equal(G.sweepThreshold(1n), 4n);
  assert.equal(G.sweepThreshold(2n), 8n);
  assert.equal(G.sweepThreshold(3n), 11n);
  assert.equal(G.sweepThreshold(4n), 15n);
  assert.equal(G.sweepThreshold(5n), 19n);
  assert.equal(G.sweepThreshold(6n), 22n);
  assert.equal(G.sweepThreshold(10n), 37n);
  assert.equal(G.ceilDiv(0n, 3n), 0n);
  assert.equal(G.ceilDiv(33n, 3n), 11n);
  assert.equal(G.ceilDiv(34n, 3n), 12n);
  assert.equal(G.ceilDiv(10n ** 30n + 1n, 3n), 333333333333333333333333333334n);

  assert.throws(() => G.ceilDiv(-1n, 3n), RangeError);
  assert.throws(() => G.ceilDiv(10n, 0n), RangeError);
  assert.throws(() => G.ceilDiv(10n, -3n), RangeError);
  assert.throws(() => G.ceilDiv(10 as unknown as bigint, 3n), RangeError);
  assert.throws(() => G.sweepThreshold(-1n), RangeError);
  assert.throws(() => G.sweepThreshold(3.5 as unknown as bigint), RangeError);
});

test('V08: single mint exceeding max_mint_float_sats returns FORCE_SWEEP_PAUSE HTTP 503', () => {
  const res = G.quoteDecision({
    quoteSats: 200,
    config: { sweep_fee_sats: 10, max_mint_float_sats: 250_000 },
    mints: [
      makeMint({
        id: 'only-mint',
        state: 'HEALTHY',
        active_keyset_id: 'ks-1',
        hot_float_sats: 249_950,
      }),
    ],
  });

  assert.equal(res.status, 'FORCE_SWEEP_PAUSE');
  assert.equal(res.http, 503);
  assert.equal(res.mint_id, 'only-mint');
  assert.equal(res.projected_float_sats, '250150');
  assert.deepEqual(res.paused_mints, ['only-mint']);
});

test('V09: input_fee_ppk > 1000 disqualifies keyset and excludes mint from quorum (503 when none left)', () => {
  assert.equal(G.isValidSatKeyset({ id: 'ks-0', active: true, unit: 'sat', input_fee_ppk: 0 }), true);
  assert.equal(G.isValidSatKeyset({ id: 'ks-1000', active: true, unit: 'sat', input_fee_ppk: 1000 }), true);
  assert.equal(G.isValidSatKeyset({ id: 'ks-expensive', active: true, unit: 'sat', input_fee_ppk: 1001 }), false);
  assert.equal(G.isValidSatKeyset({ id: 'ks-neg', active: true, unit: 'sat', input_fee_ppk: -1 }), false);
  assert.equal(G.isValidSatKeyset({ id: 'ks-float', active: true, unit: 'sat', input_fee_ppk: 10.5 }), false);
  assert.equal(G.isValidSatKeyset({ id: 'ks-usd', active: true, unit: 'usd', input_fee_ppk: 0 }), false);
  assert.equal(G.isValidSatKeyset({ id: 'ks-off', active: false, unit: 'sat', input_fee_ppk: 0 }), false);
  assert.equal(G.isValidSatKeyset({ id: '', active: true, unit: 'sat', input_fee_ppk: 0 }), false);
  assert.equal(G.isValidSatKeyset({ id: 'x'.repeat(257), active: true, unit: 'sat', input_fee_ppk: 0 }), false);
  assert.equal(G.isValidSatKeyset(null), false);

  const mint = makeMint({ id: 'mint-fee', active_keyset_id: 'ks-old' });
  G.applyKeysetObservation(
    mint,
    [{ id: 'ks-expensive', active: true, unit: 'sat', input_fee_ppk: 1001 }],
    5_000,
    { swap_drain_ms: 60_000 },
  );
  assert.equal(mint.active_keyset_id, null);
  assert.deepEqual(mint.frozen_keyset_ids, ['ks-old']);

  const decision = G.quoteDecision({ quoteSats: 400, mints: [mint] });
  assert.equal(decision.status, 'FAIL_CLOSED_MAINTENANCE');
  assert.equal(decision.http, 503);
});

test('V10: strict JSON rejects duplicate keys, escaped duplicate keys, floating-point sats, unsafe ints, and lone surrogates', () => {
  assert.throws(() => G.parseStrictJson('{"quote_sats":200,"quote_sats":201}'), /duplicate key: quote_sats/);
  assert.throws(() => G.parseStrictJson('{"quote_sats":200,"\\u0071uote_sats":201}'), /duplicate key: quote_sats/);
  assert.throws(() => G.parseStrictJson('{"a":{"x":1,"x":2}}'), /duplicate key: x/);

  assert.throws(() => G.parseStrictJson('{"quote_sats":200.0}'), /floating-point number forbidden/);
  assert.throws(() => G.parseStrictJson('{"quote_sats":200.5}'), /floating-point number forbidden/);
  assert.throws(() => G.parseStrictJson('{"quote_sats":1e2}'), /floating-point number forbidden/);
  assert.throws(() => G.parseStrictJson('{"quote_sats":1E2}'), /floating-point number forbidden/);
  assert.throws(() => G.parseStrictJson('{"quote_sats":-0}'), /negative zero forbidden/);
  assert.throws(() => G.parseStrictJson('{"quote_sats":01}'), /leading zero/);
  assert.throws(() => G.parseStrictJson('{"quote_sats":9007199254740992}'), /unsafe integer/);
  assert.throws(() => G.parseStrictJson('{"quote_sats":-9007199254740992}'), /unsafe integer/);

  // Lone surrogates (escaped and raw) MUST be rejected
  assert.throws(() => G.parseStrictJson('{"s":"\\uD800"}'), /lone surrogate forbidden/);
  assert.throws(() => G.parseStrictJson('{"s":"\\uDC00"}'), /lone surrogate forbidden/);
  assert.throws(() => G.parseStrictJson('{"s":"\\uD800\\u0041"}'), /lone surrogate forbidden/);
  assert.throws(() => G.parseStrictJson('{"s":"\\uD800\\uZZZZ"}'), /invalid unicode escape/);
  assert.throws(() => G.parseStrictJson('{"s":"' + '\uD800' + '"}'), /lone surrogate forbidden/);
  assert.throws(() => G.parseStrictJson('{"s":"' + '\uDC00' + '"}'), /lone surrogate forbidden/);
  assert.throws(() => G.parseStrictJson('{"s":"' + '\uD800a' + '"}'), /lone surrogate forbidden/);

  // Valid surrogate pairs (escaped and raw) MUST pass
  assert.deepEqual(G.parseStrictJson('{"s":"\\uD83D\\uDE00"}'), { s: '😀' });
  assert.deepEqual(G.parseStrictJson('{"s":"😀"}'), { s: '😀' });

  // Boundary safe integers, escapes, literals, empty containers
  assert.deepEqual(
    G.parseStrictJson('{"max":9007199254740991,"min":-9007199254740991,"z":0,"t":true,"f":false,"n":null,"e":{},"a":[],"esc":"\\"\\\\\\/\\b\\f\\n\\r\\t"}'),
    {
      max: 9007199254740991,
      min: -9007199254740991,
      z: 0,
      t: true,
      f: false,
      n: null,
      e: {},
      a: [],
      esc: '"\\/\b\f\n\r\t',
    },
  );

  // Structural / syntax malformed inputs & depth limit
  assert.throws(() => G.parseStrictJson(123 as unknown as string), TypeError);
  assert.throws(() => G.parseStrictJson('{}', { maxDepth: 0 }), RangeError);
  assert.deepEqual(G.parseStrictJson('[[]]', { maxDepth: 2 }), [[]]);
  assert.deepEqual(G.parseStrictJson('{"a":{}}', { maxDepth: 2 }), { a: {} });
  assert.throws(() => G.parseStrictJson('[[[]]]', { maxDepth: 2 }), /depth exceeded/);
  assert.throws(() => G.parseStrictJson('{"a":{"b":{}}}', { maxDepth: 2 }), /depth exceeded/);
  assert.throws(() => G.parseStrictJson('{"a":1} trailing'), /trailing JSON data/);
  assert.throws(() => G.parseStrictJson('{"a":\x01}'), /invalid JSON token/);
  assert.throws(() => G.parseStrictJson('"raw\nline"'), /unescaped control character/);
  assert.throws(() => G.parseStrictJson('"unterminated'), /unterminated string/);
  assert.throws(() => G.parseStrictJson('"\\'), /unterminated escape/);
  assert.throws(() => G.parseStrictJson('"\\x41"'), /invalid escape/);
  assert.throws(() => G.parseStrictJson('"\\u12"'), /invalid unicode escape/);
  assert.throws(() => G.parseStrictJson('-'), /invalid number/);
  assert.throws(() => G.parseStrictJson('{1:2}'), /expected string/);
  assert.throws(() => G.parseStrictJson('{"a" 1}'), /expected ':'/);
  assert.throws(() => G.parseStrictJson('{"a":1 "b":2}'), /expected ','/);
  assert.throws(() => G.parseStrictJson('[1 2]'), /expected ','/);
});

test('V11: SSRF and non-HTTPS URLs rejected before any DNS lookup or network call', async () => {
  let lookupCalls = 0;
  const spyLookup = async () => {
    lookupCalls += 1;
    return [{ address: '93.184.216.34' }];
  };

  const blockedUrls = [
    'http://mint.example',
    'ftp://mint.example',
    'https://127.0.0.1',
    'https://[::1]',
    'https://[::ffff:127.0.0.1]',
    'https://[2606:4700:4700::1111]',
    'https://mint.local',
    'https://mint.internal',
    'https://localhost',
    'https://sub.localhost',
    'https://mint.localdomain',
    'https://mint.home.arpa',
    'https://singlelabel',
    'https://user:pass@mint.example',
    'https://@mint.example',
    'https://mint.example?foo=1',
    'https://mint.example#frag',
    'https://mint..example',
    'https://bad_label.example',
    'https://mint.example\n',
    'not-a-url',
    '',
  ];

  for (const rawUrl of blockedUrls) {
    await assert.rejects(() => G.validateMintUrl(rawUrl, { lookup: spyLookup }), /rejected/);
  }
  assert.equal(lookupCalls, 0, 'blocked URLs must never trigger DNS lookup');

  // DNS answers containing private, loopback, CGNAT, link-local, or IPv4-mapped IPv6 MUST be rejected
  const blockedDnsTargets = [
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '100.127.255.254',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.254',
    '192.0.0.1',
    '192.0.2.1',
    '192.88.99.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '240.0.0.1',
    '::',
    '::1',
    '0:0:0:0:0:0:0:1',
    '::127.0.0.1',
    '::ffff:127.0.0.1',
    '0:0:0:0:0:ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:0:127.0.0.1',
    '64:ff9b::127.0.0.1',
    '64:ff9b:1::1',
    '100::1',
    '2001::1',
    '2001:db8::1',
    '2002:7f00:1::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'fe80::1%en0',
    'fec0::1',
    'ff02::1',
    'not-an-ip',
  ];

  for (const addr of blockedDnsTargets) {
    assert.equal(G.isForbiddenAddress(addr), true, `expected ${addr} to be forbidden`);
    await assert.rejects(
      () => G.validateMintUrl('https://mint.example', { lookup: async () => [{ address: addr }] }),
      /DNS target rejected/,
    );
  }

  // Mixed public + private DNS response must fail closed
  await assert.rejects(
    () =>
      G.validateMintUrl('https://mint.example', {
        lookup: async () => [{ address: '93.184.216.34' }, { address: '100.64.1.2' }],
      }),
    /DNS target rejected/,
  );

  // Empty DNS response fails closed
  await assert.rejects(
    () => G.validateMintUrl('https://mint.example', { lookup: async () => [] }),
    /DNS target rejected/,
  );

  // Genuine public IPv4 & IPv6 succeed and sort deterministically
  assert.equal(G.isForbiddenAddress('93.184.216.34'), false);
  assert.equal(G.isForbiddenAddress('1.1.1.1'), false);
  assert.equal(G.isForbiddenAddress('172.15.255.255'), false);
  assert.equal(G.isForbiddenAddress('172.32.0.1'), false);
  assert.equal(G.isForbiddenAddress('100.63.255.255'), false);
  assert.equal(G.isForbiddenAddress('100.128.0.1'), false);
  assert.equal(G.isForbiddenAddress('2606:4700:4700::1111'), false);

  const ok = await G.validateMintUrl('https://MINT.EXAMPLE.', {
    lookup: async () => [{ address: '93.184.216.34' }, { address: '2606:4700:4700::1111' }],
  });
  assert.equal(ok.hostname, 'mint.example');
  assert.deepEqual(ok.addresses, ['2606:4700:4700::1111', '93.184.216.34']);
});

test('V12: quarantine recovery hysteresis requires 5 consecutive passes to enter RECOVERING and 6th for HEALTHY', () => {
  const mint = makeMint({ state: 'QUARANTINED', healthy_streak: 0, failure_count: 3 });

  for (let i = 1; i <= 4; i++) {
    G.applyProbe(mint, { ok: true });
    assert.equal(mint.state, 'QUARANTINED', `probe ${i} must NOT recover early`);
    assert.equal(mint.healthy_streak, i);
    assert.equal(mint.failure_count, 0);
  }

  // Interrupted streak resets to 0 and keeps QUARANTINED
  G.applyProbe(mint, { ok: false });
  assert.equal(mint.state, 'QUARANTINED');
  assert.equal(mint.healthy_streak, 0);

  for (let i = 1; i <= 4; i++) {
    G.applyProbe(mint, { ok: true });
    assert.equal(mint.state, 'QUARANTINED');
  }

  // 5th consecutive pass -> RECOVERING
  G.applyProbe(mint, { ok: true });
  assert.equal(mint.state, 'RECOVERING');
  assert.equal(mint.healthy_streak, 5);

  // Failure during RECOVERING re-quarantines immediately
  G.applyProbe(mint, { ok: false });
  assert.equal(mint.state, 'QUARANTINED');
  assert.equal(mint.healthy_streak, 0);

  // Full 5 + 1 recovery to HEALTHY
  for (let i = 1; i <= 5; i++) G.applyProbe(mint, { ok: true });
  assert.equal(mint.state, 'RECOVERING');
  G.applyProbe(mint, { ok: true });
  assert.equal(mint.state, 'HEALTHY');
  assert.equal(mint.healthy_streak, 6);
});

// ============================================================================
// Additional Behavioral, Security, File I/O, Network & CLI Tests
// ============================================================================

test('FSM degradation: 1-2 ordinary failures -> DEGRADED, pass recovers to HEALTHY, 3rd -> QUARANTINED, TLS -> immediate QUARANTINED', () => {
  const mint = makeMint({ state: 'HEALTHY', failure_count: 0, healthy_streak: 5 });

  G.applyProbe(mint, { ok: false });
  assert.equal(mint.state, 'DEGRADED');
  assert.equal(mint.failure_count, 1);

  // Pass from DEGRADED recovers cleanly to HEALTHY
  G.applyProbe(mint, { ok: true });
  assert.equal(mint.state, 'HEALTHY');
  assert.equal(mint.failure_count, 0);

  // 3 consecutive failures -> QUARANTINED
  G.applyProbe(mint, { ok: true, info_ok: false });
  assert.equal(mint.state, 'DEGRADED');
  G.applyProbe(mint, { ok: true, keysets_ok: false });
  assert.equal(mint.state, 'DEGRADED');
  G.applyProbe(mint, { ok: false });
  assert.equal(mint.state, 'QUARANTINED');
  assert.equal(mint.failure_count, 3);

  // Immediate quarantine on TLS even if probe.ok was mis-set
  const tlsMint = makeMint({ state: 'HEALTHY', failure_count: 0 });
  G.applyProbe(tlsMint, { ok: true, error_class: 'TLS' });
  assert.equal(tlsMint.state, 'QUARANTINED');

  // Error classifier coverage
  assert.equal(G.classifyProbeError({ code: 'ENOTFOUND' }), 'NXDOMAIN');
  assert.equal(G.classifyProbeError({ code: 'EAI_AGAIN' }), 'NXDOMAIN');
  assert.equal(G.classifyProbeError({ message: 'DNS name does not exist' }), 'NXDOMAIN');
  assert.equal(G.classifyProbeError({ code: 'CERT_HAS_EXPIRED' }), 'TLS');
  assert.equal(G.classifyProbeError({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' }), 'TLS');
  assert.equal(G.classifyProbeError({ code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' }), 'TLS');
  assert.equal(G.classifyProbeError({ code: 'EPROTO' }), 'TLS');
  assert.equal(G.classifyProbeError({ code: 'ERR_TLS_HANDSHAKE_TIMEOUT' }), 'TLS');
  assert.equal(G.classifyProbeError({ code: 'ETIMEDOUT' }), 'TRANSIENT');
});

test('quoteDecision float boundaries, sweep failover, degraded ceiling, frozen keyset exclusion, and invalid inputs', () => {
  // Exact sweep threshold boundary: C_s=10 => T*=37
  const underT = G.quoteDecision({
    quoteSats: 400,
    config: { sweep_fee_sats: 10, max_mint_float_sats: 250_000, degraded_quote_ceiling_sats: 10_000 },
    mints: [
      makeMint({ id: 'm1', hot_float_sats: 36 }),
      makeMint({ id: 'm2', hot_float_sats: 0 }),
    ],
  });
  assert.equal(underT.status, 'ACCEPT');
  assert.deepEqual(underT.candidates, ['m1', 'm2']);

  // m1 at T*=37 fails over to m2 with DEGRADED_SINGLE_MINT warning
  const failoverT = G.quoteDecision({
    quoteSats: 400,
    config: { sweep_fee_sats: 10, max_mint_float_sats: 250_000, degraded_quote_ceiling_sats: 10_000 },
    mints: [
      makeMint({ id: 'm1', hot_float_sats: 37 }),
      makeMint({ id: 'm2', hot_float_sats: 0 }),
    ],
  });
  assert.equal(failoverT.status, 'ACCEPT');
  assert.equal(failoverT.routing_mode, 'DEGRADED_SINGLE_MINT');
  assert.deepEqual(failoverT.candidates, ['m2']);
  assert.deepEqual(failoverT.sweep_required_mints, ['m1']);
  assert.deepEqual(failoverT.warnings, ['DEGRADED_SINGLE_MINT']);

  // Both mints at T*=37 -> FORCE_SWEEP 503
  const bothSweep = G.quoteDecision({
    quoteSats: 400,
    config: { sweep_fee_sats: 10, max_mint_float_sats: 250_000 },
    mints: [
      makeMint({ id: 'm1', hot_float_sats: 37 }),
      makeMint({ id: 'm2', hot_float_sats: 40 }),
    ],
  });
  assert.equal(bothSweep.status, 'FORCE_SWEEP');
  assert.equal(bothSweep.http, 503);
  assert.equal(bothSweep.sweep_threshold_sats, '37');

  // C_s = 0 => T* = 0: hot_float_sats=0 still allowed; hot_float_sats=1 forces sweep
  const zeroFeeEmpty = G.quoteDecision({
    quoteSats: 400,
    config: { sweep_fee_sats: 0, max_mint_float_sats: 250_000 },
    mints: [makeMint({ id: 'm1', hot_float_sats: 0 }), makeMint({ id: 'm2', hot_float_sats: 0 })],
  });
  assert.equal(zeroFeeEmpty.status, 'ACCEPT');

  const zeroFeeNonEmpty = G.quoteDecision({
    quoteSats: 400,
    config: { sweep_fee_sats: 0, max_mint_float_sats: 250_000 },
    mints: [makeMint({ id: 'm1', hot_float_sats: 1 })],
  });
  assert.equal(zeroFeeNonEmpty.status, 'FORCE_SWEEP');

  // Single-mint degraded quote ceiling: 10000 accepted, 10001 rejected with 503
  const atCap = G.quoteDecision({
    quoteSats: 10_000,
    config: { sweep_fee_sats: 10, max_mint_float_sats: 250_000, degraded_quote_ceiling_sats: 10_000 },
    mints: [makeMint({ id: 'm1', hot_float_sats: 0 })],
  });
  assert.equal(atCap.status, 'ACCEPT');
  assert.deepEqual(atCap.warnings, ['DEGRADED_SINGLE_MINT']);

  const overCap = G.quoteDecision({
    quoteSats: 10_001,
    config: { sweep_fee_sats: 10, max_mint_float_sats: 250_000, degraded_quote_ceiling_sats: 10_000 },
    mints: [makeMint({ id: 'm1', hot_float_sats: 0 })],
  });
  assert.equal(overCap.status, 'DEGRADED_SINGLE_MINT_CAP');
  assert.equal(overCap.http, 503);

  // Exact max_mint_float_sats boundary: projected === max accepted, max+1 paused
  const exactMax = G.quoteDecision({
    quoteSats: 200,
    config: { sweep_fee_sats: 100_000, max_mint_float_sats: 250_000, degraded_quote_ceiling_sats: 10_000 },
    mints: [makeMint({ id: 'm1', hot_float_sats: 249_800 })],
  });
  assert.equal(exactMax.status, 'ACCEPT');

  // Failover when m1 hits FORCE_SWEEP_PAUSE and m2 is clean
  const pauseFailover = G.quoteDecision({
    quoteSats: 400,
    config: { sweep_fee_sats: 10, max_mint_float_sats: 250_000, degraded_quote_ceiling_sats: 10_000 },
    mints: [
      makeMint({ id: 'm1', hot_float_sats: 249_800 }),
      makeMint({ id: 'm2', hot_float_sats: 0 }),
    ],
  });
  assert.equal(pauseFailover.status, 'ACCEPT');
  assert.deepEqual(pauseFailover.candidates, ['m2']);
  assert.deepEqual(pauseFailover.paused_mints, ['m1']);

  // Frozen active keyset excluded from eligible quorum
  const frozenActive = G.quoteDecision({
    quoteSats: 400,
    mints: [makeMint({ id: 'm1', active_keyset_id: 'ks-bad', frozen_keyset_ids: ['ks-bad'] })],
  });
  assert.equal(frozenActive.status, 'FAIL_CLOSED_MAINTENANCE');

  // Invalid integer inputs rejected with 422
  for (const badQuote of [-1, -1n, 200.5, Number.NaN, Number.POSITIVE_INFINITY, -0, '400']) {
    const r = G.quoteDecision({ quoteSats: badQuote, mints: [makeMint()] });
    assert.equal(r.status, 'REJECT_INVALID_INTEGER');
    assert.equal(r.http, 422);
  }
  assert.equal(
    G.quoteDecision({ quoteSats: 400, mints: [makeMint()], config: { max_mint_float_sats: 0 } }).status,
    'REJECT_INVALID_INTEGER',
  );
  assert.equal(
    G.quoteDecision({ quoteSats: 400, mints: [makeMint()], config: { degraded_quote_ceiling_sats: 199 } }).status,
    'REJECT_INVALID_INTEGER',
  );
  assert.equal(
    G.quoteDecision({ quoteSats: 400, mints: [makeMint()], config: { sweep_fee_sats: -1 } }).status,
    'REJECT_INVALID_INTEGER',
  );
  assert.equal(
    G.quoteDecision({ quoteSats: 400, mints: [makeMint({ hot_float_sats: 1.5 })] }).status,
    'REJECT_INVALID_INTEGER',
  );
});

test('keyset deterministic selection, swap-drain limits, and non-12005 error handling', () => {
  const chosen = G.selectActiveSatKeyset([
    { id: 'ks-z', active: true, unit: 'sat', input_fee_ppk: 0 },
    { id: 'ks-a', active: true, unit: 'sat', input_fee_ppk: 100 },
    { id: 'ks-b', active: true, unit: 'sat', input_fee_ppk: 0 },
  ]);
  assert.equal(chosen?.id, 'ks-a');
  assert.equal(G.selectActiveSatKeyset('not-an-array'), null);

  const mint = makeMint({ active_keyset_id: 'ks-b', frozen_keyset_ids: [] });
  G.applyKeysetObservation(
    mint,
    [
      { id: 'ks-a', active: true, unit: 'sat', input_fee_ppk: 0 },
      { id: 'ks-b', active: true, unit: 'sat', input_fee_ppk: 0 },
    ],
    1_000,
    { swap_drain_ms: 5_000 },
  );
  // Deterministic switch ks-b -> ks-a freezes ks-b
  assert.equal(mint.active_keyset_id, 'ks-a');
  assert.deepEqual(mint.frozen_keyset_ids, ['ks-b']);

  const drainCfg = { max_swap_drain_proofs: 2 };
  assert.equal(G.recordProofDrain(mint, { keyset_id: 'ks-b' }, 6_000, drainCfg), true);
  assert.equal(G.recordProofDrain(mint, { keyset_id: 'ks-b' }, 6_000, drainCfg), true);
  // Cap reached (2/2)
  assert.equal(G.recordProofDrain(mint, { keyset_id: 'ks-b' }, 6_000, drainCfg), false);

  // Window expiry check
  mint.swap_drain_count = 0;
  assert.equal(G.allowProofDrain(mint, { keyset_id: 'ks-b' }, 6_001, drainCfg), false);

  // Non-12005 error does not freeze
  const otherErr = G.handleCashuError(mint, { code: 11001 }, 'ks-a', 2_000, { swap_drain_ms: 5_000 });
  assert.equal(otherErr.frozen, false);
  assert.equal(mint.active_keyset_id, 'ks-a');

  // Guard checks on invalid args
  assert.throws(() => G.applyKeysetObservation(mint, null as unknown as unknown[], 1, { swap_drain_ms: 1 }), TypeError);
  assert.throws(() => G.applyKeysetObservation(mint, [], -1, { swap_drain_ms: 1 }), RangeError);
  assert.throws(() => G.applyKeysetObservation(mint, [], 1, { swap_drain_ms: 0 }), RangeError);
  assert.throws(() => G.freezeOn12005(mint, '', 1, { swap_drain_ms: 1 }), TypeError);
  assert.throws(() => G.freezeOn12005(mint, 'ks-x', -1, { swap_drain_ms: 1 }), RangeError);
  assert.throws(() => G.freezeOn12005(mint, 'ks-x', 1, { swap_drain_ms: 0 }), RangeError);
});

test('fail-closed O_NOFOLLOW bounded file reads reject symlinks, directories, oversized files, invalid UTF-8, and bad JSON', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cashu-guard-io-'));
  try {
    const validPath = path.join(dir, 'state.json');
    const stateJson = JSON.stringify(makeState());
    fs.writeFileSync(validPath, stateJson, 'utf8');

    const parsed = G.readStrictJsonFile(validPath, { maxBytes: Buffer.byteLength(stateJson, 'utf8') });
    assert.equal(G.validateGuardState(parsed).version, 1);

    // Exact maxBytes - 1 fails closed
    assert.throws(
      () => G.readBoundedTextFile(validPath, { maxBytes: Buffer.byteLength(stateJson, 'utf8') - 1 }),
      /exceeds maxBytes/,
    );

    // Symlink fails closed with ELOOP (O_NOFOLLOW)
    const linkPath = path.join(dir, 'link.json');
    fs.symlinkSync(validPath, linkPath);
    assert.throws(() => G.readStrictJsonFile(linkPath), (err: NodeJS.ErrnoException) => err.code === 'ELOOP');

    // Directory fails closed
    assert.throws(() => G.readBoundedTextFile(dir), /not a regular file/);

    // Invalid UTF-8 bytes fail closed
    const badUtf8Path = path.join(dir, 'bad-utf8.json');
    fs.writeFileSync(badUtf8Path, Buffer.from([0x22, 0xed, 0xa0, 0x80, 0x22]));
    assert.throws(() => G.readBoundedTextFile(badUtf8Path), TypeError);

    // Duplicate key inside file fails closed
    const dupPath = path.join(dir, 'dup.json');
    fs.writeFileSync(dupPath, '{"a":1,"a":2}', 'utf8');
    assert.throws(() => G.readStrictJsonFile(dupPath), /duplicate key/);

    // Bad arguments
    assert.throws(() => G.readBoundedTextFile(''), TypeError);
    assert.throws(() => G.readBoundedTextFile('/tmp/a\0b'), TypeError);
    assert.throws(() => G.readBoundedTextFile(validPath, { maxBytes: 0 }), RangeError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fetchMintJson enforces DNS pinning, TLS SNI, redirect rejection, status 200, maxBytes cap, and strict JSON', async () => {
  const publicLookup = async () => [{ address: '93.184.216.34' }];

  const makeMockRequest = (
    statusCode: number,
    chunks: Buffer[],
    {
      captureOpts,
      triggerTimeout = false,
      emitReqError,
    }: { captureOpts?: Record<string, unknown>[]; triggerTimeout?: boolean; emitReqError?: Error } = {},
  ) => {
    return (opts: Record<string, unknown>, onRes: (res: EventEmitter & { statusCode?: number; resume: () => void; destroy: () => void }) => void) => {
      captureOpts?.push(opts);
      const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: (err?: Error) => void };
      req.destroy = (err?: Error) => {
        if (err) queueMicrotask(() => req.emit('error', err));
      };
      req.end = () => {
        // Exercise custom pinned lookup in both single and { all: true } modes
        const customLookup = opts.lookup as (h: string, o: unknown, cb: (e: null, a: unknown, f?: number) => void) => void;
        customLookup('mint.example', { all: true }, (_e, list) => {
          assert.deepEqual(list, [{ address: '93.184.216.34', family: 4 }]);
        });
        customLookup('mint.example', {}, (_e, addr, fam) => {
          assert.equal(addr, '93.184.216.34');
          assert.equal(fam, 4);
        });

        if (triggerTimeout) {
          queueMicrotask(() => req.emit('timeout'));
          return;
        }
        if (emitReqError) {
          queueMicrotask(() => req.emit('error', emitReqError));
          return;
        }

        const res = new EventEmitter() as EventEmitter & { statusCode?: number; resume: () => void; destroy: () => void };
        res.statusCode = statusCode;
        res.resume = () => {};
        res.destroy = () => {};
        queueMicrotask(() => {
          onRes(res);
          for (const c of chunks) {
            res.emit('data', c);
          }
          res.emit('end');
        });
      };
      return req;
    };
  };

  // Happy path with pinned IP and TLS SNI
  const captured: Record<string, unknown>[] = [];
  const data = await G.fetchMintJson('https://mint.example/cashu/', '/v1/keysets', {
    lookup: publicLookup,
    requestImpl: makeMockRequest(200, [Buffer.from('{"keysets":[{"id":"ks-1","active":true,"unit":"sat","input_fee_ppk":0}]}')], {
      captureOpts: captured,
    }),
  });
  assert.deepEqual(data, { keysets: [{ id: 'ks-1', active: true, unit: 'sat', input_fee_ppk: 0 }] });
  assert.equal(captured[0].servername, 'mint.example');
  assert.equal(captured[0].rejectUnauthorized, true);
  assert.equal(captured[0].autoSelectFamily, false);
  assert.equal(captured[0].path, '/cashu/v1/keysets');

  // 302 redirect rejected
  await assert.rejects(
    () => G.fetchMintJson('https://mint.example', '/v1/info', { lookup: publicLookup, requestImpl: makeMockRequest(302, []) }),
    /redirect forbidden/,
  );

  // 500 error rejected
  await assert.rejects(
    () => G.fetchMintJson('https://mint.example', '/v1/info', { lookup: publicLookup, requestImpl: makeMockRequest(500, []) }),
    /unexpected HTTP status 500/,
  );

  // Oversized response rejected
  await assert.rejects(
    () =>
      G.fetchMintJson('https://mint.example', '/v1/info', {
        lookup: publicLookup,
        maxBytes: 10,
        requestImpl: makeMockRequest(200, [Buffer.from('{"a":"0123456789abcdef"}')]),
      }),
    /exceeds maxBytes/,
  );

  // Float JSON payload rejected
  await assert.rejects(
    () =>
      G.fetchMintJson('https://mint.example', '/v1/info', {
        lookup: publicLookup,
        requestImpl: makeMockRequest(200, [Buffer.from('{"fee":1.5}')]),
      }),
    /floating-point number forbidden/,
  );

  // Timeout rejected with ETIMEDOUT
  await assert.rejects(
    () =>
      G.fetchMintJson('https://mint.example', '/v1/info', {
        lookup: publicLookup,
        requestImpl: makeMockRequest(200, [], { triggerTimeout: true }),
      }),
    /timed out/,
  );

  // Invalid endpoint path / timeout / maxBytes rejected
  await assert.rejects(() => G.fetchMintJson('https://mint.example', '//evil.example', { lookup: publicLookup }), /endpoint path rejected/);
  await assert.rejects(() => G.fetchMintJson('https://mint.example', 'v1/info', { lookup: publicLookup }), /endpoint path rejected/);
  await assert.rejects(() => G.fetchMintJson('https://mint.example', '/v1/info', { lookup: publicLookup, timeoutMs: 0 }), RangeError);
  await assert.rejects(() => G.fetchMintJson('https://mint.example', '/v1/info', { lookup: publicLookup, maxBytes: 0 }), RangeError);
});

test('validateGuardState enforces strict schema (additionalProperties: false, bounds, unique IDs, valid URLs)', () => {
  const valid = makeState();
  assert.equal(G.validateGuardState(valid), valid);

  assert.throws(() => G.validateGuardState(null), TypeError);
  assert.throws(() => G.validateGuardState({ ...valid, extra: 1 }), /keys do not match/);
  assert.throws(() => G.validateGuardState({ ...valid, version: 2 }), /version must be 1/);
  assert.throws(() => G.validateGuardState({ ...valid, sweep_fee_sats: -1 }), /sweep_fee_sats/);
  assert.throws(() => G.validateGuardState({ ...valid, max_mint_float_sats: 0 }), /max_mint_float_sats/);
  assert.throws(() => G.validateGuardState({ ...valid, degraded_quote_ceiling_sats: 199 }), /degraded_quote_ceiling_sats/);
  assert.throws(() => G.validateGuardState({ ...valid, swap_drain_ms: 0 }), /swap_drain_ms/);
  assert.throws(() => G.validateGuardState({ ...valid, max_swap_drain_proofs: 0 }), /max_swap_drain_proofs/);
  assert.throws(() => G.validateGuardState({ ...valid, mints: [] }), /non-empty array/);
  assert.throws(() => G.validateGuardState({ ...valid, mints: [null as unknown as MintState] }), TypeError);
  assert.throws(
    () => G.validateGuardState({ ...valid, mints: [{ ...valid.mints[0], rogue: true } as unknown as MintState] }),
    /mint entry keys/,
  );
  assert.throws(
    () => G.validateGuardState({ ...valid, mints: [makeMint({ id: 'dup' }), makeMint({ id: 'dup' })] }),
    /duplicate mint id/,
  );
  assert.throws(
    () => G.validateGuardState({ ...valid, mints: [makeMint({ id: '' })] }),
    /mint\.id/,
  );
  assert.throws(
    () => G.validateGuardState({ ...valid, mints: [makeMint({ url: 'http://mint.example' })] }),
    /mint URL rejected/,
  );
  assert.throws(
    () => G.validateGuardState({ ...valid, mints: [makeMint({ state: 'UNKNOWN' as MintState['state'] })] }),
    /invalid mint state/,
  );
  assert.throws(
    () => G.validateGuardState({ ...valid, mints: [makeMint({ hot_float_sats: -1 })] }),
    /hot_float_sats/,
  );
  assert.throws(
    () => G.validateGuardState({ ...valid, mints: [makeMint({ active_keyset_id: '' })] }),
    /active_keyset_id/,
  );
  assert.throws(
    () => G.validateGuardState({ ...valid, mints: [makeMint({ frozen_keyset_ids: ['ks-1', 'ks-1'] })] }),
    /frozen_keyset_ids/,
  );
  assert.throws(
    () => G.validateGuardState({ ...valid, mints: [makeMint({ frozen_keyset_ids: 'bad' as unknown as string[] })] }),
    /frozen_keyset_ids/,
  );
  assert.throws(
    () => G.validateGuardState({ ...valid, mints: [makeMint({ swap_drain_until_ms: -1 })] }),
    /swap_drain_until_ms/,
  );
  assert.throws(
    () => G.validateGuardState({ ...valid, mints: [makeMint({ swap_drain_count: -1 })] }),
    /swap_drain_count/,
  );
  assert.throws(
    () => G.validateGuardState({ ...valid, mints: [makeMint({ failure_count: -1 })] }),
    /failure_count/,
  );
  assert.throws(
    () => G.validateGuardState({ ...valid, mints: [makeMint({ healthy_streak: -1 })] }),
    /healthy_streak/,
  );
});

test('CLI interface (in-process & subprocess) evaluates thresholds, state files, quotes, and URLs cleanly', async () => {
  const help = await G.runCli(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Usage:/);

  const sweep = await G.runCli(['sweep-threshold', '10']);
  assert.equal(sweep.code, 0);
  assert.deepEqual(JSON.parse(sweep.stdout), { sweep_fee_sats: '10', sweep_threshold_sats: '37' });

  const badSweep = await G.runCli(['sweep-threshold', '10.5']);
  assert.equal(badSweep.code, 2);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cashu-guard-cli-'));
  try {
    const stateFile = path.join(dir, 'guard-state.json');
    fs.writeFileSync(stateFile, JSON.stringify(makeState()), 'utf8');

    const val = await G.runCli(['validate-state', stateFile]);
    assert.equal(val.code, 0);
    assert.deepEqual(JSON.parse(val.stdout), { ok: true, version: 1, mint_count: 2 });

    const quoteOk = await G.runCli(['quote', stateFile, '400']);
    assert.equal(quoteOk.code, 0);
    assert.equal(JSON.parse(quoteOk.stdout).status, 'ACCEPT');

    const quoteLow = await G.runCli(['quote', stateFile, '199']);
    assert.equal(quoteLow.code, 1);
    assert.equal(JSON.parse(quoteLow.stdout).status, 'REJECT_LOW_INVOICE');

    const quoteBadArg = await G.runCli(['quote', stateFile, '200.0']);
    assert.equal(quoteBadArg.code, 2);

    const urlOk = await G.runCli(['validate-url', 'https://mint.example'], {
      lookup: async () => [{ address: '93.184.216.34' }],
    });
    assert.equal(urlOk.code, 0);
    assert.equal(JSON.parse(urlOk.stdout).hostname, 'mint.example');

    const unknownCmd = await G.runCli(['unknown']);
    assert.equal(unknownCmd.code, 2);

    // Real subprocess execution check (verifies #!/usr/bin/env node & zero external deps)
    const { stdout } = await execFileAsync(process.execPath, [SCRIPT_PATH, 'sweep-threshold', '4'], {
      cwd: REPO_ROOT,
    });
    assert.deepEqual(JSON.parse(stdout), { sweep_fee_sats: '4', sweep_threshold_sats: '15' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Astra W3-125 Closures (P1-1, P1-3, P2) & Optional Multi-Mint Quorum Mode
// ============================================================================

test('W3-125 P1-1: quoteSats < 200 always returns deterministic 422 REJECT_LOW_INVOICE before maintenance 503', () => {
  // Astra W3-125 exact PoC: 199n with empty mints must return 422, never retryable 503
  const poc = G.quoteDecision({
    quoteSats: 199n,
    mints: [],
    config: {
      sweep_fee_sats: 10n,
      max_mint_float_sats: 250_000n,
      degraded_quote_ceiling_sats: 10_000n,
    },
  });
  assert.equal(poc.status, 'REJECT_LOW_INVOICE');
  assert.equal(poc.http, 422);

  // All <200n values with quarantined/empty mints and strict quorum flag still fail 422
  for (const quoteSats of [0, 0n, 1n, 199]) {
    const res = G.quoteDecision({
      quoteSats,
      mints: [makeMint({ state: 'QUARANTINED' })],
      config: { require_multi_mint_quorum: true },
    });
    assert.equal(res.status, 'REJECT_LOW_INVOICE');
    assert.equal(res.http, 422);
  }

  // Exact 200n boundary with empty mints proceeds to 503 FAIL_CLOSED_MAINTENANCE
  const atFloor = G.quoteDecision({ quoteSats: 200n, mints: [] });
  assert.equal(atFloor.status, 'FAIL_CLOSED_MAINTENANCE');
  assert.equal(atFloor.http, 503);
});

test('W3-125 optional require_multi_mint_quorum strict flag defaults to W3-115 degraded single-mint and enforces >=2 when enabled', () => {
  const oneMint = [
    makeMint({
      id: 'm1',
      state: 'HEALTHY',
      active_keyset_id: 'k1',
      frozen_keyset_ids: [],
      hot_float_sats: 0,
    }),
  ];

  // Default W3-115 behavior allows DEGRADED_SINGLE_MINT up to degraded_quote_ceiling_sats
  const defaultRes = G.quoteDecision({
    quoteSats: 200n,
    mints: oneMint,
    config: { degraded_quote_ceiling_sats: 10_000n },
  });
  assert.equal(defaultRes.status, 'ACCEPT');
  assert.equal(defaultRes.http, 200);
  assert.equal(defaultRes.routing_mode, 'DEGRADED_SINGLE_MINT');

  // Strict quorum mode rejects single-mint candidate with 503 FAIL_CLOSED_NO_QUORUM
  const strictSingle = G.quoteDecision({
    quoteSats: 200n,
    mints: oneMint,
    config: { degraded_quote_ceiling_sats: 10_000n, require_multi_mint_quorum: true },
  });
  assert.equal(strictSingle.status, 'FAIL_CLOSED_NO_QUORUM');
  assert.equal(strictSingle.http, 503);
  assert.equal(strictSingle.routing_mode, 'FAIL_CLOSED_NO_QUORUM');
  assert.deepEqual(strictSingle.candidates, []);

  // Strict quorum mode also fails closed if 1 of 2 mints requires sweep/pause leaving < 2 candidates
  const strictSweepDegraded = G.quoteDecision({
    quoteSats: 400n,
    mints: [
      makeMint({ id: 'm1', hot_float_sats: 37 }),
      makeMint({ id: 'm2', hot_float_sats: 0 }),
    ],
    config: { sweep_fee_sats: 10n, require_multi_mint_quorum: true },
  });
  assert.equal(strictSweepDegraded.status, 'FAIL_CLOSED_NO_QUORUM');
  assert.equal(strictSweepDegraded.http, 503);
  assert.deepEqual(strictSweepDegraded.sweep_required_mints, ['m1']);

  // Strict quorum mode accepts when >= 2 eligible clean mints remain
  const strictTwo = G.quoteDecision({
    quoteSats: 200n,
    mints: [
      makeMint({ id: 'm1', hot_float_sats: 0 }),
      makeMint({ id: 'm2', hot_float_sats: 0 }),
    ],
    config: { require_multi_mint_quorum: true },
  });
  assert.equal(strictTwo.status, 'ACCEPT');
  assert.equal(strictTwo.http, 200);
  assert.equal(strictTwo.routing_mode, 'NORMAL');
  assert.deepEqual(strictTwo.candidates, ['m1', 'm2']);

  // Non-boolean require_multi_mint_quorum fails closed with 422
  const badFlag = G.quoteDecision({
    quoteSats: 400n,
    mints: oneMint,
    config: { require_multi_mint_quorum: 'true' as unknown as boolean },
  });
  assert.equal(badFlag.status, 'REJECT_INVALID_CONFIG');
  assert.equal(badFlag.http, 422);
});

test('W3-125 P1-3: exported parseStrictJson enforces UTF-8 maxBytes cap before parsing', async () => {
  // Astra W3-125 exact 16 MiB string PoC (16,777,218 bytes with quotes)
  const hugeText = `"${'a'.repeat(16_777_216)}"`;
  assert.throws(() => G.parseStrictJson(hugeText), RangeError);
  assert.throws(() => G.parseStrictJson(hugeText, { maxBytes: G.MAX_JSON_FILE_BYTES_CAP }), RangeError);

  // Exact DEFAULT_MAX_JSON_BYTES (1 MiB) boundary
  const exactDefault = `"${'a'.repeat(G.DEFAULT_MAX_JSON_BYTES - 2)}"`;
  assert.equal((G.parseStrictJson(exactDefault) as string).length, G.DEFAULT_MAX_JSON_BYTES - 2);
  const overDefault = `"${'a'.repeat(G.DEFAULT_MAX_JSON_BYTES - 1)}"`;
  assert.throws(() => G.parseStrictJson(overDefault), /exceeds maxBytes limit/);

  // Multi-byte UTF-8 boundary: '"😀"' has string length 4, UTF-8 byte length 6
  assert.throws(() => G.parseStrictJson('"😀"', { maxBytes: 5 }), /exceeds maxBytes limit/);
  assert.equal(G.parseStrictJson('"😀"', { maxBytes: 6 }), '😀');

  // Invalid maxBytes bounds fail closed
  for (const badMax of [0, -1, 1.5, G.MAX_JSON_FILE_BYTES_CAP + 1]) {
    assert.throws(() => G.parseStrictJson('{}', { maxBytes: badMax }), RangeError);
  }

  // fetchMintJson propagates custom maxBytes (> 1 MiB, <= 16 MiB) into parseStrictJson
  const bigPayload = `{"s":"${'b'.repeat(G.DEFAULT_MAX_JSON_BYTES + 32)}"}`;
  const bigParsed = (await G.fetchMintJson('https://mint.example', '/v1/info', {
    lookup: async () => [{ address: '93.184.216.34' }],
    maxBytes: G.DEFAULT_MAX_JSON_BYTES + 100,
    requestImpl: (_opts, onRes) => {
      const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
      req.destroy = () => {};
      req.end = () => {
        const res = new EventEmitter() as EventEmitter & { statusCode?: number; resume: () => void; destroy: () => void };
        res.statusCode = 200;
        res.resume = () => {};
        res.destroy = () => {};
        queueMicrotask(() => {
          onRes(res);
          res.emit('data', Buffer.from(bigPayload));
          res.emit('end');
        });
      };
      return req;
    },
  })) as { s: string };
  assert.equal(bigParsed.s.length, G.DEFAULT_MAX_JSON_BYTES + 32);
});

test('W3-125 P2: validateGuardState rejects active keyset inside frozen_keyset_ids and swap_drain_count > max_swap_drain_proofs', () => {
  const base = makeState();

  // active_keyset_id present inside frozen_keyset_ids MUST fail
  assert.throws(
    () =>
      G.validateGuardState({
        ...base,
        mints: [makeMint({ active_keyset_id: 'ks-a', frozen_keyset_ids: ['ks-a'] })],
      }),
    /active_keyset_id must not appear in mint\.frozen_keyset_ids/,
  );
  assert.throws(
    () =>
      G.validateGuardState({
        ...base,
        mints: [makeMint({ active_keyset_id: 'ks-a', frozen_keyset_ids: ['ks-old', 'ks-a'] })],
      }),
    /active_keyset_id must not appear in mint\.frozen_keyset_ids/,
  );

  // null active_keyset_id with non-empty frozen_keyset_ids remains valid
  const nulled = G.validateGuardState({
    ...base,
    mints: [makeMint({ active_keyset_id: null, frozen_keyset_ids: ['ks-old'] })],
  });
  assert.equal(nulled.mints?.[0].active_keyset_id, null);

  // swap_drain_count === max_swap_drain_proofs allowed; max_swap_drain_proofs + 1 MUST fail
  const atCap = G.validateGuardState({
    ...base,
    max_swap_drain_proofs: 50,
    mints: [makeMint({ swap_drain_count: 50 })],
  });
  assert.equal(atCap.mints?.[0].swap_drain_count, 50);

  assert.throws(
    () =>
      G.validateGuardState({
        ...base,
        max_swap_drain_proofs: 50,
        mints: [makeMint({ swap_drain_count: 51 })],
      }),
    /swap_drain_count must not exceed max_swap_drain_proofs/,
  );

  // Optional require_multi_mint_quorum schema validation
  assert.equal(G.validateGuardState({ ...base, require_multi_mint_quorum: true }).require_multi_mint_quorum, true);
  assert.equal(G.validateGuardState({ ...base, require_multi_mint_quorum: false }).require_multi_mint_quorum, false);
  assert.throws(
    () => G.validateGuardState({ ...base, require_multi_mint_quorum: 'yes' as unknown as boolean }),
    /require_multi_mint_quorum must be a boolean/,
  );

  // Missing required key even when optional key keeps Object.keys().length === 7 MUST fail
  const { mints: _dropped, ...withoutMints } = base;
  assert.throws(
    () => G.validateGuardState({ ...withoutMints, require_multi_mint_quorum: true }),
    /guard state keys do not match schema/,
  );
});
