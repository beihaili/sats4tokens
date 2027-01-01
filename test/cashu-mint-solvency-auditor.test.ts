import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { promisify } from 'node:util';
// @ts-expect-error Node stdlib ESM script without standalone .d.ts
import * as auditorModule from '../scripts/cashu-mint-solvency-auditor.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'cashu-mint-solvency-auditor.mjs');

interface SweepAlert {
  code: string;
  scope: 'global' | 'mint';
  hot_float_sats: string;
  threshold_sats: string;
}

interface AuditReport {
  status: 'PASS' | 'FAIL' | 'ERROR';
  code: string;
  exit_code: 0 | 1 | 2;
  total_confirmed_sats?: string;
  total_inbound_sats?: string;
  total_hot_float_sats?: string;
  total_liabilities_sats?: string;
  total_outbound_melt_sats?: string;
  total_safety_reserve_sats?: string;
  total_obligations_sats?: string;
  deficit_sats?: string;
  zero_obligations?: boolean;
  reserve_coverage_bps?: string | null;
  max_mint_share_bps?: string;
  concentration_floor_sats?: string;
  concentration_cap_bps?: string;
  policy_max_hot_float_sats?: string;
  mint_count?: number;
  healthy_mint_count?: number;
  active_keyset_count?: number;
  frozen_keyset_count?: number;
  pending_inbound_quote_count?: number;
  pending_outbound_melt_quote_count?: number;
  unspent_proof_count?: number;
  spent_y_point_count?: number;
  alert_count?: number;
  alerts?: SweepAlert[];
}

interface SelfTestReport {
  status: string;
  code: string;
  exit_code: number;
  passed_count: number;
  total_count: number;
  vectors: Array<{
    id: string;
    expected_exit_code: number;
    actual_exit_code: number;
    code: string;
    passed: boolean;
  }>;
}

interface AuditorApi {
  MAX_INPUT_BYTES: number;
  MAX_JSON_DEPTH: number;
  CONCENTRATION_FLOOR_SATS: bigint;
  CONCENTRATION_CAP_BPS: bigint;
  BPS_DENOMINATOR: bigint;
  DEFAULT_MAX_HOT_FLOAT_SATS: bigint;
  REQUIRED_HEALTHY_MINT_QUORUM: number;
  SanitizedAuditRangeError: new (code: string) => RangeError & { code: string; exitCode: number };
  SanitizedAuditError: new (code: string) => Error & { code: string; exitCode: number };
  parseSatoshiString: (value: unknown) => bigint;
  preflightScanJson: (rawJson: string, maxDepth?: number) => void;
  decodeUtf8Buffer: (buffer: Buffer | Uint8Array, maxBytes?: number) => string;
  parseStrictSnapshotJson: (
    rawJson: string,
    opts?: { maxBytes?: number; maxDepth?: number; jsonParse?: (text: string) => unknown },
  ) => unknown;
  readBoundedRegularFileBytes: (filePath: string, maxBytes?: number) => Buffer;
  readBoundedStreamBytes: (stream: AsyncIterable<Buffer | string>, maxBytes?: number) => Promise<Buffer>;
  assertSafeSerializedReport: (serialized: string) => string;
  serializeSafeReport: (report: unknown) => string;
  evaluateSnapshotObject: (snapshot: unknown) => AuditReport;
  auditSnapshotJson: (
    rawJson: string,
    opts?: { maxBytes?: number; maxDepth?: number; jsonParse?: (text: string) => unknown },
  ) => AuditReport;
  auditSnapshotBuffer: (
    buffer: Buffer | Uint8Array,
    opts?: { maxBytes?: number; maxDepth?: number; jsonParse?: (text: string) => unknown },
  ) => AuditReport;
  auditSnapshotFile: (
    filePath: string,
    opts?: { maxBytes?: number; maxDepth?: number; jsonParse?: (text: string) => unknown },
  ) => AuditReport;
  toSanitizedErrorReport: (err: unknown) => AuditReport;
  runSelfTest: () => SelfTestReport;
  runCli: (
    argv: string[],
    opts?: { stdin?: AsyncIterable<Buffer | string> },
  ) => Promise<{ code: number; stdout: string }>;
}

const A = auditorModule as unknown as AuditorApi;

interface SnapshotShape {
  schema_version: unknown;
  brand: unknown;
  policy?: Record<string, unknown>;
  mints: Array<Record<string, unknown>>;
  active_keysets: Array<Record<string, unknown>>;
  frozen_keyset_ids: unknown[];
  pending_inbound_paid_quotes: Array<Record<string, unknown>>;
  pending_outbound_melt_quotes: Array<Record<string, unknown>>;
  unspent_proofs: Array<Record<string, unknown>>;
  spent_proof_y_points: unknown[];
  [extra: string]: unknown;
}

function makeB0(): SnapshotShape {
  return {
    schema_version: 1,
    brand: 'sats4tokens.com',
    policy: {
      max_hot_float_sats: '500000',
    },
    mints: [
      {
        mint_id: 'm1',
        state: 'active',
        confirmed_proof_balance_sats: '100000',
        customer_change_liabilities_sats: '0',
        safety_reserve_sats: '100000',
        max_hot_float_sats: '200000',
      },
      {
        mint_id: 'm2',
        state: 'active',
        confirmed_proof_balance_sats: '100000',
        customer_change_liabilities_sats: '0',
        safety_reserve_sats: '100000',
        max_hot_float_sats: '200000',
      },
      {
        mint_id: 'm3',
        state: 'active',
        confirmed_proof_balance_sats: '100000',
        customer_change_liabilities_sats: '0',
        safety_reserve_sats: '100000',
        max_hot_float_sats: '200000',
      },
    ],
    active_keysets: [
      { keyset_id: 'k1', mint_id: 'm1' },
      { keyset_id: 'k2', mint_id: 'm2' },
      { keyset_id: 'k3', mint_id: 'm3' },
    ],
    frozen_keyset_ids: [],
    pending_inbound_paid_quotes: [],
    pending_outbound_melt_quotes: [],
    unspent_proofs: [
      {
        secret: 'SYNTHETIC_PROOF_SECRET_M1',
        y_point: 'Y1',
        amount_sats: '100000',
        keyset_id: 'k1',
        mint_id: 'm1',
      },
      {
        secret: 'SYNTHETIC_PROOF_SECRET_M2',
        y_point: 'Y2',
        amount_sats: '100000',
        keyset_id: 'k2',
        mint_id: 'm2',
      },
      {
        secret: 'SYNTHETIC_PROOF_SECRET_M3',
        y_point: 'Y3',
        amount_sats: '100000',
        keyset_id: 'k3',
        mint_id: 'm3',
      },
    ],
    spent_proof_y_points: [],
  };
}

function runSubprocess(args: string[], stdinText?: string) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    input: stdinText,
    encoding: 'utf8',
    timeout: 5000,
  });
}

// ============================================================================
// Deterministic Spec Vectors V01 - V10
// ============================================================================

test('V01: B0 unchanged passes with exit 0, three healthy mints, and zero alerts', () => {
  const report = A.auditSnapshotJson(JSON.stringify(makeB0()));
  assert.equal(report.exit_code, 0);
  assert.equal(report.status, 'PASS');
  assert.equal(report.code, 'SOLVENCY_AUDIT_PASSED');
  assert.equal(report.healthy_mint_count, 3);
  assert.equal(report.mint_count, 3);
  assert.equal(report.alert_count, 0);
  assert.deepEqual(report.alerts, []);
  assert.equal(report.total_hot_float_sats, '300000');
  assert.equal(report.total_obligations_sats, '300000');
  assert.equal(report.deficit_sats, '0');
  assert.equal(report.reserve_coverage_bps, '10000');
  assert.equal(report.max_mint_share_bps, '3333');
});

test('V02: 1 sat deficit fails with exit 1 and INSOLVENT_RESERVE_DEFICIT exact deficit 1', () => {
  const b = makeB0();
  b.mints[0].confirmed_proof_balance_sats = '99999';
  b.unspent_proofs[0].amount_sats = '99999';
  const report = A.auditSnapshotJson(JSON.stringify(b));
  assert.equal(report.exit_code, 1);
  assert.equal(report.status, 'FAIL');
  assert.equal(report.code, 'INSOLVENT_RESERVE_DEFICIT');
  assert.equal(report.deficit_sats, '1');
  assert.equal(report.healthy_mint_count, 2);
});

test('V03: duplicate y_point across unspent proofs fails with DOUBLE_SPEND_PROOF_COLLISION and zero echo', () => {
  const b = makeB0();
  b.unspent_proofs[1].y_point = 'Y1';
  const report = A.auditSnapshotJson(JSON.stringify(b));
  const serialized = A.serializeSafeReport(report);
  assert.equal(report.exit_code, 1);
  assert.equal(report.status, 'FAIL');
  assert.equal(report.code, 'DOUBLE_SPEND_PROOF_COLLISION');
  assert.equal(serialized.includes('Y1'), false);
  assert.equal(serialized.includes('SYNTHETIC_PROOF_SECRET'), false);
});

test('V04: proof referencing frozen keyset fails with DOUBLE_SPEND_PROOF_COLLISION and zero keyset echo', () => {
  const b = makeB0();
  b.frozen_keyset_ids = ['kfrozen'];
  b.unspent_proofs[1].keyset_id = 'kfrozen';
  const report = A.auditSnapshotJson(JSON.stringify(b));
  const serialized = A.serializeSafeReport(report);
  assert.equal(report.exit_code, 1);
  assert.equal(report.status, 'FAIL');
  assert.equal(report.code, 'DOUBLE_SPEND_PROOF_COLLISION');
  assert.equal(serialized.includes('kfrozen'), false);
});

test('V05: 5500 bps single-mint exposure triggers MINT_CONCENTRATION_BREACH exit 1', () => {
  const b = makeB0();
  const vals = ['110000', '45000', '45000'];
  for (let i = 0; i < 3; i += 1) {
    b.mints[i].confirmed_proof_balance_sats = vals[i];
    b.mints[i].safety_reserve_sats = vals[i];
    b.unspent_proofs[i].amount_sats = vals[i];
  }
  const report = A.auditSnapshotJson(JSON.stringify(b));
  assert.equal(report.exit_code, 1);
  assert.equal(report.status, 'FAIL');
  assert.equal(report.code, 'MINT_CONCENTRATION_BREACH');
  assert.equal(report.total_hot_float_sats, '200000');
  assert.equal(report.max_mint_share_bps, '5500');
  assert.equal(report.concentration_cap_bps, '4000');
});

test('V06: 600000 total hot float emits SWEEP_TO_COLD_LIGHTNING_REQUIRED global alert while exiting 0', () => {
  const b = makeB0();
  for (let i = 0; i < 3; i += 1) {
    b.mints[i].confirmed_proof_balance_sats = '200000';
    b.mints[i].safety_reserve_sats = '200000';
    b.unspent_proofs[i].amount_sats = '200000';
  }
  const report = A.auditSnapshotJson(JSON.stringify(b));
  assert.equal(report.exit_code, 0);
  assert.equal(report.status, 'PASS');
  assert.equal(report.alert_count, 1);
  assert.deepEqual(report.alerts, [
    {
      code: 'SWEEP_TO_COLD_LIGHTNING_REQUIRED',
      scope: 'global',
      hot_float_sats: '600000',
      threshold_sats: '500000',
    },
  ]);
});

test('V07: float JSON number and negative satoshi string both fail with exit 2 INVALID_SATOSHI_AMOUNT', () => {
  const bA = makeB0();
  bA.mints[0].confirmed_proof_balance_sats = 123.45;
  assert.throws(
    () => A.auditSnapshotJson(JSON.stringify(bA)),
    (err: unknown) =>
      err instanceof A.SanitizedAuditError && err.code === 'INVALID_SATOSHI_AMOUNT' && err.exitCode === 2,
  );

  const bB = makeB0();
  bB.mints[0].confirmed_proof_balance_sats = '-1';
  assert.throws(
    () => A.auditSnapshotJson(JSON.stringify(bB)),
    (err: unknown) =>
      err instanceof A.SanitizedAuditError && err.code === 'INVALID_SATOSHI_AMOUNT' && err.exitCode === 2,
  );
});

test('V08: oversized input > 1_048_576 bytes throws sanitized RangeError INPUT_BYTE_LIMIT_EXCEEDED without JSON.parse', () => {
  const rawJson = `{"schema_version":1,"brand":"sats4tokens.com","padding":"${'A'.repeat(1_048_577)}"}`;
  let parseCalled = 0;
  assert.throws(
    () =>
      A.auditSnapshotJson(rawJson, {
        jsonParse: () => {
          parseCalled += 1;
          return {};
        },
      }),
    (err: unknown) =>
      err instanceof RangeError &&
      (err as { code?: string }).code === 'INPUT_BYTE_LIMIT_EXCEEDED' &&
      !err.message.includes('AAA'),
  );
  assert.equal(parseCalled, 0);

  const cliRes = runSubprocess(['-', '--json'], rawJson);
  assert.equal(cliRes.status, 2);
  assert.equal(cliRes.stderr, '');
  const out = JSON.parse(cliRes.stdout.trim()) as AuditReport;
  assert.equal(out.code, 'INPUT_BYTE_LIMIT_EXCEEDED');
  assert.equal(out.exit_code, 2);
});

test('V09: duplicate synthetic token secret triggers DOUBLE_SPEND_PROOF_COLLISION with byte-for-byte zero echo', () => {
  const sentinel = ['cashu', 'B_TEST_ONLY_REDACTION_SENTINEL'].join('');
  const b = makeB0();
  b.unspent_proofs[0].secret = sentinel;
  b.unspent_proofs[1].secret = sentinel;

  const cliRes = runSubprocess(['-', '--json'], JSON.stringify(b));
  assert.equal(cliRes.status, 1);
  assert.equal(cliRes.stderr, '');
  assert.equal(cliRes.stdout.includes(sentinel), false);
  assert.equal(cliRes.stdout.includes('cashuB'), false);
  const out = JSON.parse(cliRes.stdout.trim()) as AuditReport;
  assert.equal(out.code, 'DOUBLE_SPEND_PROOF_COLLISION');
  assert.equal(out.exit_code, 1);
});

test('V10: depth 1500 array throws sanitized RangeError JSON_DEPTH_EXCEEDED with zero JSON.parse and no stack trace', () => {
  const rawJson = '['.repeat(1500) + '0' + ']'.repeat(1500);
  let parseCalled = 0;
  assert.throws(
    () =>
      A.auditSnapshotJson(rawJson, {
        jsonParse: () => {
          parseCalled += 1;
          return [];
        },
      }),
    (err: unknown) =>
      err instanceof RangeError && (err as { code?: string }).code === 'JSON_DEPTH_EXCEEDED',
  );
  assert.equal(parseCalled, 0);

  const cliRes = runSubprocess(['-', '--json'], rawJson);
  assert.equal(cliRes.status, 2);
  assert.equal(cliRes.stderr, '');
  assert.doesNotMatch(cliRes.stdout, /\bat\s+\S+/);
  const out = JSON.parse(cliRes.stdout.trim()) as AuditReport;
  assert.equal(out.code, 'JSON_DEPTH_EXCEEDED');
  assert.equal(out.exit_code, 2);
});

// ============================================================================
// Exact BigInt Math, Solvency, Reserve Ratio, Stuck Melt & Concentration Rules
// ============================================================================

test('exact BigInt arithmetic detects 1-sat deficit above Number.MAX_SAFE_INTEGER (2^53 + 1)', () => {
  const b = makeB0();
  const safePlus1 = '9007199254740993'; // 2^53 + 1
  const safePlus2 = '9007199254740994'; // 2^53 + 2
  for (let i = 0; i < 3; i += 1) {
    b.mints[i].confirmed_proof_balance_sats = safePlus1;
    b.mints[i].safety_reserve_sats = safePlus1;
    b.mints[i].max_hot_float_sats = safePlus2;
    b.unspent_proofs[i].amount_sats = safePlus1;
  }
  b.policy = { max_hot_float_sats: '30000000000000000' };
  const passReport = A.auditSnapshotJson(JSON.stringify(b));
  assert.equal(passReport.exit_code, 0);
  assert.equal(passReport.total_confirmed_sats, '27021597764222979');

  // Bump m1 reserve by exactly 1 sat (to 2^53 + 2) -> Number would lose precision!
  b.mints[0].safety_reserve_sats = safePlus2;
  const failReport = A.auditSnapshotJson(JSON.stringify(b));
  assert.equal(failReport.exit_code, 1);
  assert.equal(failReport.code, 'INSOLVENT_RESERVE_DEFICIT');
  assert.equal(failReport.deficit_sats, '1');
});

test('stuck outbound melt quotes and customer change liabilities reduce solvency headroom; inbound quotes add to hot float', () => {
  const b = makeB0();
  b.pending_inbound_paid_quotes = [{ quote_id: 'qin1', mint_id: 'm1', amount_sats: '50000' }];
  b.pending_outbound_melt_quotes = [{ quote_id: 'qout1', mint_id: 'm1', amount_sats: '50000' }];
  b.mints[0].customer_change_liabilities_sats = '0';
  // m1 assets = 100000 + 50000 = 150000; obligations = 0 + 50000 + 100000 = 150000 -> PASS
  // total = 350000; m1 share = 150000*10000/350000 = 4285 bps > 4000 bps -> bump m2 & m3 so share <= 4000
  b.mints[1].confirmed_proof_balance_sats = '150000';
  b.unspent_proofs[1].amount_sats = '150000';
  b.mints[2].confirmed_proof_balance_sats = '150000';
  b.unspent_proofs[2].amount_sats = '150000';
  const ok = A.auditSnapshotJson(JSON.stringify(b));
  assert.equal(ok.exit_code, 0);
  assert.equal(ok.total_inbound_sats, '50000');
  assert.equal(ok.total_outbound_melt_sats, '50000');
  assert.equal(ok.total_hot_float_sats, '450000');

  // Add 1 sat change liability -> 1 sat deficit!
  b.mints[0].customer_change_liabilities_sats = '1';
  const insolvent = A.auditSnapshotJson(JSON.stringify(b));
  assert.equal(insolvent.exit_code, 1);
  assert.equal(insolvent.code, 'INSOLVENT_RESERVE_DEFICIT');
  assert.equal(insolvent.deficit_sats, '1');

  // Local deficit on m1 fails even if m2 has huge surplus (ecash is mint-scoped!)
  b.mints[1].confirmed_proof_balance_sats = '200000';
  b.unspent_proofs[1].amount_sats = '200000';
  const localDeficit = A.auditSnapshotJson(JSON.stringify(b));
  assert.equal(localDeficit.exit_code, 1);
  assert.equal(localDeficit.code, 'INSOLVENT_RESERVE_DEFICIT');
  assert.equal(localDeficit.deficit_sats, '1');
});

test('concentration floor (100000 sats), exact 4000 bps cap, and integer division (no rounding)', () => {
  // Below 100000 floor: 99999 total (60000 / 39999 -> 6000 bps) is allowed
  const belowFloor = makeB0();
  belowFloor.mints = belowFloor.mints.slice(0, 2);
  belowFloor.active_keysets = belowFloor.active_keysets.slice(0, 2);
  belowFloor.unspent_proofs = belowFloor.unspent_proofs.slice(0, 2);
  belowFloor.mints[0].confirmed_proof_balance_sats = '60000';
  belowFloor.mints[0].safety_reserve_sats = '60000';
  belowFloor.unspent_proofs[0].amount_sats = '60000';
  belowFloor.mints[1].confirmed_proof_balance_sats = '39999';
  belowFloor.mints[1].safety_reserve_sats = '39999';
  belowFloor.unspent_proofs[1].amount_sats = '39999';
  const belowRes = A.auditSnapshotJson(JSON.stringify(belowFloor));
  assert.equal(belowRes.exit_code, 0);
  assert.equal(belowRes.max_mint_share_bps, '6000');

  // At exact floor 100000: m1=40000 (4000 bps), m2=30000, m3=30000 -> PASS
  const exactCap = makeB0();
  const capVals = ['40000', '30000', '30000'];
  for (let i = 0; i < 3; i += 1) {
    exactCap.mints[i].confirmed_proof_balance_sats = capVals[i];
    exactCap.mints[i].safety_reserve_sats = capVals[i];
    exactCap.unspent_proofs[i].amount_sats = capVals[i];
  }
  const exactCapRes = A.auditSnapshotJson(JSON.stringify(exactCap));
  assert.equal(exactCapRes.exit_code, 0);
  assert.equal(exactCapRes.max_mint_share_bps, '4000');

  // Exact cross-multiplication rejects > 4000 bps even when integer division truncates to 4000!
  // 40001 / 100000 = 40.001% > 40% -> FAIL MINT_CONCENTRATION_BREACH
  const truncVals = ['40001', '30000', '29999'];
  for (let i = 0; i < 3; i += 1) {
    exactCap.mints[i].confirmed_proof_balance_sats = truncVals[i];
    exactCap.mints[i].safety_reserve_sats = truncVals[i];
    exactCap.unspent_proofs[i].amount_sats = truncVals[i];
  }
  const truncRes = A.auditSnapshotJson(JSON.stringify(exactCap));
  assert.equal(truncRes.exit_code, 1);
  assert.equal(truncRes.code, 'MINT_CONCENTRATION_BREACH');
  assert.equal(truncRes.max_mint_share_bps, '4000');

  // 40001 / 100001 = 40.0005999...% > 40% -> FAIL MINT_CONCENTRATION_BREACH (Astra W3-252 P1-1)
  const crossVals = ['40001', '30000', '30000'];
  for (let i = 0; i < 3; i += 1) {
    exactCap.mints[i].confirmed_proof_balance_sats = crossVals[i];
    exactCap.mints[i].safety_reserve_sats = crossVals[i];
    exactCap.unspent_proofs[i].amount_sats = crossVals[i];
  }
  const crossRes = A.auditSnapshotJson(JSON.stringify(exactCap));
  assert.equal(crossRes.exit_code, 1);
  assert.equal(crossRes.code, 'MINT_CONCENTRATION_BREACH');
  assert.equal(crossRes.max_mint_share_bps, '4000');

  // 40010 / 100000 = 4001 bps > 4000 -> FAIL MINT_CONCENTRATION_BREACH
  const breachVals = ['40010', '30000', '29990'];
  for (let i = 0; i < 3; i += 1) {
    exactCap.mints[i].confirmed_proof_balance_sats = breachVals[i];
    exactCap.mints[i].safety_reserve_sats = breachVals[i];
    exactCap.unspent_proofs[i].amount_sats = breachVals[i];
  }
  const breachRes = A.auditSnapshotJson(JSON.stringify(exactCap));
  assert.equal(breachRes.exit_code, 1);
  assert.equal(breachRes.code, 'MINT_CONCENTRATION_BREACH');
  assert.equal(breachRes.max_mint_share_bps, '4001');
});

test('spent_proof_y_points collision, per-mint sweep alert (without mint_id), omitted policy default, and healthy quorum checks', () => {
  // Spent Y point collision
  const spent = makeB0();
  spent.spent_proof_y_points = ['Y2'];
  const spentRes = A.auditSnapshotJson(JSON.stringify(spent));
  assert.equal(spentRes.exit_code, 1);
  assert.equal(spentRes.code, 'DOUBLE_SPEND_PROOF_COLLISION');
  assert.equal(JSON.stringify(spentRes).includes('Y2'), false);

  // Global sweep threshold boundary: exact 500000 passes with 0 alerts; 500001 triggers global sweep alert
  const exactGlobal = makeB0();
  const exactVals = ['200000', '150000', '150000'];
  for (let i = 0; i < 3; i += 1) {
    exactGlobal.mints[i].confirmed_proof_balance_sats = exactVals[i];
    exactGlobal.mints[i].safety_reserve_sats = exactVals[i];
    exactGlobal.unspent_proofs[i].amount_sats = exactVals[i];
  }
  const exactGlobalRes = A.auditSnapshotJson(JSON.stringify(exactGlobal));
  assert.equal(exactGlobalRes.exit_code, 0);
  assert.equal(exactGlobalRes.alert_count, 0);

  exactGlobal.mints[1].confirmed_proof_balance_sats = '150001';
  exactGlobal.mints[1].safety_reserve_sats = '150001';
  exactGlobal.unspent_proofs[1].amount_sats = '150001';
  const overGlobalRes = A.auditSnapshotJson(JSON.stringify(exactGlobal));
  assert.equal(overGlobalRes.exit_code, 0);
  assert.equal(overGlobalRes.alert_count, 1);
  assert.equal(overGlobalRes.alerts?.[0]?.scope, 'global');

  // Per-mint sweep alert without global sweep & omitted policy default (500000)
  const mintSweep = makeB0();
  delete mintSweep.policy;
  mintSweep.mints[0].max_hot_float_sats = '99999'; // hot_m = 100000 > 99999
  const sweepRes = A.auditSnapshotJson(JSON.stringify(mintSweep));
  assert.equal(sweepRes.exit_code, 0);
  assert.equal(sweepRes.policy_max_hot_float_sats, '500000');
  assert.equal(sweepRes.alert_count, 1);
  assert.deepEqual(sweepRes.alerts, [
    {
      code: 'SWEEP_TO_COLD_LIGHTNING_REQUIRED',
      scope: 'mint',
      hot_float_sats: '100000',
      threshold_sats: '99999',
    },
  ]);
  assert.equal(JSON.stringify(sweepRes).includes('m1'), false);

  // Quorum breach: 2 mints where m2 has zero active keysets -> healthy_mint_count = 1 < 2
  const quorum = makeB0();
  quorum.mints = quorum.mints.slice(0, 2);
  quorum.mints[0].confirmed_proof_balance_sats = '40000';
  quorum.mints[0].safety_reserve_sats = '40000';
  quorum.mints[1].confirmed_proof_balance_sats = '0';
  quorum.mints[1].safety_reserve_sats = '0';
  quorum.active_keysets = [{ keyset_id: 'k1', mint_id: 'm1' }];
  quorum.unspent_proofs = [
    { secret: 'S1', y_point: 'Y1', amount_sats: '40000', keyset_id: 'k1', mint_id: 'm1' },
  ];
  const quorumRes = A.auditSnapshotJson(JSON.stringify(quorum));
  assert.equal(quorumRes.exit_code, 1);
  assert.equal(quorumRes.code, 'INSUFFICIENT_HEALTHY_MINT_QUORUM');
  assert.equal(quorumRes.healthy_mint_count, 1);

  // Single mint below concentration floor also hits INSUFFICIENT_HEALTHY_MINT_QUORUM
  const oneMint = makeB0();
  oneMint.mints = [oneMint.mints[0]];
  oneMint.mints[0].confirmed_proof_balance_sats = '50000';
  oneMint.mints[0].safety_reserve_sats = '50000';
  oneMint.active_keysets = [oneMint.active_keysets[0]];
  oneMint.unspent_proofs = [
    { secret: 'S1', y_point: 'Y1', amount_sats: '50000', keyset_id: 'k1', mint_id: 'm1' },
  ];
  const oneMintRes = A.auditSnapshotJson(JSON.stringify(oneMint));
  assert.equal(oneMintRes.exit_code, 1);
  assert.equal(oneMintRes.code, 'INSUFFICIENT_HEALTHY_MINT_QUORUM');
});

// ============================================================================
// Reconciliation, Keyset Drift, Schema, Satoshi, JSON Preflight & FD Hardening
// ============================================================================

test('ledger balance reconciliation mismatch exits 2 with LEDGER_BALANCE_MISMATCH', () => {
  const b = makeB0();
  b.mints[0].confirmed_proof_balance_sats = '100001';
  assert.throws(
    () => A.auditSnapshotJson(JSON.stringify(b)),
    (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'LEDGER_BALANCE_MISMATCH',
  );
});

test('keyset drift, cross-mint keyset binding, duplicate IDs, and inactive mint states fail closed with exit 2', () => {
  const cases: Array<[string, (b: SnapshotShape) => void, string]> = [
    [
      'keyset in both active and frozen',
      (b) => {
        b.frozen_keyset_ids = ['k1'];
      },
      'KEYSET_DRIFT_CONFLICT',
    ],
    [
      'duplicate active keyset_id',
      (b) => {
        b.active_keysets.push({ keyset_id: 'k1', mint_id: 'm1' });
      },
      'DUPLICATE_KEYSET_ID',
    ],
    [
      'duplicate frozen keyset_id',
      (b) => {
        b.frozen_keyset_ids = ['kf', 'kf'];
      },
      'DUPLICATE_KEYSET_ID',
    ],
    [
      'active keyset references unknown mint',
      (b) => {
        b.active_keysets.push({ keyset_id: 'k4', mint_id: 'missing' });
      },
      'UNKNOWN_MINT_REFERENCE',
    ],
    [
      'proof uses active keyset belonging to a different mint',
      (b) => {
        b.unspent_proofs[0].keyset_id = 'k2';
      },
      'KEYSET_MINT_MISMATCH',
    ],
    [
      'proof references unknown keyset',
      (b) => {
        b.unspent_proofs[0].keyset_id = 'kunknown';
      },
      'UNKNOWN_KEYSET_REFERENCE',
    ],
    [
      'duplicate mint_id',
      (b) => {
        b.mints.push({ ...b.mints[0] });
      },
      'DUPLICATE_MINT_ID',
    ],
    [
      'inactive mint state',
      (b) => {
        b.mints[0].state = 'paused';
      },
      'INACTIVE_MINT_FORBIDDEN',
    ],
    [
      'duplicate inbound quote_id',
      (b) => {
        b.pending_inbound_paid_quotes = [
          { quote_id: 'q1', mint_id: 'm1', amount_sats: '1' },
          { quote_id: 'q1', mint_id: 'm2', amount_sats: '1' },
        ];
      },
      'DUPLICATE_QUOTE_ID',
    ],
    [
      'duplicate outbound quote_id',
      (b) => {
        b.pending_outbound_melt_quotes = [
          { quote_id: 'q1', mint_id: 'm1', amount_sats: '1' },
          { quote_id: 'q1', mint_id: 'm2', amount_sats: '1' },
        ];
      },
      'DUPLICATE_QUOTE_ID',
    ],
    [
      'outbound quote references unknown mint',
      (b) => {
        b.pending_outbound_melt_quotes = [{ quote_id: 'q1', mint_id: 'm99', amount_sats: '1' }];
      },
      'UNKNOWN_MINT_REFERENCE',
    ],
  ];

  for (const [label, mutate, expectedCode] of cases) {
    const b = makeB0();
    mutate(b);
    assert.throws(
      () => A.auditSnapshotJson(JSON.stringify(b)),
      (err: unknown) => err instanceof A.SanitizedAuditError && err.code === expectedCode,
      label,
    );
  }
});

test('strict satoshi validator rejects numbers, NaN, Infinity, exponents, signs, leading zeros, spaces, and huge digit strings', () => {
  const badValues: unknown[] = [
    0,
    100,
    123.45,
    NaN,
    Infinity,
    -Infinity,
    null,
    true,
    {},
    '',
    'NaN',
    'Infinity',
    '-Infinity',
    '-1',
    '+1',
    '00',
    '001',
    '1e3',
    '1.0',
    ' 100',
    '100 ',
    '1_000',
    '9'.repeat(65),
  ];
  for (const bad of badValues) {
    assert.throws(
      () => A.parseSatoshiString(bad),
      (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'INVALID_SATOSHI_AMOUNT',
      `expected rejection for ${String(bad)}`,
    );
  }
  assert.equal(A.parseSatoshiString('0'), 0n);
  assert.equal(A.parseSatoshiString('9'.repeat(64)), BigInt('9'.repeat(64)));

  // Raw JSON 1e999999 parses to Infinity -> rejected by schema validation
  const rawInf = JSON.stringify(makeB0()).replace('"100000"', '1e999999');
  assert.throws(
    () => A.auditSnapshotJson(rawInf),
    (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'INVALID_SATOSHI_AMOUNT',
  );
});

test('iterative JSON preflight rejects duplicate keys (raw & escaped), depth > 64, trailing data, and malformed tokens', () => {
  // Depth 64 succeeds for both arrays and objects; depth 65 throws RangeError JSON_DEPTH_EXCEEDED
  assert.doesNotThrow(() => A.preflightScanJson('['.repeat(64) + '0' + ']'.repeat(64)));
  assert.throws(
    () => A.preflightScanJson('['.repeat(65) + '0' + ']'.repeat(65)),
    (err: unknown) => err instanceof RangeError && (err as { code?: string }).code === 'JSON_DEPTH_EXCEEDED',
  );
  const obj64 = '{"a":'.repeat(63) + '{}' + '}'.repeat(63);
  const obj65 = '{"a":'.repeat(64) + '{}' + '}'.repeat(64);
  assert.doesNotThrow(() => A.preflightScanJson(obj64));
  assert.throws(
    () => A.preflightScanJson(obj65),
    (err: unknown) => err instanceof RangeError && (err as { code?: string }).code === 'JSON_DEPTH_EXCEEDED',
  );

  // Duplicate raw key, unicode-escaped key, and surrogate-pair emoji key
  for (const dupJson of [
    '{"a":1,"a":2}',
    '{"brand":"sats4tokens.com","\\u0062rand":"other.com"}',
    '{"\\uD83D\\uDE00":1,"😀":2}',
    '{"nested":{"x":1,"\\u0078":2}}',
  ]) {
    assert.throws(
      () => A.preflightScanJson(dupJson),
      (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'DUPLICATE_JSON_KEY',
      dupJson,
    );
  }

  // Malformed JSON inputs
  for (const badJson of [
    '',
    '   ',
    '{}{}',
    '{} 1',
    '{"a":1,}',
    '[1,]',
    '{"a":NaN}',
    '{"a":Infinity}',
    '{"a":01}',
    '{"a":.5}',
    '{"a":1.}',
    '{"a":1e+}',
    '{"a":"\\x41"}',
    '{"a":"\\uD800"}',
    '{"a":"\u0001"}',
  ]) {
    assert.throws(
      () => A.preflightScanJson(badJson),
      (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'INVALID_JSON',
      badJson,
    );
  }
});

test('brand airgap, schema allowlist, forbidden metadata, and REPORT_REDACTION_FAILURE safety gate', () => {
  const wrongBrand = makeB0();
  wrongBrand.brand = 'evil.example';
  assert.throws(
    () => A.auditSnapshotJson(JSON.stringify(wrongBrand)),
    (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'BRAND_AIRGAP_VIOLATION',
  );

  const wrongVer = makeB0();
  wrongVer.schema_version = 2;
  assert.throws(
    () => A.auditSnapshotJson(JSON.stringify(wrongVer)),
    (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'INVALID_SCHEMA_VERSION',
  );

  for (const forbiddenKey of ['currency', 'fiat', 'exchange_rate', 'invoice', 'macaroon', 'nwc_uri', 'cashuB']) {
    const b = makeB0();
    b[forbiddenKey] = 'x';
    assert.throws(
      () => A.auditSnapshotJson(JSON.stringify(b)),
      (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'FORBIDDEN_FIELD',
      forbiddenKey,
    );
  }

  const unknownKey = makeB0();
  unknownKey.unexpected_extra = 1;
  assert.throws(
    () => A.auditSnapshotJson(JSON.stringify(unknownKey)),
    (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'UNKNOWN_FIELD',
  );

  // __proto__ own property must be rejected rather than silently ignored
  const protoRaw = JSON.stringify(makeB0()).replace('{', '{"__proto__":{"x":1},');
  assert.throws(
    () => A.auditSnapshotJson(protoRaw),
    (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'UNKNOWN_FIELD',
  );

  // Forbidden data inside identifier fields
  for (const badId of [
    'nostr+walletconnect://relay.example',
    'lnbc1000n1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdpl2pkx2ctnv5sxxmmwwd5kgetjypeh2ursdae8g6twvus8g6twvus8g6twvus8g6twvus8g6twvus8gpq',
    'cashuB_leak_attempt_123',
    'USD',
  ]) {
    const b = makeB0();
    b.mints[0].mint_id = badId;
    assert.throws(
      () => A.auditSnapshotJson(JSON.stringify(b)),
      (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'FORBIDDEN_DATA_IN_IDENTIFIER',
    );
  }

  // serializeSafeReport fallback replaces leaked payload with REPORT_REDACTION_FAILURE
  for (const leak of [
    { status: 'FAIL', code: ['cashu', 'B_LEAK_TOKEN_1234'].join(''), exit_code: 1 },
    { status: 'FAIL', code: 'nostr+walletconnect://host', exit_code: 1 },
    { status: 'FAIL', code: 'a'.repeat(64), exit_code: 1 },
  ]) {
    const safe = JSON.parse(A.serializeSafeReport(leak)) as AuditReport;
    assert.equal(safe.status, 'ERROR');
    assert.equal(safe.code, 'REPORT_REDACTION_FAILURE');
    assert.equal(safe.exit_code, 2);
  }
});

test('fail-closed O_NOFOLLOW | O_NONBLOCK file reads reject symlinks, dangling symlinks, FIFOs, directories, bad UTF-8, BOM, and oversized files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-solvency-fd-'));
  try {
    const validFile = path.join(dir, 'valid.json');
    fs.writeFileSync(validFile, JSON.stringify(makeB0()), 'utf8');
    assert.equal(A.auditSnapshotFile(validFile).exit_code, 0);

    // 1. Symlink to valid file -> SYMLINK_FORBIDDEN
    const symFile = path.join(dir, 'link.json');
    fs.symlinkSync(validFile, symFile);
    assert.throws(
      () => A.auditSnapshotFile(symFile),
      (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'SYMLINK_FORBIDDEN',
    );

    // 2. Dangling symlink -> SYMLINK_FORBIDDEN
    const dangling = path.join(dir, 'dangling.json');
    fs.symlinkSync(path.join(dir, 'missing.json'), dangling);
    assert.throws(
      () => A.auditSnapshotFile(dangling),
      (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'SYMLINK_FORBIDDEN',
    );

    // 3. FIFO named pipe -> immediate NON_REGULAR_FILE without blocking
    const fifo = path.join(dir, 'fifo.json');
    execFileSync('mkfifo', [fifo]);
    assert.throws(
      () => A.auditSnapshotFile(fifo),
      (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'NON_REGULAR_FILE',
    );

    // 4. Directory -> NON_REGULAR_FILE
    const subDir = path.join(dir, 'subdir');
    fs.mkdirSync(subDir);
    assert.throws(
      () => A.auditSnapshotFile(subDir),
      (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'NON_REGULAR_FILE',
    );

    // 5. Invalid UTF-8 -> INVALID_UTF8
    const badUtf8 = path.join(dir, 'bad-utf8.json');
    fs.writeFileSync(badUtf8, Buffer.from([0x7b, 0xff, 0xfe, 0x7d]));
    assert.throws(
      () => A.auditSnapshotFile(badUtf8),
      (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'INVALID_UTF8',
    );

    // 6. UTF-8 BOM -> INVALID_JSON (must not be silently stripped)
    const bomFile = path.join(dir, 'bom.json');
    fs.writeFileSync(bomFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(makeB0()), 'utf8')]));
    assert.throws(
      () => A.auditSnapshotFile(bomFile),
      (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'INVALID_JSON',
    );

    // 7. Exact MAX_INPUT_BYTES (1_048_576) file passes; 1_048_577 bytes -> RangeError INPUT_BYTE_LIMIT_EXCEEDED
    const baseStr = JSON.stringify(makeB0());
    const exactMaxBuf = Buffer.concat([
      Buffer.from(baseStr, 'utf8'),
      Buffer.alloc(A.MAX_INPUT_BYTES - Buffer.byteLength(baseStr, 'utf8'), 0x20),
    ]);
    assert.equal(exactMaxBuf.byteLength, A.MAX_INPUT_BYTES);
    const exactFile = path.join(dir, 'exact-max.json');
    fs.writeFileSync(exactFile, exactMaxBuf);
    assert.equal(A.auditSnapshotFile(exactFile).exit_code, 0);
    assert.equal(A.auditSnapshotBuffer(exactMaxBuf).exit_code, 0);

    const bigFile = path.join(dir, 'big.json');
    fs.writeFileSync(bigFile, `{"schema_version":1,"brand":"sats4tokens.com","padding":"${'A'.repeat(1_048_577)}"}`);
    assert.throws(
      () => A.auditSnapshotFile(bigFile),
      (err: unknown) => err instanceof RangeError && (err as { code?: string }).code === 'INPUT_BYTE_LIMIT_EXCEEDED',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// CLI Modes (--self-test, --input, --json, positional, stdin, --help)
// ============================================================================

test('CLI supports --self-test --json, --input, positional file, stdin -, --help, and fails closed on bad flags without echo', async () => {
  const { stdout: selfStdout } = await execFileAsync(process.execPath, [SCRIPT_PATH, '--self-test', '--json']);
  const selfReport = JSON.parse(selfStdout.trim()) as SelfTestReport;
  assert.equal(selfReport.status, 'PASS');
  assert.equal(selfReport.exit_code, 0);
  assert.equal(selfReport.passed_count, 10);
  assert.equal(selfReport.total_count, 10);
  assert.equal(selfStdout.includes('REDACTION_SENTINEL'), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-solvency-cli-'));
  try {
    const okPath = path.join(dir, 'ok.json');
    fs.writeFileSync(okPath, JSON.stringify(makeB0()), 'utf8');

    const resInput = runSubprocess(['--input', okPath, '--json']);
    assert.equal(resInput.status, 0);
    assert.equal((JSON.parse(resInput.stdout.trim()) as AuditReport).code, 'SOLVENCY_AUDIT_PASSED');

    const resPos = runSubprocess([okPath]);
    assert.equal(resPos.status, 0);
    assert.equal((JSON.parse(resPos.stdout.trim()) as AuditReport).status, 'PASS');

    const resHelp = runSubprocess(['--help']);
    assert.equal(resHelp.status, 0);
    assert.match(resHelp.stdout, /--self-test/);

    const badArgSecret = ['cashu', 'B_CLI_ARG_SECRET_TEST'].join('');
    const resBadArg = runSubprocess([`--bogus=${badArgSecret}`]);
    assert.equal(resBadArg.status, 2);
    assert.equal(resBadArg.stdout.includes(badArgSecret), false);
    assert.equal((JSON.parse(resBadArg.stdout.trim()) as AuditReport).code, 'INVALID_ARGUMENTS');

    // Oversized stream rejected cleanly via runCli
    const bigChunk = Buffer.alloc(1_048_577, 0x41);
    const cliStreamRes = await A.runCli(['--input', '-', '--json'], {
      stdin: Readable.from([bigChunk]),
    });
    assert.equal(cliStreamRes.code, 2);
    assert.equal((JSON.parse(cliStreamRes.stdout.trim()) as AuditReport).code, 'INPUT_BYTE_LIMIT_EXCEEDED');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Performance Gate (< 50 ms on 100 KB+ adversarial inputs)
// ============================================================================

test('100 KB+ valid and adversarial inputs execute strictly in linear time (< 50 ms)', () => {
  const proofs: Array<Record<string, unknown>> = [];
  const mintSums = [0n, 0n, 0n];
  for (let i = 0; i < 950; i += 1) {
    const idx = i % 3;
    const amt = BigInt(100 + (i % 7));
    mintSums[idx] += amt;
    proofs.push({
      secret: `SYNTHETIC_PERF_SECRET_${String(i).padStart(8, '0')}`,
      y_point: `Y_PERF_${String(i).padStart(10, '0')}`,
      amount_sats: amt.toString(),
      keyset_id: `k${idx + 1}`,
      mint_id: `m${idx + 1}`,
    });
  }
  const snap100k = makeB0();
  for (let idx = 0; idx < 3; idx += 1) {
    snap100k.mints[idx].confirmed_proof_balance_sats = mintSums[idx].toString();
    snap100k.mints[idx].safety_reserve_sats = mintSums[idx].toString();
  }
  snap100k.unspent_proofs = proofs;

  const validBuf = Buffer.from(JSON.stringify(snap100k), 'utf8');
  assert.ok(validBuf.byteLength > 100_000, `expected > 100 KB fixture, got ${validBuf.byteLength}`);

  const t0 = performance.now();
  const validRes = A.auditSnapshotBuffer(validBuf);
  const validMs = performance.now() - t0;
  assert.equal(validRes.exit_code, 0);
  assert.ok(validMs < 50, `100 KB valid snapshot took ${validMs.toFixed(2)} ms (>= 50 ms)`);

  // 105 KB adversarial token-like string
  const advRedosBuf = Buffer.from(
    JSON.stringify({
      schema_version: 1,
      brand: 'sats4tokens.com',
      extra: ['cashu', 'B', 'A'.repeat(105_000)].join(''),
    }),
    'utf8',
  );
  const t1 = performance.now();
  assert.throws(() => A.auditSnapshotBuffer(advRedosBuf), (e: unknown) => e instanceof A.SanitizedAuditError);
  const redosMs = performance.now() - t1;
  assert.ok(redosMs < 50, `105 KB adversarial string took ${redosMs.toFixed(2)} ms (>= 50 ms)`);

  // 103 KB depth-1500 adversarial input
  const advDepthBuf = Buffer.from('['.repeat(1500) + '0' + ']'.repeat(1500) + ' '.repeat(100_000), 'utf8');
  const t2 = performance.now();
  assert.throws(() => A.auditSnapshotBuffer(advDepthBuf), (e: unknown) => e instanceof RangeError);
  const depthMs = performance.now() - t2;
  assert.ok(depthMs < 50, `103 KB depth-1500 took ${depthMs.toFixed(2)} ms (>= 50 ms)`);
});

// ============================================================================
// Security Hardening Regressions (ReDoS, Hex-Case Y-Point, maxBytes, Currency)
// ============================================================================

test('linear-time hex-secret redactor prevents 100 KB zero-run ReDoS while still blocking 64+ hex runs', () => {
  const zeroPayload = '0'.repeat(100_000);
  const t0 = performance.now();
  assert.equal(A.assertSafeSerializedReport(zeroPayload), zeroPayload);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 50, `100 KB zero-run took ${elapsedMs.toFixed(2)} ms (>= 50 ms)`);

  // 64+ hex runs containing at least one [a-f] must still be rejected
  for (const hexLeak of ['a'.repeat(64), `${'0'.repeat(63)}f`, `${'0'.repeat(64)}A`]) {
    assert.throws(
      () => A.assertSafeSerializedReport(hexLeak),
      (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'REPORT_REDACTION_FAILURE',
    );
  }
});

test('case-variant secp256k1 y_point hex triggers DOUBLE_SPEND_PROOF_COLLISION and non-printable y_point / NUL secret fail closed', () => {
  const lowerY = `02${'a'.repeat(64)}`;
  const upperY = `02${'A'.repeat(64)}`;

  // Case 1: unspent proof uses uppercase hex matching lowercase spent_proof_y_points
  const bSpent = makeB0();
  bSpent.spent_proof_y_points = [lowerY];
  bSpent.unspent_proofs[0].y_point = upperY;
  const spentRes = A.auditSnapshotJson(JSON.stringify(bSpent));
  assert.equal(spentRes.exit_code, 1);
  assert.equal(spentRes.code, 'DOUBLE_SPEND_PROOF_COLLISION');

  // Case 2: two unspent proofs share the same curve point in mixed hex case
  const bDup = makeB0();
  bDup.unspent_proofs[0].y_point = `03${'ab'.repeat(32)}`;
  bDup.unspent_proofs[1].y_point = `03${'AB'.repeat(32)}`;
  const dupRes = A.auditSnapshotJson(JSON.stringify(bDup));
  assert.equal(dupRes.exit_code, 1);
  assert.equal(dupRes.code, 'DOUBLE_SPEND_PROOF_COLLISION');

  // Case 3: whitespace, NUL, or Unicode zero-width confusable in y_point fails closed with INVALID_Y_POINT
  for (const badY of ['Y1 ', ' Y1', 'Y1\n', 'Y1\u0000', 'Y1\u200b']) {
    const bBadY = makeB0();
    bBadY.unspent_proofs[0].y_point = badY;
    assert.throws(
      () => A.auditSnapshotJson(JSON.stringify(bBadY)),
      (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'INVALID_Y_POINT',
    );
  }

  // Case 4: NUL byte in proof secret fails closed with INVALID_PROOF_SECRET
  const bNulSecret = makeB0();
  bNulSecret.unspent_proofs[0].secret = 'SYNTHETIC\u0000SECRET';
  assert.throws(
    () => A.auditSnapshotJson(JSON.stringify(bNulSecret)),
    (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'INVALID_PROOF_SECRET',
  );
});

test('maxBytes boundary validation across buffer/JSON/stream helpers and CNY/RMB identifier redaction', async () => {
  const validBuf = Buffer.from(JSON.stringify(makeB0()), 'utf8');
  const validJson = validBuf.toString('utf8');

  for (const badMax of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, A.MAX_INPUT_BYTES + 1, 1.5]) {
    assert.throws(
      () => A.decodeUtf8Buffer(validBuf, badMax),
      (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'INVALID_ARGUMENTS',
    );
    assert.throws(
      () => A.parseStrictSnapshotJson(validJson, { maxBytes: badMax }),
      (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'INVALID_ARGUMENTS',
    );
    await assert.rejects(
      () => A.readBoundedStreamBytes(Readable.from([validBuf]), badMax),
      (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'INVALID_ARGUMENTS',
    );
  }

  for (const cur of ['CNY', 'RMB']) {
    const bCur = makeB0();
    bCur.mints[0].mint_id = cur;
    assert.throws(
      () => A.auditSnapshotJson(JSON.stringify(bCur)),
      (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'FORBIDDEN_DATA_IN_IDENTIFIER',
    );
    assert.throws(
      () => A.assertSafeSerializedReport(JSON.stringify({ code: cur })),
      (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'REPORT_REDACTION_FAILURE',
    );
  }
});

test('Astra W3-252 P1-2, P1-3, P1-4(CJK astral), and P2-1: parent symlinks, .. traversal, depth/bytes caps, astral CJK, and zero-obligation coverage', () => {
  // P1-3: public API rejects maxDepth > 64 and maxBytes > MAX_INPUT_BYTES
  const rawValid = JSON.stringify(makeB0());
  for (const badDepth of [0, -1, 65, 512, Number.NaN]) {
    assert.throws(
      () => A.preflightScanJson(rawValid, badDepth),
      (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'INVALID_ARGUMENTS',
    );
    assert.throws(
      () => A.parseStrictSnapshotJson(rawValid, { maxDepth: badDepth }),
      (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'INVALID_ARGUMENTS',
    );
    assert.throws(
      () => A.auditSnapshotJson(rawValid, { maxDepth: badDepth }),
      (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'INVALID_ARGUMENTS',
    );
  }
  assert.throws(
    () => A.auditSnapshotJson(rawValid, { maxBytes: A.MAX_INPUT_BYTES + 1 }),
    (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'INVALID_ARGUMENTS',
  );
  assert.throws(
    () => A.auditSnapshotBuffer(Buffer.from(rawValid, 'utf8'), { maxBytes: A.MAX_INPUT_BYTES + 1 }),
    (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'INVALID_ARGUMENTS',
  );

  // P1-4: astral CJK Extension B (U+20000) caught by redaction scanner without literal CJK in test/source
  const astralHan = String.fromCodePoint(0x20000);
  assert.throws(
    () => A.assertSafeSerializedReport(JSON.stringify({ code: astralHan })),
    (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'REPORT_REDACTION_FAILURE',
  );

  // P2-1: zero obligations -> zero_obligations=true & reserve_coverage_bps=null (never fake "10000" on 0/0)
  const zeroSnap = makeB0();
  for (let i = 0; i < 3; i += 1) {
    zeroSnap.mints[i].confirmed_proof_balance_sats = '0';
    zeroSnap.mints[i].safety_reserve_sats = '0';
    zeroSnap.mints[i].customer_change_liabilities_sats = '0';
  }
  zeroSnap.unspent_proofs = [];
  const zeroRes = A.auditSnapshotJson(JSON.stringify(zeroSnap));
  assert.equal(zeroRes.exit_code, 0);
  assert.equal(zeroRes.zero_obligations, true);
  assert.equal(zeroRes.reserve_coverage_bps, null);

  const posNoOblig = makeB0();
  for (let i = 0; i < 3; i += 1) {
    posNoOblig.mints[i].safety_reserve_sats = '0';
    posNoOblig.mints[i].customer_change_liabilities_sats = '0';
  }
  const posNoObligRes = A.auditSnapshotJson(JSON.stringify(posNoOblig));
  assert.equal(posNoObligRes.exit_code, 0);
  assert.equal(posNoObligRes.zero_obligations, true);
  assert.equal(posNoObligRes.reserve_coverage_bps, null);

  const normalRes = A.auditSnapshotJson(rawValid);
  assert.equal(normalRes.zero_obligations, false);
  assert.equal(normalRes.reserve_coverage_bps, '10000');

  // P1-2: parent symlink directory and raw '..' traversal rejected fail-closed while macOS /tmp & /var work
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-solvency-parent-'));
  try {
    const realSub = path.join(dir, 'real');
    fs.mkdirSync(realSub);
    const snapFile = path.join(realSub, 'snap.json');
    fs.writeFileSync(snapFile, rawValid, 'utf8');
    assert.equal(A.auditSnapshotFile(snapFile).exit_code, 0);

    // Symlink in parent directory -> SYMLINK_FORBIDDEN
    const symDir = path.join(dir, 'symdir');
    fs.symlinkSync(realSub, symDir);
    assert.throws(
      () => A.auditSnapshotFile(path.join(symDir, 'snap.json')),
      (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'SYMLINK_FORBIDDEN',
    );

    // Raw '..' traversal -> PATH_TRAVERSAL_FORBIDDEN (string concat preserves raw '..' vs path.join)
    assert.throws(
      () => A.auditSnapshotFile(`${realSub}/../real/snap.json`),
      (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'PATH_TRAVERSAL_FORBIDDEN',
    );
    assert.throws(
      () => A.auditSnapshotFile('../outside/snap.json'),
      (err: unknown) => err instanceof A.SanitizedAuditError && err.code === 'PATH_TRAVERSAL_FORBIDDEN',
    );

    // /tmp path on macOS still works cleanly
    const tmpSnap = path.join('/tmp', `s4t-alias-test-${process.pid}.json`);
    fs.writeFileSync(tmpSnap, rawValid, 'utf8');
    try {
      assert.equal(A.auditSnapshotFile(tmpSnap).exit_code, 0);
    } finally {
      fs.rmSync(tmpSnap, { force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
