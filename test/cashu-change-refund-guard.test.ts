import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
// @ts-expect-error Node stdlib ESM script without standalone .d.ts
import * as guardModule from '../scripts/cashu-change-refund-guard.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'cashu-change-refund-guard.mjs');

interface ProofInput {
  mint: string;
  unit: string;
  keyset_id: string;
  amount: string;
  secret: string;
  Y: string;
  C?: string;
}

interface KeysetMeta {
  mint: string;
  unit: string;
  active: boolean;
  frozen?: boolean;
  input_fee_ppk: string;
}

interface GuardErrorLike extends Error {
  code: string;
  httpStatus: number;
  details: Record<string, unknown>;
}

interface GuardResult {
  reservation_id: string;
  mint: string;
  unit: string;
  keyset_ids: string[];
  amount_sats: string;
  fee_sats: string;
  net_credited_sats: string;
  actual_cost_sats: string;
  charged_sats: string;
  overage_sats: string;
  change_sats: string;
  change_header: string | null;
  status: string;
  kind: string;
}

interface VerifiedChange {
  version: number;
  reservation_id: string;
  mint: string;
  unit: string;
  keyset_ids: string[];
  amount_sats: bigint;
  kind: 'change' | 'refund';
  Y: string[];
}

interface SpentYStoreInstance {
  filePath: string;
  lockPath: string;
  staleLockTtlMs: number;
  read: () => { records: Record<string, { reservation_id: string; status: string; result?: Record<string, unknown> }> };
  withLock: <T>(callback: () => T) => T;
  reserve: (ys: string[], reservationId: string) => void;
  settle: (ys: string[], reservationId: string, result: Record<string, unknown>) => void;
}

interface GuardApi {
  MAX_PROOFS: number;
  SAT_UNIT: string;
  CASHU_ERR_KEYSET_INACTIVE: string;
  MIN_HMAC_SECRET_BYTES: number;
  DEFAULT_STALE_LOCK_TTL_MS: number;
  DEFAULT_MAX_JSON_BYTES: number;
  MAX_JSON_BYTES_CAP: number;
  DEFAULT_MAX_HEADER_BYTES: number;
  MAX_JSON_DEPTH: number;
  GuardError: new (code: string, httpStatus: number, details?: Record<string, unknown>) => GuardErrorLike;
  SpentYStore: new (
    filePath: string,
    opts?: {
      maxStoreBytes?: number;
      maxLockAttempts?: number;
      lockWaitMs?: number;
      staleLockTtlMs?: number;
    },
  ) => SpentYStoreInstance;
  canonicalJson: (value: unknown, opts?: { maxDepth?: number }) => string;
  parseStrictJson: (
    text: string,
    opts?: { maxBytes?: number; maxDepth?: number; allowSafeIntegers?: boolean },
  ) => unknown;
  encodeXCashu: (proofs: unknown[]) => string;
  decodeXCashu: (
    headerValue: string,
    opts?: { maxHeaderBytes?: number; maxBytes?: number; maxDepth?: number },
  ) => ProofInput[];
  parseSats: (value: unknown, field?: string) => bigint;
  isPowerOfTwo: (value: bigint) => boolean;
  computeInputFeeSats: (feePpkSum: bigint) => bigint;
  validateProofs: (input: {
    proofs: unknown;
    keysets: Record<string, KeysetMeta>;
    frozenKeysetIds?: string[] | Set<string>;
    strictNut00?: boolean;
    verifyY: (secret: string) => string;
  }) => {
    mint: string;
    unit: string;
    keysetIds: string[];
    ys: string[];
    amountSum: bigint;
    feePpkSum: bigint;
    feeSats: bigint;
    netCreditedSats: bigint;
  };
  makeChangeHeader: (input: {
    reservationId: string;
    amountSats: bigint | string;
    kind: string;
    ys: string[];
    mint: string;
    unit: string;
    keysetIds: string[];
    hmacSecret?: string | Buffer;
  }) => string;
  verifyChangeHeader: (
    headerValue: string,
    opts?: {
      hmacSecret?: string | Buffer;
      expectedMint?: string;
      expectedUnit?: string;
      expectedKeysetIds?: string[] | Set<string>;
      store?: SpentYStoreInstance;
      maxHeaderBytes?: number;
      maxBytes?: number;
    },
  ) => VerifiedChange;
  tokenCost: (
    result: Record<string, unknown>,
    pricing: Record<string, unknown>,
  ) => bigint;
  guardRequest: (input: {
    xCashuHeader: string;
    requiredQuoteSats: string | bigint;
    keysets: Record<string, KeysetMeta>;
    frozenKeysetIds?: string[] | Set<string>;
    store: SpentYStoreInstance;
    verifyY: (secret: string) => string;
    strictNut00?: boolean;
    mintAction?: (proofs: ProofInput[]) => Promise<unknown> | unknown;
    upstream: () => Promise<Record<string, unknown>> | Record<string, unknown>;
    pricing: Record<string, unknown>;
    hmacSecret?: string | Buffer;
    maxHeaderBytes?: number;
    maxBytes?: number;
    maxDepth?: number;
  }) => Promise<GuardResult>;
  runCli: (argv: string[], env?: Record<string, string | undefined>) => Promise<{ code: number; stdout: string }>;
}

const G = guardModule as unknown as GuardApi;

const DEFAULT_MINT = 'https://mint-alpha.example';
const SECOND_MINT = 'https://mint-beta.example';
const TEST_HMAC_SECRET = 'test-change-voucher-hmac-secret-32b';
const ALT_HMAC_SECRET = 'other-change-voucher-hmac-secret-32';

const DEFAULT_PRICING = {
  cached_input_sats_per_token: '1',
  uncached_input_sats_per_token: '2',
  output_sats_per_token: '5',
};

const acceptMintAction = async () => ({ ok: true });

function sha256Prefix12(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 12);
}

// Fixed NUT-00 test fixture table mapping secrets to 33-byte compressed point hex strings.
// Tests intentionally use a deterministic fixture table rather than misrepresenting SHA-256 as hash_to_curve.
const NUT00_FIXTURE_MAP = new Map<string, string>();
for (let idx = 0; idx < 96; idx += 1) {
  const secret = `nut00-fixture-secret-${String(idx).padStart(3, '0')}`;
  const prefix = idx % 2 === 0 ? '02' : '03';
  const yHex = `${prefix}${idx.toString(16).padStart(64, 'a')}`;
  NUT00_FIXTURE_MAP.set(secret, yHex);
}

function fixtureVerifyY(secret: string): string {
  const y = NUT00_FIXTURE_MAP.get(secret);
  if (!y) {
    throw new Error('fixture secret not found');
  }
  return y;
}

function makeFixtureProof(
  index: number,
  overrides: Partial<ProofInput> = {},
): ProofInput {
  const secret = `nut00-fixture-secret-${String(index).padStart(3, '0')}`;
  const Y = NUT00_FIXTURE_MAP.get(secret)!;
  return {
    mint: DEFAULT_MINT,
    unit: 'sat',
    keyset_id: 'ks-active-0',
    amount: '64',
    secret,
    Y,
    ...overrides,
  };
}

function makeKeysets(overrides: Record<string, KeysetMeta> = {}): Record<string, KeysetMeta> {
  return {
    'ks-active-0': {
      mint: DEFAULT_MINT,
      unit: 'sat',
      active: true,
      input_fee_ppk: '0',
    },
    'ks-active-1': {
      mint: DEFAULT_MINT,
      unit: 'sat',
      active: true,
      input_fee_ppk: '0',
    },
    'ks-ppk-1': {
      mint: DEFAULT_MINT,
      unit: 'sat',
      active: true,
      input_fee_ppk: '1',
    },
    'ks-ppk-1000': {
      mint: DEFAULT_MINT,
      unit: 'sat',
      active: true,
      input_fee_ppk: '1000',
    },
    'ks-ppk-1001': {
      mint: DEFAULT_MINT,
      unit: 'sat',
      active: true,
      input_fee_ppk: '1001',
    },
    'ks-inactive': {
      mint: DEFAULT_MINT,
      unit: 'sat',
      active: false,
      input_fee_ppk: '0',
    },
    'ks-frozen': {
      mint: DEFAULT_MINT,
      unit: 'sat',
      active: true,
      frozen: true,
      input_fee_ppk: '0',
    },
    'ks-beta': {
      mint: SECOND_MINT,
      unit: 'sat',
      active: true,
      input_fee_ppk: '0',
    },
    ...overrides,
  };
}

function withTempStore<T>(
  fn: (store: SpentYStoreInstance, dir: string) => Promise<T> | T,
  storeOpts?: { maxStoreBytes?: number; maxLockAttempts?: number; lockWaitMs?: number; staleLockTtlMs?: number },
): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cashu-nut24-test-'));
  const storePath = path.join(dir, 'spent-y.json');
  const store = new G.SpentYStore(storePath, storeOpts);
  return Promise.resolve()
    .then(() => fn(store, dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function assertGuardError(
  err: unknown,
  expectedCode: string,
  expectedStatus: number,
): GuardErrorLike {
  assert.ok(err instanceof G.GuardError, `expected GuardError, got ${String(err)}`);
  const ge = err as GuardErrorLike;
  assert.equal(ge.code, expectedCode);
  assert.equal(ge.httpStatus, expectedStatus);
  return ge;
}

async function getGuaranteedDeadPid(): Promise<number> {
  const { stdout } = await execFileAsync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
    cwd: REPO_ROOT,
  });
  const pid = Number(stdout.trim());
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  return pid;
}

// ============================================================================
// Astra Deterministic Test Vectors V01 - V10
// ============================================================================

test('V01: exact pay (amount=100 via NUT-00 [64,32,4], fee=0, quote=100, actual_cost=100) settles with net=100, change=0', async () => {
  await withTempStore(async (store) => {
    const proofs = [
      makeFixtureProof(1, { amount: '64', keyset_id: 'ks-active-0' }),
      makeFixtureProof(2, { amount: '32', keyset_id: 'ks-active-0' }),
      makeFixtureProof(3, { amount: '4', keyset_id: 'ks-active-0' }),
    ];
    const header = G.encodeXCashu(proofs);

    const res = await G.guardRequest({
      xCashuHeader: header,
      requiredQuoteSats: '100',
      keysets: makeKeysets(),
      store,
      verifyY: fixtureVerifyY,
      mintAction: acceptMintAction,
      hmacSecret: TEST_HMAC_SECRET,
      upstream: async () => ({
        status: 200,
        cached_input_tokens: '10', // 10 * 1 = 10
        uncached_input_tokens: '20', // 20 * 2 = 40
        output_tokens: '10', // 10 * 5 = 50 => total = 100
      }),
      pricing: DEFAULT_PRICING,
    });

    assert.equal(res.status, 'settled');
    assert.equal(res.kind, 'change');
    assert.equal(res.mint, DEFAULT_MINT);
    assert.equal(res.unit, 'sat');
    assert.deepEqual(res.keyset_ids, ['ks-active-0']);
    assert.equal(res.amount_sats, '100');
    assert.equal(res.fee_sats, '0');
    assert.equal(res.net_credited_sats, '100');
    assert.equal(res.actual_cost_sats, '100');
    assert.equal(res.charged_sats, '100');
    assert.equal(res.overage_sats, '0');
    assert.equal(res.change_sats, '0');
    assert.equal(BigInt(res.charged_sats) + BigInt(res.change_sats), BigInt(res.net_credited_sats));
    assert.ok(typeof res.change_header === 'string');

    const verified = G.verifyChangeHeader(res.change_header!, {
      hmacSecret: TEST_HMAC_SECRET,
      expectedMint: DEFAULT_MINT,
      expectedUnit: 'sat',
      expectedKeysetIds: ['ks-active-0'],
      store,
    });
    assert.equal(verified.version, 1);
    assert.equal(verified.reservation_id, res.reservation_id);
    assert.equal(verified.mint, DEFAULT_MINT);
    assert.equal(verified.unit, 'sat');
    assert.deepEqual(verified.keyset_ids, ['ks-active-0']);
    assert.equal(verified.amount_sats, 0n);
    assert.equal(verified.kind, 'change');
    assert.deepEqual(verified.Y, proofs.map((p) => p.Y).sort());

    const persisted = store.read();
    for (const proof of proofs) {
      assert.equal(persisted.records[proof.Y].status, 'settled');
      assert.equal(persisted.records[proof.Y].reservation_id, res.reservation_id);
    }
  });
});

test('V02: overpay (amount=150 via NUT-00 [128,16,4,2], fee=0, quote=100, actual_cost=120) conserves sats with net=150, change=30', async () => {
  await withTempStore(async (store) => {
    const proofs = [
      makeFixtureProof(4, { amount: '128', keyset_id: 'ks-active-0' }),
      makeFixtureProof(5, { amount: '16', keyset_id: 'ks-active-1' }),
      makeFixtureProof(6, { amount: '4', keyset_id: 'ks-active-0' }),
      makeFixtureProof(7, { amount: '2', keyset_id: 'ks-active-1' }),
    ];
    const header = G.encodeXCashu(proofs);

    const res = await G.guardRequest({
      xCashuHeader: header,
      requiredQuoteSats: '100',
      keysets: makeKeysets(),
      store,
      verifyY: fixtureVerifyY,
      mintAction: acceptMintAction,
      hmacSecret: TEST_HMAC_SECRET,
      upstream: async () => ({
        status: 200,
        cached_input_tokens: '20', // 20
        uncached_input_tokens: '25', // 50
        output_tokens: '10', // 50 => total 120
      }),
      pricing: DEFAULT_PRICING,
    });

    assert.equal(res.status, 'settled');
    assert.equal(res.net_credited_sats, '150');
    assert.equal(res.actual_cost_sats, '120');
    assert.equal(res.charged_sats, '120');
    assert.equal(res.overage_sats, '0');
    assert.equal(res.change_sats, '30');
    assert.deepEqual(res.keyset_ids, ['ks-active-0', 'ks-active-1']);
    assert.equal(BigInt(res.net_credited_sats), BigInt(res.charged_sats) + BigInt(res.change_sats));

    const verified = G.verifyChangeHeader(res.change_header!, {
      hmacSecret: TEST_HMAC_SECRET,
      expectedMint: DEFAULT_MINT,
      expectedUnit: 'sat',
      expectedKeysetIds: ['ks-active-0', 'ks-active-1'],
    });
    assert.equal(verified.amount_sats, 30n);
    assert.equal(verified.kind, 'change');
    assert.deepEqual(verified.keyset_ids, ['ks-active-0', 'ks-active-1']);
    assert.deepEqual(verified.Y, proofs.map((p) => p.Y).sort());
  });
});

test('V03: NUT-02 ppk ceiling boundaries (amount=1001, ppk=1, 1000, 1001) and HTTP 402 shortfall without consuming proofs', async () => {
  await withTempStore(async (store) => {
    const keysets = makeKeysets();

    // Explicit strictNut00:false opt-out solely to exercise 1-proof 1001 sat ppk ceiling arithmetic.
    // Subcase 1: ppk = 1 => fee = ceil(1/1000) = 1, net = 1000 >= quote 1000
    const p1 = makeFixtureProof(8, { amount: '1001', keyset_id: 'ks-ppk-1' });
    const r1 = await G.guardRequest({
      xCashuHeader: G.encodeXCashu([p1]),
      requiredQuoteSats: '1000',
      keysets,
      store,
      verifyY: fixtureVerifyY,
      strictNut00: false,
      mintAction: acceptMintAction,
      hmacSecret: TEST_HMAC_SECRET,
      upstream: async () => ({ status: 200, output_tokens: '10' }),
      pricing: { cached_input_sats_per_token: '0', uncached_input_sats_per_token: '0', output_sats_per_token: '100' },
    });
    assert.equal(r1.fee_sats, '1');
    assert.equal(r1.net_credited_sats, '1000');
    assert.equal(r1.change_sats, '0');
    assert.equal(r1.status, 'settled');

    // Subcase 2: ppk = 1000 => fee = ceil(1000/1000) = 1, net = 1000 >= quote 1000
    const p2 = makeFixtureProof(9, { amount: '1001', keyset_id: 'ks-ppk-1000' });
    const r2 = await G.guardRequest({
      xCashuHeader: G.encodeXCashu([p2]),
      requiredQuoteSats: '1000',
      keysets,
      store,
      verifyY: fixtureVerifyY,
      strictNut00: false,
      mintAction: acceptMintAction,
      hmacSecret: TEST_HMAC_SECRET,
      upstream: async () => ({ status: 200, output_tokens: '5' }),
      pricing: { cached_input_sats_per_token: '0', uncached_input_sats_per_token: '0', output_sats_per_token: '100' },
    });
    assert.equal(r2.fee_sats, '1');
    assert.equal(r2.net_credited_sats, '1000');
    assert.equal(r2.actual_cost_sats, '500');
    assert.equal(r2.change_sats, '500');

    // Subcase 3: ppk = 1001 => fee = ceil(1001/1000) = 2, net = 999 < quote 1000 => HTTP 402, shortfall=1, proofs_consumed=false
    const p3 = makeFixtureProof(10, { amount: '1001', keyset_id: 'ks-ppk-1001' });
    let mintCalled = false;
    let upstreamCalled = false;
    await assert.rejects(
      () =>
        G.guardRequest({
          xCashuHeader: G.encodeXCashu([p3]),
          requiredQuoteSats: '1000',
          keysets,
          store,
          verifyY: fixtureVerifyY,
          strictNut00: false,
          mintAction: async () => {
            mintCalled = true;
            return { ok: true };
          },
          hmacSecret: TEST_HMAC_SECRET,
          upstream: async () => {
            upstreamCalled = true;
            return { status: 200, output_tokens: '1' };
          },
          pricing: DEFAULT_PRICING,
        }),
      (err: unknown) => {
        const ge = assertGuardError(err, 'INSUFFICIENT_CREDIT', 402);
        assert.equal(ge.details.required_quote_sats, '1000');
        assert.equal(ge.details.net_credited_sats, '999');
        assert.equal(ge.details.shortfall_sats, '1');
        assert.equal(ge.details.proofs_consumed, false);
        return true;
      },
    );
    assert.equal(mintCalled, false, 'mintAction must not run on insufficient credit');
    assert.equal(upstreamCalled, false, 'upstream must not run on insufficient credit');
    assert.equal(Object.hasOwn(store.read().records, p3.Y), false, 'proof Y must not be recorded in SpentYStore');
  });
});

test('V04: duplicate Y inside a single X-Cashu header fails closed with HTTP 400 DUPLICATE_Y and zero raw Y echo (P1-5)', async () => {
  await withTempStore(async (store) => {
    const p = makeFixtureProof(11, { amount: '64' });
    const keysets = makeKeysets();
    const header = G.encodeXCashu([p, { ...p }]);
    const expectedPrefix = sha256Prefix12(p.Y);

    // Direct validateProofs must reject duplicate Y before any accounting or store reservation
    assert.throws(
      () => G.validateProofs({ proofs: [p, { ...p }], keysets, verifyY: fixtureVerifyY }),
      (err: unknown) => {
        const ge = assertGuardError(err, 'DUPLICATE_Y', 400);
        assert.equal(ge.details.Y, undefined, 'raw Y must never echo in GuardError.details');
        assert.equal(ge.details.y_hash_prefix, expectedPrefix);
        assert.ok(!JSON.stringify(ge.details).includes(p.Y), 'serialized details must not contain raw Y');
        return true;
      },
    );

    // Even when requiredQuoteSats exceeds duplicated sum, duplicate Y must fail 400 before 402
    await assert.rejects(
      () =>
        G.guardRequest({
          xCashuHeader: header,
          requiredQuoteSats: '500',
          keysets,
          store,
          verifyY: fixtureVerifyY,
          mintAction: acceptMintAction,
          hmacSecret: TEST_HMAC_SECRET,
          upstream: async () => ({ status: 200, output_tokens: '1' }),
          pricing: DEFAULT_PRICING,
        }),
      (err: unknown) => {
        const ge = assertGuardError(err, 'DUPLICATE_Y', 400);
        assert.equal(ge.details.Y, undefined);
        assert.equal(ge.details.y_hash_prefix, expectedPrefix);
        assert.ok(!JSON.stringify(ge.details).includes(p.Y));
        return true;
      },
    );
    assert.deepEqual(store.read().records, {});
  });
});

test('V05: two concurrent requests using the same accepted Y allow exactly one and reject the second with HTTP 409 REPLAY_Y (zero raw Y echo)', async () => {
  await withTempStore(async (store, dir) => {
    const p = makeFixtureProof(12, { amount: '64' });
    const header = G.encodeXCashu([p]);
    const keysets = makeKeysets();
    const expectedPrefix = sha256Prefix12(p.Y);

    let releaseMint!: () => void;
    const mintGate = new Promise<void>((resolve) => {
      releaseMint = resolve;
    });

    const req1 = G.guardRequest({
      xCashuHeader: header,
      requiredQuoteSats: '64',
      keysets,
      store,
      verifyY: fixtureVerifyY,
      mintAction: async () => {
        await mintGate;
        return { ok: true };
      },
      hmacSecret: TEST_HMAC_SECRET,
      upstream: async () => ({ status: 200, output_tokens: '10' }),
      pricing: DEFAULT_PRICING,
    });

    // While req1 is in-flight after reservation, req2 attempts the same Y concurrently
    const req2 = G.guardRequest({
      xCashuHeader: header,
      requiredQuoteSats: '64',
      keysets,
      store,
      verifyY: fixtureVerifyY,
      mintAction: acceptMintAction,
      hmacSecret: TEST_HMAC_SECRET,
      upstream: async () => ({ status: 200, output_tokens: '10' }),
      pricing: DEFAULT_PRICING,
    });

    releaseMint();
    const outcomes = await Promise.allSettled([req1, req2]);
    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter((o) => o.status === 'rejected');

    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    const replayErr = assertGuardError((rejected[0] as PromiseRejectedResult).reason, 'REPLAY_Y', 409);
    assert.equal(replayErr.details.Y, undefined, 'REPLAY_Y must never echo raw Y');
    assert.equal(replayErr.details.y_hash_prefix, expectedPrefix);
    assert.equal(replayErr.details.status, 'reserved');
    assert.ok(!JSON.stringify(replayErr.details).includes(p.Y));

    // Subsequent replay after settlement also rejects with HTTP 409 REPLAY_Y and status=settled
    await assert.rejects(
      () =>
        G.guardRequest({
          xCashuHeader: header,
          requiredQuoteSats: '64',
          keysets,
          store,
          verifyY: fixtureVerifyY,
          mintAction: acceptMintAction,
          hmacSecret: TEST_HMAC_SECRET,
          upstream: async () => ({ status: 200, output_tokens: '10' }),
          pricing: DEFAULT_PRICING,
        }),
      (err: unknown) => {
        const ge = assertGuardError(err, 'REPLAY_Y', 409);
        assert.equal(ge.details.Y, undefined);
        assert.equal(ge.details.y_hash_prefix, expectedPrefix);
        assert.equal(ge.details.status, 'settled');
        return true;
      },
    );

    // Cross-process concurrency verification on the same SpentYStore file
    const mpStorePath = path.join(dir, 'mp-spent-y.json');
    const pMp = makeFixtureProof(13, { amount: '64' });
    const mpHeader = G.encodeXCashu([pMp]);
    const workerCode = `
      import { guardRequest, SpentYStore, GuardError } from ${JSON.stringify(new URL('../scripts/cashu-change-refund-guard.mjs', import.meta.url).href)};
      const store = new SpentYStore(${JSON.stringify(mpStorePath)});
      const keysets = { 'ks-active-0': { mint: ${JSON.stringify(DEFAULT_MINT)}, unit: 'sat', active: true, input_fee_ppk: '0' } };
      try {
        const r = await guardRequest({
          xCashuHeader: ${JSON.stringify(mpHeader)},
          requiredQuoteSats: '64',
          keysets,
          store,
          verifyY: () => ${JSON.stringify(pMp.Y)},
          mintAction: async () => {
            await new Promise((res) => setTimeout(res, 25));
            return { ok: true };
          },
          hmacSecret: ${JSON.stringify(TEST_HMAC_SECRET)},
          upstream: async () => ({ status: 200, output_tokens: '10' }),
          pricing: { cached_input_sats_per_token: '1', uncached_input_sats_per_token: '2', output_sats_per_token: '5' },
        });
        process.stdout.write(JSON.stringify({ ok: true, status: r.status }));
      } catch (e) {
        const code = e instanceof GuardError ? e.code : 'ERR';
        const httpStatus = e instanceof GuardError ? e.httpStatus : 500;
        process.stdout.write(JSON.stringify({ ok: false, code, httpStatus }));
      }
    `;
    const [childA, childB] = await Promise.all([
      execFileAsync(process.execPath, ['--input-type=module', '-e', workerCode], { cwd: REPO_ROOT }),
      execFileAsync(process.execPath, ['--input-type=module', '-e', workerCode], { cwd: REPO_ROOT }),
    ]);
    const resA = JSON.parse(childA.stdout) as { ok: boolean; code?: string; httpStatus?: number; status?: string };
    const resB = JSON.parse(childB.stdout) as { ok: boolean; code?: string; httpStatus?: number; status?: string };
    const successes = [resA, resB].filter((r) => r.ok);
    const failures = [resA, resB].filter((r) => !r.ok);
    assert.equal(successes.length, 1, 'exactly one OS process must win reservation');
    assert.equal(failures.length, 1, 'exactly one OS process must fail replay');
    assert.equal(failures[0].code, 'REPLAY_Y');
    assert.equal(failures[0].httpStatus, 409);
  });
});

test('V06: inactive or frozen keyset proof is rejected with HTTP 400 error code 12005', async () => {
  await withTempStore(async (store) => {
    const keysets = makeKeysets();

    // Case A: keyset active=false
    const pInactive = makeFixtureProof(14, { keyset_id: 'ks-inactive', amount: '64' });
    await assert.rejects(
      () =>
        G.guardRequest({
          xCashuHeader: G.encodeXCashu([pInactive]),
          requiredQuoteSats: '64',
          keysets,
          store,
          verifyY: fixtureVerifyY,
          mintAction: acceptMintAction,
          hmacSecret: TEST_HMAC_SECRET,
          upstream: async () => ({ status: 200, output_tokens: '1' }),
          pricing: DEFAULT_PRICING,
        }),
      (err: unknown) => {
        const ge = assertGuardError(err, '12005', 400);
        assert.equal(ge.details.keyset_id, 'ks-inactive');
        return true;
      },
    );

    // Case B: keyset marked frozen=true in metadata
    const pFrozenMeta = makeFixtureProof(15, { keyset_id: 'ks-frozen', amount: '64' });
    await assert.rejects(
      () =>
        G.guardRequest({
          xCashuHeader: G.encodeXCashu([pFrozenMeta]),
          requiredQuoteSats: '64',
          keysets,
          store,
          verifyY: fixtureVerifyY,
          mintAction: acceptMintAction,
          hmacSecret: TEST_HMAC_SECRET,
          upstream: async () => ({ status: 200, output_tokens: '1' }),
          pricing: DEFAULT_PRICING,
        }),
      (err: unknown) => {
        const ge = assertGuardError(err, '12005', 400);
        assert.equal(ge.details.keyset_id, 'ks-frozen');
        return true;
      },
    );

    // Case C: keyset listed in frozenKeysetIds even if stale metadata still reports active=true
    const pFrozenList = makeFixtureProof(16, { keyset_id: 'ks-active-0', amount: '64' });
    await assert.rejects(
      () =>
        G.guardRequest({
          xCashuHeader: G.encodeXCashu([pFrozenList]),
          requiredQuoteSats: '64',
          keysets,
          frozenKeysetIds: ['ks-active-0'],
          store,
          verifyY: fixtureVerifyY,
          mintAction: acceptMintAction,
          hmacSecret: TEST_HMAC_SECRET,
          upstream: async () => ({ status: 200, output_tokens: '1' }),
          pricing: DEFAULT_PRICING,
        }),
      (err: unknown) => {
        const ge = assertGuardError(err, '12005', 400);
        assert.equal(ge.details.keyset_id, 'ks-active-0');
        return true;
      },
    );

    assert.deepEqual(store.read().records, {});
  });
});

test('V07: mixed mints or mixed units reject with HTTP 400 MIXED_MINT_OR_UNIT; homogeneous non-sat rejects UNIT_MUST_BE_SAT', async () => {
  await withTempStore(async (store) => {
    const keysets = makeKeysets();

    // Subcase A: two different mints
    const pMintA = makeFixtureProof(17, { mint: DEFAULT_MINT, keyset_id: 'ks-active-0' });
    const pMintB = makeFixtureProof(18, { mint: SECOND_MINT, keyset_id: 'ks-beta' });
    await assert.rejects(
      () =>
        G.guardRequest({
          xCashuHeader: G.encodeXCashu([pMintA, pMintB]),
          requiredQuoteSats: '64',
          keysets,
          store,
          verifyY: fixtureVerifyY,
          mintAction: acceptMintAction,
          hmacSecret: TEST_HMAC_SECRET,
          upstream: async () => ({ status: 200, output_tokens: '1' }),
          pricing: DEFAULT_PRICING,
        }),
      (err: unknown) => {
        assertGuardError(err, 'MIXED_MINT_OR_UNIT', 400);
        return true;
      },
    );

    // Subcase B1: sat followed by usd
    const pSat = makeFixtureProof(19, { unit: 'sat' });
    const pUsd = makeFixtureProof(20, { unit: 'usd' });
    await assert.rejects(
      () =>
        G.guardRequest({
          xCashuHeader: G.encodeXCashu([pSat, pUsd]),
          requiredQuoteSats: '64',
          keysets,
          store,
          verifyY: fixtureVerifyY,
          mintAction: acceptMintAction,
          hmacSecret: TEST_HMAC_SECRET,
          upstream: async () => ({ status: 200, output_tokens: '1' }),
          pricing: DEFAULT_PRICING,
        }),
      (err: unknown) => {
        assertGuardError(err, 'MIXED_MINT_OR_UNIT', 400);
        return true;
      },
    );

    // Subcase B2: usd followed by sat (order-independent MIXED_MINT_OR_UNIT)
    await assert.rejects(
      () =>
        G.guardRequest({
          xCashuHeader: G.encodeXCashu([pUsd, pSat]),
          requiredQuoteSats: '64',
          keysets,
          store,
          verifyY: fixtureVerifyY,
          mintAction: acceptMintAction,
          hmacSecret: TEST_HMAC_SECRET,
          upstream: async () => ({ status: 200, output_tokens: '1' }),
          pricing: DEFAULT_PRICING,
        }),
      (err: unknown) => {
        assertGuardError(err, 'MIXED_MINT_OR_UNIT', 400);
        return true;
      },
    );

    // Homogeneous non-sat unit rejects with UNIT_MUST_BE_SAT
    await assert.rejects(
      () =>
        G.guardRequest({
          xCashuHeader: G.encodeXCashu([pUsd]),
          requiredQuoteSats: '64',
          keysets,
          store,
          verifyY: fixtureVerifyY,
          mintAction: acceptMintAction,
          hmacSecret: TEST_HMAC_SECRET,
          upstream: async () => ({ status: 200, output_tokens: '1' }),
          pricing: DEFAULT_PRICING,
        }),
      (err: unknown) => {
        assertGuardError(err, 'UNIT_MUST_BE_SAT', 400);
        return true;
      },
    );
  });
});

test('V08: 64 proofs accepted at exact cap, 65 proofs rejected with HTTP 400 MAX_PROOFS_EXCEEDED', async () => {
  await withTempStore(async (store) => {
    const keysets = makeKeysets();

    // Exact boundary: 64 proofs succeed
    const proofs64 = Array.from({ length: 64 }, (_, idx) => makeFixtureProof(idx, { amount: '2' }));
    const okRes = await G.guardRequest({
      xCashuHeader: G.encodeXCashu(proofs64),
      requiredQuoteSats: '128',
      keysets,
      store,
      verifyY: fixtureVerifyY,
      mintAction: acceptMintAction,
      hmacSecret: TEST_HMAC_SECRET,
      upstream: async () => ({ status: 200, output_tokens: '10' }),
      pricing: DEFAULT_PRICING,
    });
    assert.equal(okRes.status, 'settled');
    assert.equal(okRes.net_credited_sats, '128');
    assert.equal(okRes.actual_cost_sats, '50');
    assert.equal(okRes.charged_sats, '50');
    assert.equal(okRes.overage_sats, '0');
    assert.equal(okRes.change_sats, '78');

    // Over boundary: 65 proofs rejected with HTTP 400 MAX_PROOFS_EXCEEDED
    const proofs65 = Array.from({ length: 65 }, (_, idx) => makeFixtureProof(idx, { amount: '2' }));
    await assert.rejects(
      () =>
        G.guardRequest({
          xCashuHeader: G.encodeXCashu(proofs65),
          requiredQuoteSats: '100',
          keysets,
          store,
          verifyY: fixtureVerifyY,
          mintAction: acceptMintAction,
          hmacSecret: TEST_HMAC_SECRET,
          upstream: async () => ({ status: 200, output_tokens: '1' }),
          pricing: DEFAULT_PRICING,
        }),
      (err: unknown) => {
        const ge = assertGuardError(err, 'MAX_PROOFS_EXCEEDED', 400);
        assert.equal(ge.details.max_proofs, 64);
        assert.equal(ge.details.received, 65);
        return true;
      },
    );
  });
});

test('V09: upstream HTTP 500 or zero output_tokens or thrown error refunds 100% of net_credited_sats', async () => {
  await withTempStore(async (store) => {
    const keysets = makeKeysets();

    // Subcase A: HTTP 500 with output_tokens="0" (amount=256 via power-of-two)
    const p1 = makeFixtureProof(21, { amount: '256' });
    const r500 = await G.guardRequest({
      xCashuHeader: G.encodeXCashu([p1]),
      requiredQuoteSats: '100',
      keysets,
      store,
      verifyY: fixtureVerifyY,
      mintAction: acceptMintAction,
      hmacSecret: TEST_HMAC_SECRET,
      upstream: async () => ({ status: 500, output_tokens: '0' }),
      pricing: DEFAULT_PRICING,
    });
    assert.equal(r500.status, 'refunded');
    assert.equal(r500.kind, 'refund');
    assert.equal(r500.net_credited_sats, '256');
    assert.equal(r500.actual_cost_sats, '0');
    assert.equal(r500.charged_sats, '0');
    assert.equal(r500.overage_sats, '0');
    assert.equal(r500.change_sats, '256');
    const v500 = G.verifyChangeHeader(r500.change_header!, {
      hmacSecret: TEST_HMAC_SECRET,
      expectedMint: DEFAULT_MINT,
      expectedUnit: 'sat',
    });
    assert.equal(v500.kind, 'refund');
    assert.equal(v500.amount_sats, 256n);
    assert.equal(store.read().records[p1.Y].status, 'refunded');

    // Subcase B: HTTP 503 even if output_tokens > 0 -> full refund
    const p2 = makeFixtureProof(22, { amount: '256' });
    const r503 = await G.guardRequest({
      xCashuHeader: G.encodeXCashu([p2]),
      requiredQuoteSats: '100',
      keysets,
      store,
      verifyY: fixtureVerifyY,
      mintAction: acceptMintAction,
      hmacSecret: TEST_HMAC_SECRET,
      upstream: async () => ({ status: 503, output_tokens: '5' }),
      pricing: DEFAULT_PRICING,
    });
    assert.equal(r503.status, 'refunded');
    assert.equal(r503.actual_cost_sats, '0');
    assert.equal(r503.charged_sats, '0');
    assert.equal(r503.change_sats, '256');

    // Subcase C: HTTP 200 with output_tokens="0" -> full refund
    const p3 = makeFixtureProof(23, { amount: '256' });
    const rZeroOut = await G.guardRequest({
      xCashuHeader: G.encodeXCashu([p3]),
      requiredQuoteSats: '100',
      keysets,
      store,
      verifyY: fixtureVerifyY,
      mintAction: acceptMintAction,
      hmacSecret: TEST_HMAC_SECRET,
      upstream: async () => ({ status: 200, cached_input_tokens: '50', output_tokens: '0' }),
      pricing: DEFAULT_PRICING,
    });
    assert.equal(rZeroOut.status, 'refunded');
    assert.equal(rZeroOut.actual_cost_sats, '0');
    assert.equal(rZeroOut.charged_sats, '0');
    assert.equal(rZeroOut.change_sats, '256');

    // Subcase D: upstream throws network timeout after mintAction succeeded -> full refund
    const p4 = makeFixtureProof(24, { amount: '256' });
    const rThrow = await G.guardRequest({
      xCashuHeader: G.encodeXCashu([p4]),
      requiredQuoteSats: '100',
      keysets,
      store,
      verifyY: fixtureVerifyY,
      mintAction: acceptMintAction,
      hmacSecret: TEST_HMAC_SECRET,
      upstream: async () => {
        throw new Error('upstream gateway timeout');
      },
      pricing: DEFAULT_PRICING,
    });
    assert.equal(rThrow.status, 'refunded');
    assert.equal(rThrow.actual_cost_sats, '0');
    assert.equal(rThrow.charged_sats, '0');
    assert.equal(rThrow.change_sats, '256');
  });
});

test('V10: strict JSON rejects duplicate keys (raw & unicode-escaped) and numeric/float JSON values', async () => {
  await withTempStore(async (store) => {
    const p = makeFixtureProof(25, { amount: '64' });
    const keysets = makeKeysets();

    // Subcase A1: literal duplicate "amount" key inside X-Cashu header
    const dupRawJson = `[{"Y":"${p.Y}","amount":"64","amount":"128","keyset_id":"ks-active-0","mint":"${DEFAULT_MINT}","secret":"${p.secret}","unit":"sat"}]`;
    const dupHeader = Buffer.from(dupRawJson, 'utf8').toString('base64url');
    await assert.rejects(
      () =>
        G.guardRequest({
          xCashuHeader: dupHeader,
          requiredQuoteSats: '64',
          keysets,
          store,
          verifyY: fixtureVerifyY,
          mintAction: acceptMintAction,
          hmacSecret: TEST_HMAC_SECRET,
          upstream: async () => ({ status: 200, output_tokens: '1' }),
          pricing: DEFAULT_PRICING,
        }),
      (err: unknown) => {
        assertGuardError(err, 'DUPLICATE_JSON_KEY', 400);
        return true;
      },
    );

    // Subcase A2: unicode-escaped duplicate "\u0061mount" key
    const dupEscJson = `[{"Y":"${p.Y}","amount":"64","\\u0061mount":"128","keyset_id":"ks-active-0","mint":"${DEFAULT_MINT}","secret":"${p.secret}","unit":"sat"}]`;
    const dupEscHeader = Buffer.from(dupEscJson, 'utf8').toString('base64url');
    await assert.rejects(
      () =>
        G.guardRequest({
          xCashuHeader: dupEscHeader,
          requiredQuoteSats: '64',
          keysets,
          store,
          verifyY: fixtureVerifyY,
          mintAction: acceptMintAction,
          hmacSecret: TEST_HMAC_SECRET,
          upstream: async () => ({ status: 200, output_tokens: '1' }),
          pricing: DEFAULT_PRICING,
        }),
      (err: unknown) => {
        assertGuardError(err, 'DUPLICATE_JSON_KEY', 400);
        return true;
      },
    );

    // Subcase B1: float "amount":1.0 inside X-Cashu header
    const floatJson = `[{"Y":"${p.Y}","amount":1.0,"keyset_id":"ks-active-0","mint":"${DEFAULT_MINT}","secret":"${p.secret}","unit":"sat"}]`;
    const floatHeader = Buffer.from(floatJson, 'utf8').toString('base64url');
    await assert.rejects(
      () =>
        G.guardRequest({
          xCashuHeader: floatHeader,
          requiredQuoteSats: '64',
          keysets,
          store,
          verifyY: fixtureVerifyY,
          mintAction: acceptMintAction,
          hmacSecret: TEST_HMAC_SECRET,
          upstream: async () => ({ status: 200, output_tokens: '1' }),
          pricing: DEFAULT_PRICING,
        }),
      (err: unknown) => {
        assertGuardError(err, 'FLOAT_OR_NUMERIC_JSON_FORBIDDEN', 400);
        return true;
      },
    );

    // Subcase B2: raw integer "amount":64 also forbidden in NUT-24 X-Cashu JSON
    const intJson = `[{"Y":"${p.Y}","amount":64,"keyset_id":"ks-active-0","mint":"${DEFAULT_MINT}","secret":"${p.secret}","unit":"sat"}]`;
    const intHeader = Buffer.from(intJson, 'utf8').toString('base64url');
    await assert.rejects(
      () =>
        G.guardRequest({
          xCashuHeader: intHeader,
          requiredQuoteSats: '64',
          keysets,
          store,
          verifyY: fixtureVerifyY,
          mintAction: acceptMintAction,
          hmacSecret: TEST_HMAC_SECRET,
          upstream: async () => ({ status: 200, output_tokens: '1' }),
          pricing: DEFAULT_PRICING,
        }),
      (err: unknown) => {
        assertGuardError(err, 'FLOAT_OR_NUMERIC_JSON_FORBIDDEN', 400);
        return true;
      },
    );
  });
});

// ============================================================================
// Astra W3-223 Financial-Critical Closures (P0-1, P1-1..P1-7, P2-1..P2-2)
// ============================================================================

test('W3-223 P0-1: guardRequest fails closed with 500 CONFIG_INVALID when mintAction is omitted or non-function', async () => {
  await withTempStore(async (store) => {
    const p = makeFixtureProof(26, { amount: '64' });
    const header = G.encodeXCashu([p]);
    const keysets = makeKeysets();

    for (const badMintAction of [undefined, null, 'noop', 42, {}]) {
      let upstreamCalled = false;
      await assert.rejects(
        () =>
          G.guardRequest({
            xCashuHeader: header,
            requiredQuoteSats: '64',
            keysets,
            store,
            verifyY: fixtureVerifyY,
            mintAction: badMintAction as unknown as (proofs: ProofInput[]) => Promise<unknown>,
            hmacSecret: TEST_HMAC_SECRET,
            upstream: async () => {
              upstreamCalled = true;
              return { status: 200, output_tokens: '1' };
            },
            pricing: DEFAULT_PRICING,
          }),
        (err: unknown) => {
          const ge = assertGuardError(err, 'CONFIG_INVALID', 500);
          assert.equal(ge.details.field, 'mintAction');
          return true;
        },
      );
      assert.equal(upstreamCalled, false, 'upstream must never run when mintAction is missing');
    }

    assert.deepEqual(store.read().records, {}, 'omitted mintAction must fail before reserving any proofs');
  });
});

test('W3-223 P1-1 & P1-2: structured mintAction refusals and thrown GuardError always fail closed with uniform 502 MINT_SETTLEMENT_FAILED', async () => {
  await withTempStore(async (store) => {
    const keysets = makeKeysets();
    const sentinelSecret = 'SUPER-SECRET-MINT-TOKEN-DO-NOT-LEAK';

    const refusalCases: Array<{ label: string; action: () => Promise<unknown> | unknown }> = [
      { label: 'ok:false', action: async () => ({ ok: false }) },
      { label: 'ok:false with error', action: async () => ({ ok: false, reason: 'double spent' }) },
      { label: 'boolean false', action: async () => false },
      { label: 'null', action: async () => null },
      { label: 'undefined (no-op)', action: async () => {} },
      { label: 'empty object', action: async () => ({}) },
      { label: 'error payload without ok', action: async () => ({ error: 'mint busy' }) },
      { label: 'settled:true with ok:false', action: async () => ({ settled: true, ok: false }) },
      { label: 'ok:true with error', action: async () => ({ ok: true, error: 'partial reject' }) },
      { label: 'ok:true with rejected:true', action: async () => ({ ok: true, rejected: true }) },
      { label: 'primitive true', action: async () => true },
      { label: 'primitive string', action: async () => 'ok' },
      {
        label: 'throws GuardError 400',
        action: async () => {
          throw new G.GuardError('CUSTOM_MINT_ERR', 400, { leaked: sentinelSecret });
        },
      },
      {
        label: 'throws GuardError 402',
        action: async () => {
          throw new G.GuardError('INSUFFICIENT_CREDIT', 402, { leaked: sentinelSecret });
        },
      },
      {
        label: 'throws plain Error',
        action: async () => {
          throw new Error(`mint failure ${sentinelSecret}`);
        },
      },
    ];

    let idx = 40;
    for (const tc of refusalCases) {
      const p = makeFixtureProof(idx, { amount: '64' });
      idx += 1;
      let upstreamCalled = false;
      await assert.rejects(
        () =>
          G.guardRequest({
            xCashuHeader: G.encodeXCashu([p]),
            requiredQuoteSats: '64',
            keysets,
            store,
            verifyY: fixtureVerifyY,
            mintAction: tc.action,
            hmacSecret: TEST_HMAC_SECRET,
            upstream: async () => {
              upstreamCalled = true;
              return { status: 200, output_tokens: '10' };
            },
            pricing: DEFAULT_PRICING,
          }),
        (err: unknown) => {
          const ge = assertGuardError(err, 'MINT_SETTLEMENT_FAILED', 502);
          assert.deepEqual(ge.details, {}, `case ${tc.label} must not pass through inner details`);
          const serialized = JSON.stringify({ message: ge.message, code: ge.code, details: ge.details });
          assert.ok(!serialized.includes(sentinelSecret), `case ${tc.label} echoed secret`);
          return true;
        },
        `expected 502 MINT_SETTLEMENT_FAILED for ${tc.label}`,
      );
      assert.equal(upstreamCalled, false, `case ${tc.label} must not call upstream`);
      assert.equal(store.read().records[p.Y].status, 'mint_failed', `case ${tc.label} must record mint_failed`);
    }

    // Accepted structured receipt variant: { settled: true } without ok:false
    const pAccepted = makeFixtureProof(idx, { amount: '64' });
    const okRes = await G.guardRequest({
      xCashuHeader: G.encodeXCashu([pAccepted]),
      requiredQuoteSats: '64',
      keysets,
      store,
      verifyY: fixtureVerifyY,
      mintAction: async () => ({ settled: true, tx_id: 'mint-receipt-01' }),
      hmacSecret: TEST_HMAC_SECRET,
      upstream: async () => ({ status: 200, output_tokens: '10' }),
      pricing: DEFAULT_PRICING,
    });
    assert.equal(okRes.status, 'settled');
    assert.equal(okRes.change_sats, '14');
  });
});

test('W3-223 P1-3: HMAC secret >= 32 UTF-8 bytes is strictly required with zero unkeyed SHA-256 fallback', async () => {
  await withTempStore(async (store) => {
    const resId = 'a'.repeat(64);
    const ys = ['02' + '1'.repeat(64)];
    const p = makeFixtureProof(58, { amount: '64' });
    const keysets = makeKeysets();

    assert.equal(G.MIN_HMAC_SECRET_BYTES, 32);

    // Every invalid/short secret MUST fail closed with 500 HMAC_SECRET_REQUIRED
    const badSecrets: unknown[] = [
      undefined,
      null,
      '',
      'short-secret',
      'a'.repeat(31),
      Buffer.alloc(31, 0x41),
      '\u00e9'.repeat(15), // 30 UTF-8 bytes
      12345678901234567890,
      {},
    ];

    for (const badSecret of badSecrets) {
      assert.throws(
        () =>
          G.makeChangeHeader({
            reservationId: resId,
            amountSats: 10n,
            kind: 'change',
            ys,
            mint: DEFAULT_MINT,
            unit: 'sat',
            keysetIds: ['ks-active-0'],
            hmacSecret: badSecret as string | Buffer | undefined,
          }),
        (err: unknown) => {
          const ge = assertGuardError(err, 'HMAC_SECRET_REQUIRED', 500);
          assert.equal(ge.details.min_bytes, 32);
          return true;
        },
      );

      assert.throws(
        () =>
          G.verifyChangeHeader('dummy.header', {
            hmacSecret: badSecret as string | Buffer | undefined,
            expectedMint: DEFAULT_MINT,
            expectedUnit: 'sat',
          }),
        (err: unknown) => {
          assertGuardError(err, 'HMAC_SECRET_REQUIRED', 500);
          return true;
        },
      );

      await assert.rejects(
        () =>
          G.guardRequest({
            xCashuHeader: G.encodeXCashu([p]),
            requiredQuoteSats: '64',
            keysets,
            store,
            verifyY: fixtureVerifyY,
            mintAction: acceptMintAction,
            hmacSecret: badSecret as string | Buffer | undefined,
            upstream: async () => ({ status: 200, output_tokens: '1' }),
            pricing: DEFAULT_PRICING,
          }),
        (err: unknown) => {
          assertGuardError(err, 'HMAC_SECRET_REQUIRED', 500);
          return true;
        },
      );
    }

    assert.deepEqual(store.read().records, {}, 'missing/short hmacSecret must fail before reserving proofs');

    // Forged unkeyed SHA-256 header MUST be rejected (no unkeyed fallback!)
    const forgedPayload = {
      Y: ys,
      amount_sats: '999999',
      keyset_ids: ['ks-active-0'],
      kind: 'refund',
      mint: DEFAULT_MINT,
      reservation_id: resId,
      unit: 'sat',
      version: 1,
    };
    const forgedBody = Buffer.from(G.canonicalJson(forgedPayload), 'utf8').toString('base64url');
    const unkeyedDigest = crypto.createHash('sha256').update(forgedBody, 'utf8').digest('hex');
    const forgedHeader = `${forgedBody}.${unkeyedDigest}`;

    assert.throws(
      () =>
        G.verifyChangeHeader(forgedHeader, {
          expectedMint: DEFAULT_MINT,
          expectedUnit: 'sat',
        }),
      (err: unknown) => {
        assertGuardError(err, 'HMAC_SECRET_REQUIRED', 500);
        return true;
      },
    );
    assert.throws(
      () =>
        G.verifyChangeHeader(forgedHeader, {
          hmacSecret: TEST_HMAC_SECRET,
          expectedMint: DEFAULT_MINT,
          expectedUnit: 'sat',
        }),
      (err: unknown) => {
        assertGuardError(err, 'INVALID_CHANGE_DIGEST', 400);
        return true;
      },
    );

    // Exact 32-byte boundary secrets (ASCII string, Buffer, and 16x2-byte UTF-8 string) all succeed
    for (const validSecret of ['a'.repeat(32), Buffer.alloc(32, 0x5a), '\u00e9'.repeat(16)]) {
      const hdr = G.makeChangeHeader({
        reservationId: resId,
        amountSats: 25n,
        kind: 'change',
        ys,
        mint: DEFAULT_MINT,
        unit: 'sat',
        keysetIds: ['ks-active-0'],
        hmacSecret: validSecret,
      });
      const verified = G.verifyChangeHeader(hdr, {
        hmacSecret: validSecret,
        expectedMint: DEFAULT_MINT,
        expectedUnit: 'sat',
      });
      assert.equal(verified.amount_sats, 25n);
    }
  });
});

test('W3-223 P1-4: actualCost > netCreditedSats after delivered output caps charged cost and NEVER issues a free refund', async () => {
  await withTempStore(async (store) => {
    const keysets = makeKeysets();

    // Case 1: Substantial overage (net=256, actualCost=500 -> charged=256, overage=244, change=0, change_header=null)
    const p1 = makeFixtureProof(59, { amount: '256' });
    const rOver = await G.guardRequest({
      xCashuHeader: G.encodeXCashu([p1]),
      requiredQuoteSats: '100',
      keysets,
      store,
      verifyY: fixtureVerifyY,
      mintAction: acceptMintAction,
      hmacSecret: TEST_HMAC_SECRET,
      upstream: async () => ({ status: 200, output_tokens: '100' }), // 100 * 5 = 500 > 256
      pricing: DEFAULT_PRICING,
    });
    assert.equal(rOver.status, 'settled', 'overage after delivered output must settle, never refund');
    assert.equal(rOver.kind, 'capped');
    assert.equal(rOver.net_credited_sats, '256');
    assert.equal(rOver.actual_cost_sats, '500', 'actual_cost_sats must NOT be reset to 0');
    assert.equal(rOver.charged_sats, '256');
    assert.equal(rOver.overage_sats, '244');
    assert.equal(rOver.change_sats, '0');
    assert.equal(rOver.change_header, null, 'must NOT issue a change/refund voucher on overage');
    assert.equal(BigInt(rOver.charged_sats) + BigInt(rOver.change_sats), BigInt(rOver.net_credited_sats));
    assert.equal(BigInt(rOver.charged_sats) + BigInt(rOver.overage_sats), BigInt(rOver.actual_cost_sats));

    const persisted = store.read().records[p1.Y];
    assert.equal(persisted.status, 'settled');
    assert.equal(persisted.result?.charged_sats, '256');
    assert.equal(persisted.result?.overage_sats, '244');
    assert.equal(persisted.result?.change_sats, '0');

    // Case 2: Exact +1 sat overage boundary (net=64, actualCost=65 -> capped, overage=1, change_header=null)
    const p2 = makeFixtureProof(60, { amount: '64' });
    const rPlus1 = await G.guardRequest({
      xCashuHeader: G.encodeXCashu([p2]),
      requiredQuoteSats: '64',
      keysets,
      store,
      verifyY: fixtureVerifyY,
      mintAction: acceptMintAction,
      hmacSecret: TEST_HMAC_SECRET,
      upstream: async () => ({ status: 200, output_tokens: '65' }),
      pricing: { cached_input_sats_per_token: '0', uncached_input_sats_per_token: '0', output_sats_per_token: '1' },
    });
    assert.equal(rPlus1.status, 'settled');
    assert.equal(rPlus1.kind, 'capped');
    assert.equal(rPlus1.actual_cost_sats, '65');
    assert.equal(rPlus1.charged_sats, '64');
    assert.equal(rPlus1.overage_sats, '1');
    assert.equal(rPlus1.change_sats, '0');
    assert.equal(rPlus1.change_header, null);

    // Case 3: Malformed input token field AFTER positive output_tokens -> fail closed capped (never free refund)
    const p3 = makeFixtureProof(61, { amount: '64' });
    const rBadMeter = await G.guardRequest({
      xCashuHeader: G.encodeXCashu([p3]),
      requiredQuoteSats: '64',
      keysets,
      store,
      verifyY: fixtureVerifyY,
      mintAction: acceptMintAction,
      hmacSecret: TEST_HMAC_SECRET,
      upstream: async () => ({ status: 200, output_tokens: '10', cached_input_tokens: 'not-a-number' }),
      pricing: DEFAULT_PRICING,
    });
    assert.equal(rBadMeter.status, 'settled');
    assert.equal(rBadMeter.kind, 'capped');
    assert.equal(rBadMeter.charged_sats, '64');
    assert.equal(rBadMeter.change_sats, '0');
    assert.equal(rBadMeter.change_header, null);
  });
});

test('W3-223 P1-6: SpentYStore lock metadata and atomic stale lock crash recovery (dead PID > TTL, live PID > 2x TTL, race-safe)', async () => {
  const deadPid = await getGuaranteedDeadPid();
  const resIdA = 'a'.repeat(64);
  const resIdB = 'b'.repeat(64);
  const y1 = '02' + '1'.repeat(64);
  const y2 = '02' + '2'.repeat(64);

  // Subcase 1: Active withLock writes { pid, created_at_ms } JSON inside lock file
  await withTempStore((store) => {
    assert.equal(store.staleLockTtlMs, 30_000);
    const capturedMeta = store.withLock(() => {
      const raw = fs.readFileSync(store.lockPath, 'utf8');
      return JSON.parse(raw) as { pid: number; created_at_ms: number };
    });
    assert.equal(capturedMeta.pid, process.pid);
    assert.ok(typeof capturedMeta.created_at_ms === 'number' && capturedMeta.created_at_ms > 0);
    assert.equal(fs.existsSync(store.lockPath), false, 'lock file must be unlinked on normal exit');
  });

  // Subcase 2: Dead PID with age > staleLockTtlMs -> atomically reclaimed cleanly
  await withTempStore((store) => {
    fs.writeFileSync(
      store.lockPath,
      JSON.stringify({ pid: deadPid, created_at_ms: Date.now() - 250 }),
      'utf8',
    );
    store.reserve([y1], resIdA);
    assert.equal(store.read().records[y1].status, 'reserved');
    assert.equal(fs.existsSync(store.lockPath), false);
    assert.equal(fs.existsSync(`${store.lockPath}.reclaim`), false);
  }, { staleLockTtlMs: 200, maxLockAttempts: 2, lockWaitMs: 1 });

  // Subcase 3: Dead PID with age <= staleLockTtlMs -> NOT reclaimed (respects TTL)
  await withTempStore((store) => {
    fs.writeFileSync(
      store.lockPath,
      JSON.stringify({ pid: deadPid, created_at_ms: Date.now() }),
      'utf8',
    );
    assert.throws(
      () => store.reserve([y1], resIdA),
      (err: unknown) => {
        assertGuardError(err, 'SPENT_Y_LOCK_TIMEOUT', 503);
        return true;
      },
    );
  }, { staleLockTtlMs: 5_000, maxLockAttempts: 2, lockWaitMs: 1 });

  // Subcase 4: Live PID with staleLockTtlMs < age <= 2 * staleLockTtlMs -> NOT reclaimed
  await withTempStore((store) => {
    fs.writeFileSync(
      store.lockPath,
      JSON.stringify({ pid: process.pid, created_at_ms: Date.now() - 300 }),
      'utf8',
    );
    assert.throws(
      () => store.reserve([y1], resIdA),
      (err: unknown) => {
        assertGuardError(err, 'SPENT_Y_LOCK_TIMEOUT', 503);
        return true;
      },
    );
  }, { staleLockTtlMs: 200, maxLockAttempts: 2, lockWaitMs: 1 });

  // Subcase 5: Live PID with age > 2 * staleLockTtlMs -> unconditionally reclaimed
  await withTempStore((store) => {
    fs.writeFileSync(
      store.lockPath,
      JSON.stringify({ pid: process.pid, created_at_ms: Date.now() - 450 }),
      'utf8',
    );
    store.reserve([y2], resIdB);
    assert.equal(store.read().records[y2].status, 'reserved');
  }, { staleLockTtlMs: 200, maxLockAttempts: 2, lockWaitMs: 1 });

  // Subcase 6: Symlink lock file fails closed with 500 SPENT_Y_LOCK_ERROR
  await withTempStore((store, dir) => {
    const decoy = path.join(dir, 'decoy.txt');
    fs.writeFileSync(decoy, 'do-not-delete', 'utf8');
    fs.symlinkSync(decoy, store.lockPath);
    assert.throws(
      () => store.reserve([y1], resIdA),
      (err: unknown) => {
        assertGuardError(err, 'SPENT_Y_LOCK_ERROR', 500);
        return true;
      },
    );
    assert.equal(fs.existsSync(decoy), true, 'symlink target must never be unlinked');
  }, { staleLockTtlMs: 50, maxLockAttempts: 2, lockWaitMs: 1 });

  // Subcase 7: Two OS processes racing to reclaim the SAME stale lock -> exactly 1 wins, 1 gets 409 REPLAY_Y
  await withTempStore(async (store, dir) => {
    const mpPath = path.join(dir, 'stale-race.json');
    fs.writeFileSync(
      `${mpPath}.lock`,
      JSON.stringify({ pid: deadPid, created_at_ms: Date.now() - 10_000 }),
      'utf8',
    );
    const raceWorker = `
      import { SpentYStore, GuardError } from ${JSON.stringify(new URL('../scripts/cashu-change-refund-guard.mjs', import.meta.url).href)};
      const s = new SpentYStore(${JSON.stringify(mpPath)}, { staleLockTtlMs: 200, maxLockAttempts: 100, lockWaitMs: 2 });
      try {
        s.reserve([${JSON.stringify(y1)}], ${JSON.stringify(resIdA)});
        process.stdout.write(JSON.stringify({ ok: true }));
      } catch (e) {
        process.stdout.write(JSON.stringify({ ok: false, code: e instanceof GuardError ? e.code : 'ERR', httpStatus: e instanceof GuardError ? e.httpStatus : 500 }));
      }
    `;
    const [a, b] = await Promise.all([
      execFileAsync(process.execPath, ['--input-type=module', '-e', raceWorker], { cwd: REPO_ROOT }),
      execFileAsync(process.execPath, ['--input-type=module', '-e', raceWorker], { cwd: REPO_ROOT }),
    ]);
    const ra = JSON.parse(a.stdout) as { ok: boolean; code?: string; httpStatus?: number };
    const rb = JSON.parse(b.stdout) as { ok: boolean; code?: string; httpStatus?: number };
    assert.equal([ra, rb].filter((r) => r.ok).length, 1);
    const loser = [ra, rb].find((r) => !r.ok)!;
    assert.equal(loser.code, 'REPLAY_Y');
    assert.equal(loser.httpStatus, 409);
    // Unused store binding silence
    assert.ok(store.filePath.length > 0);
  });
});

test('W3-223 P1-7: change voucher binds mint, unit, and keyset_ids and rejects cross-mint/cross-unit/cross-keyset replay', async () => {
  await withTempStore((store) => {
    const resId = 'f'.repeat(64);
    const ys = ['03' + 'b'.repeat(64), '02' + 'a'.repeat(64)];

    const header = G.makeChangeHeader({
      reservationId: resId,
      amountSats: 42n,
      kind: 'change',
      ys,
      mint: DEFAULT_MINT,
      unit: 'sat',
      keysetIds: ['ks-active-1', 'ks-active-0', 'ks-active-0'],
      hmacSecret: TEST_HMAC_SECRET,
    });

    const verified = G.verifyChangeHeader(header, {
      hmacSecret: TEST_HMAC_SECRET,
      expectedMint: DEFAULT_MINT,
      expectedUnit: 'sat',
      expectedKeysetIds: ['ks-active-0', 'ks-active-1'],
    });
    assert.equal(verified.mint, DEFAULT_MINT);
    assert.equal(verified.unit, 'sat');
    assert.deepEqual(verified.keyset_ids, ['ks-active-0', 'ks-active-1']);
    assert.equal(verified.amount_sats, 42n);

    // Omitting expectedMint or expectedUnit fails closed
    assert.throws(
      () => G.verifyChangeHeader(header, { hmacSecret: TEST_HMAC_SECRET, expectedUnit: 'sat' }),
      (err: unknown) => {
        assertGuardError(err, 'EXPECTED_MINT_REQUIRED', 500);
        return true;
      },
    );
    assert.throws(
      () => G.verifyChangeHeader(header, { hmacSecret: TEST_HMAC_SECRET, expectedMint: DEFAULT_MINT }),
      (err: unknown) => {
        assertGuardError(err, 'EXPECTED_UNIT_REQUIRED', 500);
        return true;
      },
    );

    // Cross-mint replay fails with 400 CHANGE_MINT_MISMATCH
    assert.throws(
      () =>
        G.verifyChangeHeader(header, {
          hmacSecret: TEST_HMAC_SECRET,
          expectedMint: SECOND_MINT,
          expectedUnit: 'sat',
        }),
      (err: unknown) => {
        assertGuardError(err, 'CHANGE_MINT_MISMATCH', 400);
        return true;
      },
    );

    // Cross-unit replay fails with 400 CHANGE_UNIT_MISMATCH
    assert.throws(
      () =>
        G.verifyChangeHeader(header, {
          hmacSecret: TEST_HMAC_SECRET,
          expectedMint: DEFAULT_MINT,
          expectedUnit: 'msat',
        }),
      (err: unknown) => {
        assertGuardError(err, 'CHANGE_UNIT_MISMATCH', 400);
        return true;
      },
    );

    // Cross-keyset mismatch fails with 400 CHANGE_KEYSET_MISMATCH
    assert.throws(
      () =>
        G.verifyChangeHeader(header, {
          hmacSecret: TEST_HMAC_SECRET,
          expectedMint: DEFAULT_MINT,
          expectedUnit: 'sat',
          expectedKeysetIds: ['ks-active-0'],
        }),
      (err: unknown) => {
        assertGuardError(err, 'CHANGE_KEYSET_MISMATCH', 400);
        return true;
      },
    );

    // Optional store check rejects unsettled/missing reservation and accepts settled reservation
    assert.throws(
      () =>
        G.verifyChangeHeader(header, {
          hmacSecret: TEST_HMAC_SECRET,
          expectedMint: DEFAULT_MINT,
          expectedUnit: 'sat',
          store,
        }),
      (err: unknown) => {
        assertGuardError(err, 'CHANGE_RESERVATION_INVALID', 400);
        return true;
      },
    );

    store.reserve(ys, resId);
    assert.throws(
      () =>
        G.verifyChangeHeader(header, {
          hmacSecret: TEST_HMAC_SECRET,
          expectedMint: DEFAULT_MINT,
          expectedUnit: 'sat',
          store,
        }),
      (err: unknown) => {
        assertGuardError(err, 'CHANGE_RESERVATION_INVALID', 400);
        return true;
      },
    );

    store.settle(ys, resId, { status: 'settled', actual_cost_sats: '10', change_sats: '42' });
    const verifiedWithStore = G.verifyChangeHeader(header, {
      hmacSecret: TEST_HMAC_SECRET,
      expectedMint: DEFAULT_MINT,
      expectedUnit: 'sat',
      store,
    });
    assert.equal(verifiedWithStore.amount_sats, 42n);
  });
});

test('W3-223 P2-1 & P2-2: strictNut00 defaults to true and makeChangeHeader enforces ys.length <= MAX_PROOFS (64)', async () => {
  await withTempStore(async (store) => {
    const keysets = makeKeysets();

    // P2-1: default strictNut00 = true rejects non-power-of-two denominations in BOTH validateProofs and guardRequest
    for (const badDenom of ['3', '100', '150', '1001']) {
      const pBad = makeFixtureProof(62, { amount: badDenom });
      assert.throws(
        () => G.validateProofs({ proofs: [pBad], keysets, verifyY: fixtureVerifyY }),
        (err: unknown) => {
          const ge = assertGuardError(err, 'NON_POWER_OF_TWO_DENOMINATION', 400);
          assert.equal(ge.details.amount, badDenom);
          return true;
        },
      );
      await assert.rejects(
        () =>
          G.guardRequest({
            xCashuHeader: G.encodeXCashu([pBad]),
            requiredQuoteSats: '1',
            keysets,
            store,
            verifyY: fixtureVerifyY,
            mintAction: acceptMintAction,
            hmacSecret: TEST_HMAC_SECRET,
            upstream: async () => ({ status: 200, output_tokens: '1' }),
            pricing: DEFAULT_PRICING,
          }),
        (err: unknown) => {
          assertGuardError(err, 'NON_POWER_OF_TWO_DENOMINATION', 400);
          return true;
        },
      );
    }

    // Power-of-two denominations pass by default; explicit strictNut00:false opts out
    const pPow2 = makeFixtureProof(63, { amount: '128' });
    assert.equal(G.validateProofs({ proofs: [pPow2], keysets, verifyY: fixtureVerifyY }).netCreditedSats, 128n);
    const pNonPow2 = makeFixtureProof(64, { amount: '100' });
    assert.equal(
      G.validateProofs({ proofs: [pNonPow2], keysets, strictNut00: false, verifyY: fixtureVerifyY }).netCreditedSats,
      100n,
    );

    // P2-2: makeChangeHeader accepts 64 Y commitments and rejects 65 with 400 MAX_PROOFS_EXCEEDED
    const resId = 'e'.repeat(64);
    const ys64 = Array.from({ length: 64 }, (_, i) => `02${i.toString(16).padStart(64, '0')}`);
    const hdr64 = G.makeChangeHeader({
      reservationId: resId,
      amountSats: 10n,
      kind: 'change',
      ys: ys64,
      mint: DEFAULT_MINT,
      unit: 'sat',
      keysetIds: ['ks-active-0'],
      hmacSecret: TEST_HMAC_SECRET,
    });
    const verified64 = G.verifyChangeHeader(hdr64, {
      hmacSecret: TEST_HMAC_SECRET,
      expectedMint: DEFAULT_MINT,
      expectedUnit: 'sat',
    });
    assert.equal(verified64.Y.length, 64);

    const ys65 = Array.from({ length: 65 }, (_, i) => `02${i.toString(16).padStart(64, '0')}`);
    assert.throws(
      () =>
        G.makeChangeHeader({
          reservationId: resId,
          amountSats: 10n,
          kind: 'change',
          ys: ys65,
          mint: DEFAULT_MINT,
          unit: 'sat',
          keysetIds: ['ks-active-0'],
          hmacSecret: TEST_HMAC_SECRET,
        }),
      (err: unknown) => {
        const ge = assertGuardError(err, 'MAX_PROOFS_EXCEEDED', 400);
        assert.equal(ge.details.max_proofs, 64);
        assert.equal(ge.details.received, 65);
        return true;
      },
    );
  });
});

// ============================================================================
// Security, BigInt, Iterative Depth, Byte-Limit, No-Secret-Echo & Durability Tests
// ============================================================================

test('BigInt precision: exact satoshi conservation above Number.MAX_SAFE_INTEGER and rejection of Number floats', async () => {
  await withTempStore(async (store) => {
    // Power-of-two > 2^53 works under default strictNut00=true
    const hugePow2 = (1n << 80n).toString();
    const pPow2 = makeFixtureProof(29, { amount: hugePow2, keyset_id: 'ks-ppk-1' });
    const resPow2 = await G.guardRequest({
      xCashuHeader: G.encodeXCashu([pPow2]),
      requiredQuoteSats: ((1n << 80n) - 10n).toString(),
      keysets: makeKeysets(),
      store,
      verifyY: fixtureVerifyY,
      mintAction: acceptMintAction,
      hmacSecret: TEST_HMAC_SECRET,
      upstream: async () => ({
        status: 200,
        output_tokens: ((1n << 80n) - 6n).toString(),
      }),
      pricing: {
        cached_input_sats_per_token: '0',
        uncached_input_sats_per_token: '0',
        output_sats_per_token: '1',
      },
    });
    assert.equal(resPow2.fee_sats, '1');
    assert.equal(resPow2.change_sats, '5');
    assert.equal(
      BigInt(resPow2.fee_sats) + BigInt(resPow2.charged_sats) + BigInt(resPow2.change_sats),
      1n << 80n,
    );

    // Arbitrary non-power-of-two > 2^53 with explicit strictNut00:false
    const hugeAmount = '1000000000000000000000007'; // 10^24 + 7
    const hugeQuote = '1000000000000000000000000';
    const p = makeFixtureProof(30, { amount: hugeAmount, keyset_id: 'ks-ppk-1' });

    const res = await G.guardRequest({
      xCashuHeader: G.encodeXCashu([p]),
      requiredQuoteSats: hugeQuote,
      keysets: makeKeysets(),
      store,
      verifyY: fixtureVerifyY,
      strictNut00: false,
      mintAction: acceptMintAction,
      hmacSecret: TEST_HMAC_SECRET,
      upstream: async () => ({
        status: 200,
        output_tokens: '1000000000000000000000001',
      }),
      pricing: {
        cached_input_sats_per_token: '0',
        uncached_input_sats_per_token: '0',
        output_sats_per_token: '1',
      },
    });

    assert.equal(res.fee_sats, '1');
    assert.equal(res.net_credited_sats, '1000000000000000000000006');
    assert.equal(res.actual_cost_sats, '1000000000000000000000001');
    assert.equal(res.change_sats, '5');
    assert.equal(
      BigInt(res.fee_sats) + BigInt(res.charged_sats) + BigInt(res.change_sats),
      BigInt(hugeAmount),
    );

    // JS Number values must be rejected by parseSats (zero Number floats for sats)
    for (const bad of [100, 100.5, -0, 0, Number.NaN, Number.POSITIVE_INFINITY, '-1', '01', '1e2', '100.0', '']) {
      assert.throws(() => G.parseSats(bad, 'amount'), (err: unknown) => {
        assertGuardError(err, 'INVALID_SATOSHI_DECIMAL', 400);
        return true;
      });
    }
    assert.equal(G.parseSats('0'), 0n);
    assert.equal(G.parseSats(0n), 0n);
    assert.throws(() => G.parseSats(-1n), (err: unknown) => {
      assertGuardError(err, 'INVALID_SATOSHI_DECIMAL', 400);
      return true;
    });
  });
});

test('strict Buffer.byteLength <= maxBytes BEFORE JSON.parse and iterative depth <= 64 without stack overflow', () => {
  // Multi-byte UTF-8 boundary: '"😀"' has string length 4, UTF-8 byte length 6
  assert.throws(
    () => G.parseStrictJson('"😀"', { maxBytes: 5 }),
    (err: unknown) => {
      assertGuardError(err, 'JSON_MAX_BYTES_EXCEEDED', 413);
      return true;
    },
  );
  assert.equal(G.parseStrictJson('"😀"', { maxBytes: 6 }), '😀');

  // Oversized input rejected before JSON scanning
  const bigStr = `"${'a'.repeat(1024)}"`;
  assert.throws(
    () => G.parseStrictJson(bigStr, { maxBytes: 512 }),
    (err: unknown) => {
      assertGuardError(err, 'JSON_MAX_BYTES_EXCEEDED', 413);
      return true;
    },
  );

  // Header maxBytes cap enforced before base64url decoding
  const longHeader = 'A'.repeat(200);
  assert.throws(
    () => G.decodeXCashu(longHeader, { maxHeaderBytes: 100 }),
    (err: unknown) => {
      assertGuardError(err, 'HEADER_MAX_BYTES_EXCEEDED', 413);
      return true;
    },
  );

  // Exact iterative depth boundary: depth 64 succeeds, depth 65 and depth 5000 fail cleanly without RangeError
  const depth64 = '['.repeat(64) + ']'.repeat(64);
  const parsed64 = G.parseStrictJson(depth64);
  assert.ok(Array.isArray(parsed64));

  const depth65 = '['.repeat(65) + ']'.repeat(65);
  assert.throws(
    () => G.parseStrictJson(depth65),
    (err: unknown) => {
      const ge = assertGuardError(err, 'JSON_MAX_DEPTH_EXCEEDED', 400);
      assert.equal(ge.details.max_depth, 64);
      return true;
    },
  );

  const depth5000 = '['.repeat(5000) + ']'.repeat(5000);
  assert.throws(
    () => G.parseStrictJson(depth5000),
    (err: unknown) => {
      assertGuardError(err, 'JSON_MAX_DEPTH_EXCEEDED', 400);
      return true;
    },
  );

  const objDepth65 = '{"a":'.repeat(65) + '""' + '}'.repeat(65);
  assert.throws(
    () => G.parseStrictJson(objDepth65),
    (err: unknown) => {
      assertGuardError(err, 'JSON_MAX_DEPTH_EXCEEDED', 400);
      return true;
    },
  );

  // canonicalJson also enforces iterative depth cap and rejects cycles/floats
  let deepArr: unknown = [];
  for (let d = 0; d < 64; d += 1) deepArr = [deepArr];
  assert.throws(
    () => G.canonicalJson(deepArr),
    (err: unknown) => {
      assertGuardError(err, 'JSON_MAX_DEPTH_EXCEEDED', 400);
      return true;
    },
  );
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(() => G.canonicalJson(cyclic), (err: unknown) => {
    assertGuardError(err, 'NON_CANONICAL_JSON_VALUE', 400);
    return true;
  });
  assert.throws(() => G.canonicalJson({ x: 1.5 }), (err: unknown) => {
    assertGuardError(err, 'NON_CANONICAL_JSON_VALUE', 400);
    return true;
  });
});

test('strict JSON parser rejects lone surrogates, control chars, non-RFC whitespace, trailing data, and resists __proto__ pollution', () => {
  for (const bad of [
    '"\\uD800"',
    '"\\uDC00"',
    '"\\uD800\\u0041"',
    `"${'\uD800'}"`,
    `"${'\uDC00'}"`,
    `"${'\uD800a'}"`,
  ]) {
    assert.throws(() => G.parseStrictJson(bad), (err: unknown) => {
      assertGuardError(err, 'LONE_SURROGATE_FORBIDDEN', 400);
      return true;
    });
  }

  assert.equal(G.parseStrictJson('"\\uD83D\\uDE00"'), '😀');
  assert.equal(G.parseStrictJson('"😀"'), '😀');

  assert.throws(() => G.parseStrictJson('"a\nb"'), (err: unknown) => {
    assertGuardError(err, 'CONTROL_CHARACTER', 400);
    return true;
  });
  assert.throws(() => G.parseStrictJson('"unterminated'), (err: unknown) => {
    assertGuardError(err, 'UNTERMINATED_STRING', 400);
    return true;
  });
  assert.throws(() => G.parseStrictJson('{"a":"1"} trailing'), (err: unknown) => {
    assertGuardError(err, 'TRAILING_JSON_DATA', 400);
    return true;
  });
  assert.throws(() => G.parseStrictJson('{"a":"1",}'), (err: unknown) => {
    assertGuardError(err, 'OBJECT_KEY_REQUIRED', 400);
    return true;
  });
  assert.throws(() => G.parseStrictJson('["a",]'), (err: unknown) => {
    assertGuardError(err, 'INVALID_JSON', 400);
    return true;
  });
  assert.throws(() => G.parseStrictJson('\u00a0{}'), (err: unknown) => {
    assertGuardError(err, 'INVALID_JSON', 400);
    return true;
  });

  assert.deepEqual(G.parseStrictJson('{"v":1,"n":-5,"z":0}', { allowSafeIntegers: true }), { v: 1, n: -5, z: 0 });
  for (const badNum of ['{"v":1.0}', '{"v":1e2}', '{"v":-0}', '{"v":9007199254740992}', '{"v":-9007199254740992}']) {
    assert.throws(() => G.parseStrictJson(badNum, { allowSafeIntegers: true }), (err: unknown) => {
      assertGuardError(err, 'FLOAT_OR_NUMERIC_JSON_FORBIDDEN', 400);
      return true;
    });
  }
  assert.throws(() => G.parseStrictJson('{"v":01}', { allowSafeIntegers: true }), (err: unknown) => {
    assertGuardError(err, 'INVALID_JSON', 400);
    return true;
  });

  const parsedProto = G.parseStrictJson('{"__proto__":{"polluted":"yes"}}') as Record<string, unknown>;
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(Object.hasOwn(parsedProto, '__proto__'), true);
});

test('strict canonical base64url decoder rejects malformed characters, padding, non-canonical bits, invalid UTF-8, and non-array roots', () => {
  for (const badHeader of ['', 'a', 'abc=', 'ab+c', 'ab/c', 'ab cd', 'W30=']) {
    assert.throws(() => G.decodeXCashu(badHeader), (err: unknown) => {
      assertGuardError(err, 'INVALID_X_CASHU_ENCODING', 400);
      return true;
    });
  }

  assert.deepEqual(G.decodeXCashu('W10'), []);
  assert.throws(() => G.decodeXCashu('W11'), (err: unknown) => {
    assertGuardError(err, 'INVALID_X_CASHU_ENCODING', 400);
    return true;
  });

  const badUtf8Header = Buffer.from([0xff, 0xfe, 0xfd]).toString('base64url');
  assert.throws(() => G.decodeXCashu(badUtf8Header), (err: unknown) => {
    assertGuardError(err, 'INVALID_X_CASHU_ENCODING', 400);
    return true;
  });

  const objHeader = Buffer.from('{"a":"1"}', 'utf8').toString('base64url');
  assert.throws(() => G.decodeXCashu(objHeader), (err: unknown) => {
    assertGuardError(err, 'X_CASHU_ARRAY_REQUIRED', 400);
    return true;
  });
});

test('zero secret, raw Y, HMAC key, and proof-token echo on ALL error paths', async () => {
  await withTempStore(async (store) => {
    const sentinelSecret = 'SUPER-SECRET-BEARER-TOKEN-DO-NOT-ECHO-9f8e7d6c';
    const sentinelY = '02' + '1'.repeat(64);
    const keysets = makeKeysets();

    const checkNoLeak = (err: unknown, rawHeader?: string) => {
      assert.ok(err instanceof G.GuardError);
      const ge = err as GuardErrorLike;
      const serialized = JSON.stringify({
        message: ge.message,
        code: ge.code,
        details: ge.details,
      });
      assert.ok(!serialized.includes(sentinelSecret), `error leaked proof secret: ${serialized}`);
      assert.ok(!serialized.includes(sentinelY), `error leaked raw Y: ${serialized}`);
      assert.ok(!serialized.includes(TEST_HMAC_SECRET), `error leaked HMAC secret: ${serialized}`);
      if (rawHeader) {
        assert.ok(!serialized.includes(rawHeader), `error leaked raw X-Cashu header: ${serialized}`);
      }
    };

    // 1. Y_SECRET_MISMATCH
    const badYProof: ProofInput = {
      mint: DEFAULT_MINT,
      unit: 'sat',
      keyset_id: 'ks-active-0',
      amount: '64',
      secret: sentinelSecret,
      Y: sentinelY,
    };
    const badYHeader = G.encodeXCashu([badYProof]);
    await assert.rejects(
      () =>
        G.guardRequest({
          xCashuHeader: badYHeader,
          requiredQuoteSats: '64',
          keysets,
          store,
          verifyY: () => '03' + '2'.repeat(64),
          mintAction: acceptMintAction,
          hmacSecret: TEST_HMAC_SECRET,
          upstream: async () => ({ status: 200, output_tokens: '1' }),
          pricing: DEFAULT_PRICING,
        }),
      (err: unknown) => {
        assertGuardError(err, 'Y_SECRET_MISMATCH', 400);
        checkNoLeak(err, badYHeader);
        return true;
      },
    );

    // 2. verifyY throws an error whose message contains the secret
    await assert.rejects(
      () =>
        G.guardRequest({
          xCashuHeader: badYHeader,
          requiredQuoteSats: '64',
          keysets,
          store,
          verifyY: (s) => {
            throw new Error(`bad secret ${s}`);
          },
          mintAction: acceptMintAction,
          hmacSecret: TEST_HMAC_SECRET,
          upstream: async () => ({ status: 200, output_tokens: '1' }),
          pricing: DEFAULT_PRICING,
        }),
      (err: unknown) => {
        assertGuardError(err, 'Y_VERIFICATION_FAILED', 400);
        checkNoLeak(err, badYHeader);
        return true;
      },
    );

    // 3. Duplicate key using secret as key name must not echo key name
    const dupKeyHeader = Buffer.from(`[{"${sentinelSecret}":"1","${sentinelSecret}":"2"}]`, 'utf8').toString('base64url');
    await assert.rejects(
      () =>
        G.guardRequest({
          xCashuHeader: dupKeyHeader,
          requiredQuoteSats: '64',
          keysets,
          store,
          verifyY: () => sentinelY,
          mintAction: acceptMintAction,
          hmacSecret: TEST_HMAC_SECRET,
          upstream: async () => ({ status: 200, output_tokens: '1' }),
          pricing: DEFAULT_PRICING,
        }),
      (err: unknown) => {
        assertGuardError(err, 'DUPLICATE_JSON_KEY', 400);
        checkNoLeak(err, dupKeyHeader);
        return true;
      },
    );

    // 4. mintAction throws error containing secret -> 502 MINT_SETTLEMENT_FAILED with zero echo
    let upstreamCalled = false;
    await assert.rejects(
      () =>
        G.guardRequest({
          xCashuHeader: badYHeader,
          requiredQuoteSats: '64',
          keysets,
          store,
          verifyY: (s) => (s === sentinelSecret ? sentinelY : '00'),
          mintAction: async () => {
            throw new Error(`mint rejected secret=${sentinelSecret}`);
          },
          hmacSecret: TEST_HMAC_SECRET,
          upstream: async () => {
            upstreamCalled = true;
            return { status: 200, output_tokens: '1' };
          },
          pricing: DEFAULT_PRICING,
        }),
      (err: unknown) => {
        assertGuardError(err, 'MINT_SETTLEMENT_FAILED', 502);
        checkNoLeak(err, badYHeader);
        return true;
      },
    );
    assert.equal(upstreamCalled, false, 'upstream must not run when mintAction fails');
    assert.equal(store.read().records[sentinelY].status, 'mint_failed');
  });
});

test('unknown/prototype keysets, non-positive amounts, fee exceeding amount, and config validation', async () => {
  await withTempStore(async (store) => {
    const keysets = makeKeysets({
      'ks-huge-fee': { mint: DEFAULT_MINT, unit: 'sat', active: true, input_fee_ppk: '5000' },
    });

    // Prototype keyset_id ("constructor", "toString") rejected as UNKNOWN_KEYSET
    for (const protoKs of ['constructor', 'toString', '__proto__', 'ks-nonexistent']) {
      const pProto = makeFixtureProof(37, { keyset_id: protoKs, amount: '64' });
      assert.throws(
        () => G.validateProofs({ proofs: [pProto], keysets, verifyY: fixtureVerifyY }),
        (err: unknown) => {
          assertGuardError(err, 'UNKNOWN_KEYSET', 400);
          return true;
        },
      );
    }

    // Proof amount <= 0 rejected
    const pZero = makeFixtureProof(38, { amount: '0' });
    assert.throws(
      () => G.validateProofs({ proofs: [pZero], keysets, verifyY: fixtureVerifyY }),
      (err: unknown) => {
        assertGuardError(err, 'NON_POSITIVE_AMOUNT', 400);
        return true;
      },
    );

    // Mint fee exceeding proof amount rejected (prevents negative net credit)
    const pTiny = makeFixtureProof(39, { amount: '2', keyset_id: 'ks-huge-fee' });
    assert.throws(
      () => G.validateProofs({ proofs: [pTiny], keysets, verifyY: fixtureVerifyY }),
      (err: unknown) => {
        const ge = assertGuardError(err, 'FEE_EXCEEDS_PROOF_AMOUNT', 400);
        assert.equal(ge.details.amount_sats, '2');
        assert.equal(ge.details.fee_sats, '5');
        return true;
      },
    );

    // Missing verifyY / bad pricing fail closed BEFORE consuming proofs
    const p64 = makeFixtureProof(36, { amount: '64' });
    assert.throws(
      () => G.validateProofs({ proofs: [p64], keysets, verifyY: null as unknown as (s: string) => string }),
      (err: unknown) => {
        assertGuardError(err, 'Y_VERIFIER_UNCONFIGURED', 500);
        return true;
      },
    );
    await assert.rejects(
      () =>
        G.guardRequest({
          xCashuHeader: G.encodeXCashu([p64]),
          requiredQuoteSats: '10',
          keysets,
          store,
          verifyY: fixtureVerifyY,
          mintAction: acceptMintAction,
          hmacSecret: TEST_HMAC_SECRET,
          upstream: async () => ({ status: 200, output_tokens: '1' }),
          pricing: { cached_input_sats_per_token: 'bad' },
        }),
      (err: unknown) => {
        assertGuardError(err, 'INVALID_SATOSHI_DECIMAL', 400);
        return true;
      },
    );
    assert.deepEqual(store.read().records, {}, 'invalid pricing must fail before reserving Y');
  });
});

test('SpentYStore atomic batch rollback, zero raw Y echo on duplicate/replay, double-settle rejection, symlink/corruption, and active lock timeout', async () => {
  await withTempStore((store, dir) => {
    const resIdA = 'a'.repeat(64);
    const resIdB = 'b'.repeat(64);
    const y1 = '02' + '1'.repeat(64);
    const y2 = '02' + '2'.repeat(64);

    // Duplicate Y inside SpentYStore.reserve never echoes raw Y
    assert.throws(
      () => store.reserve([y1, y1], resIdA),
      (err: unknown) => {
        const ge = assertGuardError(err, 'DUPLICATE_Y', 400);
        assert.equal(ge.details.Y, undefined);
        assert.equal(ge.details.y_hash_prefix, sha256Prefix12(y1));
        return true;
      },
    );

    store.reserve([y1], resIdA);

    // Batch containing [y2, y1] MUST fail REPLAY_Y without recording y2 and without echoing y1
    assert.throws(
      () => store.reserve([y2, y1], resIdB),
      (err: unknown) => {
        const ge = assertGuardError(err, 'REPLAY_Y', 409);
        assert.equal(ge.details.Y, undefined);
        assert.equal(ge.details.y_hash_prefix, sha256Prefix12(y1));
        return true;
      },
    );
    assert.equal(Object.hasOwn(store.read().records, y2), false, 'failed batch must not partially reserve fresh Y');

    // First settle succeeds; second settle on same reservation fails RESERVATION_LOST
    store.settle([y1], resIdA, { status: 'settled', actual_cost_sats: '100', change_sats: '0' });
    assert.throws(
      () => store.settle([y1], resIdA, { status: 'refunded', actual_cost_sats: '0', change_sats: '100' }),
      (err: unknown) => {
        assertGuardError(err, 'RESERVATION_LOST', 500);
        return true;
      },
    );

    // Symlink store file fails closed with CORRUPT_SPENT_Y_STORE (O_NOFOLLOW)
    const linkPath = path.join(dir, 'symlink-store.json');
    fs.symlinkSync(store.filePath, linkPath);
    const linkStore = new G.SpentYStore(linkPath);
    assert.throws(
      () => linkStore.read(),
      (err: unknown) => {
        assertGuardError(err, 'CORRUPT_SPENT_Y_STORE', 500);
        return true;
      },
    );

    // Corrupt JSON store fails closed
    const badStorePath = path.join(dir, 'corrupt.json');
    fs.writeFileSync(badStorePath, '{"records":1.5}', 'utf8');
    const badStore = new G.SpentYStore(badStorePath);
    assert.throws(
      () => badStore.read(),
      (err: unknown) => {
        assertGuardError(err, 'CORRUPT_SPENT_Y_STORE', 500);
        return true;
      },
    );

    // Fresh lockfile triggers deterministic 503 SPENT_Y_LOCK_TIMEOUT
    const lockedPath = path.join(dir, 'locked.json');
    fs.writeFileSync(`${lockedPath}.lock`, JSON.stringify({ pid: process.pid, created_at_ms: Date.now() }), 'utf8');
    const lockedStore = new G.SpentYStore(lockedPath, { maxLockAttempts: 2, lockWaitMs: 1 });
    assert.throws(
      () => lockedStore.reserve([y2], resIdB),
      (err: unknown) => {
        assertGuardError(err, 'SPENT_Y_LOCK_TIMEOUT', 503);
        return true;
      },
    );
  });
});

test('makeChangeHeader & verifyChangeHeader: deterministic HMAC voucher, key isolation, and tamper rejection', () => {
  const resId = 'c'.repeat(64);
  const ys = ['03' + 'b'.repeat(64), '02' + 'a'.repeat(64)];

  const header = G.makeChangeHeader({
    reservationId: resId,
    amountSats: 42n,
    kind: 'change',
    ys,
    mint: DEFAULT_MINT,
    unit: 'sat',
    keysetIds: ['ks-active-1', 'ks-active-0'],
    hmacSecret: TEST_HMAC_SECRET,
  });

  // Deterministic across input Y and keysetIds ordering
  const headerReordered = G.makeChangeHeader({
    reservationId: resId,
    amountSats: '42',
    kind: 'change',
    ys: [...ys].reverse(),
    mint: DEFAULT_MINT,
    unit: 'sat',
    keysetIds: ['ks-active-0', 'ks-active-1'],
    hmacSecret: TEST_HMAC_SECRET,
  });
  assert.equal(header, headerReordered);

  const parsed = G.verifyChangeHeader(header, {
    hmacSecret: TEST_HMAC_SECRET,
    expectedMint: DEFAULT_MINT,
    expectedUnit: 'sat',
  });
  assert.equal(parsed.amount_sats, 42n);
  assert.equal(parsed.kind, 'change');
  assert.equal(parsed.mint, DEFAULT_MINT);
  assert.equal(parsed.unit, 'sat');
  assert.deepEqual(parsed.keyset_ids, ['ks-active-0', 'ks-active-1']);
  assert.deepEqual(parsed.Y, ['02' + 'a'.repeat(64), '03' + 'b'.repeat(64)]);

  // Tampered digest rejected
  const [body, digest] = header.split('.');
  const flippedDigest = (digest[0] === '0' ? '1' : '0') + digest.slice(1);
  assert.throws(
    () =>
      G.verifyChangeHeader(`${body}.${flippedDigest}`, {
        hmacSecret: TEST_HMAC_SECRET,
        expectedMint: DEFAULT_MINT,
        expectedUnit: 'sat',
      }),
    (err: unknown) => {
      assertGuardError(err, 'INVALID_CHANGE_DIGEST', 400);
      return true;
    },
  );

  // Wrong HMAC key rejected
  assert.throws(
    () =>
      G.verifyChangeHeader(header, {
        hmacSecret: ALT_HMAC_SECRET,
        expectedMint: DEFAULT_MINT,
        expectedUnit: 'sat',
      }),
    (err: unknown) => {
      assertGuardError(err, 'INVALID_CHANGE_DIGEST', 400);
      return true;
    },
  );
});

test('linear-time O(n) zero-ReDoS performance smoke test and offline CLI verification', async () => {
  const start = performance.now();
  const largeValidJson = `{"data":"${'x'.repeat(100_000)}"}`;
  const parsed = G.parseStrictJson(largeValidJson) as { data: string };
  assert.equal(parsed.data.length, 100_000);

  // Adversarial malformed decimal/hex/base64url strings complete linearly
  const evilDec = '9'.repeat(100_000) + '!';
  assert.throws(() => G.parseSats(evilDec, 'amount'));
  const evilB64 = 'A'.repeat(100_000) + '!';
  assert.throws(() => G.decodeXCashu(evilB64));
  const elapsedMs = performance.now() - start;
  assert.ok(elapsedMs < 2000, `linear-time guard exceeded budget: ${elapsedMs.toFixed(1)}ms`);

  // CLI in-process tests
  const help = await G.runCli(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Usage:/);

  const feeOk = await G.runCli(['calc-fee', '1001', '1001', '1']);
  assert.equal(feeOk.code, 0);
  assert.deepEqual(JSON.parse(feeOk.stdout), {
    amount_sats: '1001',
    fee_sats: '2',
    net_credited_sats: '999',
  });

  const voucher = G.makeChangeHeader({
    reservationId: 'd'.repeat(64),
    amountSats: 30n,
    kind: 'change',
    ys: ['02' + 'e'.repeat(64)],
    mint: DEFAULT_MINT,
    unit: 'sat',
    keysetIds: ['ks-active-0'],
    hmacSecret: TEST_HMAC_SECRET,
  });
  const verifyOk = await G.runCli(['verify-change', voucher, DEFAULT_MINT, 'sat'], {
    CASHU_CHANGE_HMAC_SECRET: TEST_HMAC_SECRET,
  });
  assert.equal(verifyOk.code, 0);
  const parsedCli = JSON.parse(verifyOk.stdout);
  assert.equal(parsedCli.amount_sats, '30');
  assert.equal(parsedCli.mint, DEFAULT_MINT);
  assert.equal(parsedCli.unit, 'sat');
  assert.deepEqual(parsedCli.keyset_ids, ['ks-active-0']);

  // CLI verify-change fails closed without HMAC secret or on mint mismatch
  const verifyNoSecret = await G.runCli(['verify-change', voucher, DEFAULT_MINT], {});
  assert.equal(verifyNoSecret.code, 1);
  assert.equal(JSON.parse(verifyNoSecret.stdout).error, 'HMAC_SECRET_REQUIRED');

  const verifyWrongMint = await G.runCli(['verify-change', voucher, SECOND_MINT], {
    CASHU_CHANGE_HMAC_SECRET: TEST_HMAC_SECRET,
  });
  assert.equal(verifyWrongMint.code, 1);
  assert.equal(JSON.parse(verifyWrongMint.stdout).error, 'CHANGE_MINT_MISMATCH');

  const verifyBad = await G.runCli(['verify-change', `${voucher}0`, DEFAULT_MINT], {
    CASHU_CHANGE_HMAC_SECRET: TEST_HMAC_SECRET,
  });
  assert.equal(verifyBad.code, 1);

  const badCmd = await G.runCli(['nope']);
  assert.equal(badCmd.code, 2);

  // Real subprocess execution check (verifies #!/usr/bin/env node & zero external deps)
  const { stdout } = await execFileAsync(process.execPath, [SCRIPT_PATH, 'calc-fee', '1001', '1', '1'], {
    cwd: REPO_ROOT,
  });
  assert.deepEqual(JSON.parse(stdout), {
    amount_sats: '1001',
    fee_sats: '1',
    net_credited_sats: '1000',
  });
});

// ============================================================================
// Astra W3-239 Final Seal Regressions (P1-8 & P2-3)
// ============================================================================

test('W3-239 P1-8: mint failure ALWAYS emits uniform 502 MINT_SETTLEMENT_FAILED even if store.settle throws SPENT_Y_LOCK_TIMEOUT', async () => {
  await withTempStore(async (realStore) => {
    const keysets = makeKeysets();
    const p1 = makeFixtureProof(70, { amount: '64' });
    const p2 = makeFixtureProof(71, { amount: '64' });

    // Case 1: store.settle throws 503 SPENT_Y_LOCK_TIMEOUT with sensitive lock details when mintAction rejects
    const timeoutStore: SpentYStoreInstance = {
      filePath: realStore.filePath,
      lockPath: realStore.lockPath,
      staleLockTtlMs: realStore.staleLockTtlMs,
      read: () => realStore.read(),
      withLock: (cb) => realStore.withLock(cb),
      reserve: (ys, reservationId) => realStore.reserve(ys, reservationId),
      settle: () => {
        throw new G.GuardError('SPENT_Y_LOCK_TIMEOUT', 503, {
          lock_path: '/sensitive/internal/spent-y.json.lock',
          raw_y: p1.Y,
        });
      },
    };

    let upstreamCalled = false;
    await assert.rejects(
      () =>
        G.guardRequest({
          xCashuHeader: G.encodeXCashu([p1]),
          requiredQuoteSats: '64',
          keysets,
          store: timeoutStore,
          verifyY: fixtureVerifyY,
          mintAction: async () => ({ ok: false, reason: 'mint_rejected_secret' }),
          hmacSecret: TEST_HMAC_SECRET,
          upstream: async () => {
            upstreamCalled = true;
            return { status: 200, output_tokens: '1' };
          },
          pricing: DEFAULT_PRICING,
        }),
      (err: unknown) => {
        const ge = assertGuardError(err, 'MINT_SETTLEMENT_FAILED', 502);
        assert.deepEqual(ge.details, {});
        const serialized = JSON.stringify({ message: ge.message, code: ge.code, details: ge.details });
        assert.equal(serialized.includes('SPENT_Y_LOCK'), false);
        assert.equal(serialized.includes('spent-y.json.lock'), false);
        assert.equal(serialized.includes(p1.Y), false);
        return true;
      },
    );
    assert.equal(upstreamCalled, false);
    assert.equal(realStore.read().records[p1.Y].status, 'reserved');

    // Case 2: mintAction throws AND store.settle throws unexpected Error -> still uniform 502 MINT_SETTLEMENT_FAILED
    const errorStore: SpentYStoreInstance = {
      ...timeoutStore,
      settle: () => {
        throw new Error('SPENT_Y_LOCK_ERROR: disk full on /internal/lock');
      },
    };
    await assert.rejects(
      () =>
        G.guardRequest({
          xCashuHeader: G.encodeXCashu([p2]),
          requiredQuoteSats: '64',
          keysets,
          store: errorStore,
          verifyY: fixtureVerifyY,
          mintAction: async () => {
            throw new Error('mint RPC unreachable');
          },
          hmacSecret: TEST_HMAC_SECRET,
          upstream: async () => {
            upstreamCalled = true;
            return { status: 200, output_tokens: '1' };
          },
          pricing: DEFAULT_PRICING,
        }),
      (err: unknown) => {
        const ge = assertGuardError(err, 'MINT_SETTLEMENT_FAILED', 502);
        assert.deepEqual(ge.details, {});
        return true;
      },
    );
    assert.equal(upstreamCalled, false);
  });
});

test('W3-239 P2-3: stale .reclaim cleanup verifies (dev, ino) identity before unlinkSync and skips replaced reclaim markers', async () => {
  const deadPid = await getGuaranteedDeadPid();
  const resId = 'b'.repeat(64);
  const y1 = '02' + '7'.repeat(64);
  const y2 = '02' + '8'.repeat(64);

  // Case 1: Genuine stale .reclaim alongside stale .lock is verified by (dev, ino), cleaned up, and lock reclaimed
  await withTempStore((store) => {
    const reclaimPath = `${store.lockPath}.reclaim`;
    fs.writeFileSync(
      store.lockPath,
      JSON.stringify({ pid: deadPid, created_at_ms: Date.now() - 1_000 }),
      'utf8',
    );
    fs.writeFileSync(reclaimPath, '', 'utf8');
    const staleDate = new Date(Date.now() - 1_000);
    fs.utimesSync(reclaimPath, staleDate, staleDate);

    store.reserve([y1], resId);
    assert.equal(store.read().records[y1].status, 'reserved');
    assert.equal(fs.existsSync(reclaimPath), false);
    assert.equal(fs.existsSync(store.lockPath), false);
  }, { staleLockTtlMs: 200, maxLockAttempts: 4, lockWaitMs: 1 });

  // Case 2: Replacement race BEFORE openSync(O_RDONLY) -> new .reclaim (different ino, even with old mtime) is NOT unlinked
  await withTempStore((store) => {
    const reclaimPath = `${store.lockPath}.reclaim`;
    fs.writeFileSync(
      store.lockPath,
      JSON.stringify({ pid: deadPid, created_at_ms: Date.now() - 1_000 }),
      'utf8',
    );
    fs.writeFileSync(reclaimPath, 'stale-1', 'utf8');
    const staleDate = new Date(Date.now() - 1_000);
    fs.utimesSync(reclaimPath, staleDate, staleDate);

    let replacementIno = 0;
    let swapped = false;
    const origOpenSync = fs.openSync;
    const fsMut = fs as unknown as { openSync: typeof fs.openSync };
    fsMut.openSync = ((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      if (
        !swapped &&
        String(target) === reclaimPath &&
        typeof flags === 'number' &&
        (flags & fs.constants.O_CREAT) === 0
      ) {
        swapped = true;
        fs.unlinkSync(reclaimPath);
        fs.writeFileSync(reclaimPath, 'fresh-replacement', 'utf8');
        // Backdate replacement mtime too so ONLY the (dev, ino) check protects it.
        fs.utimesSync(reclaimPath, staleDate, staleDate);
        replacementIno = fs.lstatSync(reclaimPath).ino;
      }
      return origOpenSync(target, flags, mode);
    }) as typeof fs.openSync;

    try {
      assert.throws(
        () => store.reserve([y2], resId),
        (err: unknown) => {
          assertGuardError(err, 'SPENT_Y_LOCK_TIMEOUT', 503);
          return true;
        },
      );
      assert.equal(swapped, true);
      assert.equal(fs.existsSync(reclaimPath), true, 'replacement .reclaim must not be unlinked on (dev, ino) mismatch');
      assert.equal(fs.lstatSync(reclaimPath).ino, replacementIno);
    } finally {
      fsMut.openSync = origOpenSync;
    }
  }, { staleLockTtlMs: 200, maxLockAttempts: 1, lockWaitMs: 1 });

  // Case 3: Replacement race AFTER openSync(O_RDONLY) but BEFORE second lstatSync -> new .reclaim survives intact
  await withTempStore((store) => {
    const reclaimPath = `${store.lockPath}.reclaim`;
    fs.writeFileSync(
      store.lockPath,
      JSON.stringify({ pid: deadPid, created_at_ms: Date.now() - 1_000 }),
      'utf8',
    );
    fs.writeFileSync(reclaimPath, 'stale-1', 'utf8');
    const staleDate = new Date(Date.now() - 1_000);
    fs.utimesSync(reclaimPath, staleDate, staleDate);

    let lstatCallsOnReclaim = 0;
    let replacementIno = 0;
    const origLstatSync = fs.lstatSync;
    const fsMut = fs as unknown as { lstatSync: typeof fs.lstatSync };
    fsMut.lstatSync = ((target: fs.PathLike, options?: fs.StatOptions) => {
      if (String(target) === reclaimPath) {
        lstatCallsOnReclaim += 1;
        if (lstatCallsOnReclaim === 2) {
          fs.unlinkSync(reclaimPath);
          fs.writeFileSync(reclaimPath, 'fresh-replacement-2', 'utf8');
          fs.utimesSync(reclaimPath, staleDate, staleDate);
          replacementIno = (origLstatSync(reclaimPath) as fs.Stats).ino;
        }
      }
      return origLstatSync(target, options as never);
    }) as typeof fs.lstatSync;

    try {
      assert.throws(
        () => store.reserve([y2], resId),
        (err: unknown) => {
          assertGuardError(err, 'SPENT_Y_LOCK_TIMEOUT', 503);
          return true;
        },
      );
      assert.equal(lstatCallsOnReclaim, 2);
      assert.equal(fs.existsSync(reclaimPath), true);
      assert.equal(fs.lstatSync(reclaimPath).ino, replacementIno);
    } finally {
      fsMut.lstatSync = origLstatSync;
    }
  }, { staleLockTtlMs: 200, maxLockAttempts: 1, lockWaitMs: 1 });

  // Case 4: .reclaim swapped to symlink before openSync fails closed with 500 SPENT_Y_LOCK_ERROR without unlinking target
  await withTempStore((store, dir) => {
    const reclaimPath = `${store.lockPath}.reclaim`;
    const decoy = path.join(dir, 'decoy-reclaim.txt');
    fs.writeFileSync(decoy, 'keep-me', 'utf8');
    fs.writeFileSync(
      store.lockPath,
      JSON.stringify({ pid: deadPid, created_at_ms: Date.now() - 1_000 }),
      'utf8',
    );
    fs.writeFileSync(reclaimPath, 'stale-1', 'utf8');
    const staleDate = new Date(Date.now() - 1_000);
    fs.utimesSync(reclaimPath, staleDate, staleDate);

    let swapped = false;
    let openedFdForSymlink = -1;
    let fstatCalledOnSymlinkFd = false;
    const origOpenSync = fs.openSync;
    const origFstatSync = fs.fstatSync;
    const fsMut = fs as unknown as {
      openSync: typeof fs.openSync;
      fstatSync: typeof fs.fstatSync;
    };
    fsMut.openSync = ((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      if (
        !swapped &&
        String(target) === reclaimPath &&
        typeof flags === 'number' &&
        (flags & fs.constants.O_CREAT) === 0
      ) {
        swapped = true;
        fs.unlinkSync(reclaimPath);
        fs.symlinkSync(decoy, reclaimPath);
        openedFdForSymlink = origOpenSync(target, flags, mode);
        return openedFdForSymlink;
      }
      return origOpenSync(target, flags, mode);
    }) as typeof fs.openSync;
    fsMut.fstatSync = ((fd: number, options?: fs.StatOptions) => {
      if (fd === openedFdForSymlink) {
        fstatCalledOnSymlinkFd = true;
      }
      return origFstatSync(fd, options as never);
    }) as typeof fs.fstatSync;

    try {
      assert.throws(
        () => store.reserve([y2], resId),
        (err: unknown) => {
          assertGuardError(err, 'SPENT_Y_LOCK_ERROR', 500);
          return true;
        },
      );
      assert.equal(swapped, true);
      assert.equal(fstatCalledOnSymlinkFd, false, 'O_NOFOLLOW must reject symlink at openSync before fstatSync');
      assert.equal(fs.existsSync(decoy), true);
      assert.equal(fs.readFileSync(decoy, 'utf8'), 'keep-me');
    } finally {
      fsMut.openSync = origOpenSync;
      fsMut.fstatSync = origFstatSync;
    }
  }, { staleLockTtlMs: 200, maxLockAttempts: 1, lockWaitMs: 1 });
});
