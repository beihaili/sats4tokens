import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { sign, signed, signingString, verify } from '../src/epay.ts';
import { merchantsFromEnv, merchantKey, submitMerchant, type Merchant } from '../src/merchants.ts';
import { Ledger, checkSubmit, emptyLedger, fsyncDir, isSafeNotifyUrl, makeOrder } from '../src/ledger.ts';
import {
  MAX_UPSTREAM_ERROR_BYTES,
  createGatewayServer,
  readBoundedText,
  resolveMintUrl,
  sanitizeLogSnippet,
  type GatewayLike,
  type ShopLike,
} from '../src/gateway-server.ts';
import { challengeFor, checkChallenge } from '../src/btcproof.ts';
import { KeyShop, MAX_ALIAS_SUFFIX_LEN, aliasSuffixFromEnv, aliasesOf, validateAliasSuffixPattern } from '../src/keyshop.ts';
import { Network } from '../src/upstreams.ts';

const DISABLED_INTERVALS = {
  gwTickMs: 0,
  notifyMs: 0,
  bitcoinScanMs: 0,
  stableTickMs: 0,
  autoTopupMs: 0,
  funnelFlushMs: 0,
  poolCheckMs: 0,
};

function stubGateway(over: Partial<GatewayLike> = {}): GatewayLike {
  return {
    mintUrl: 'https://mint.example.test',
    mintReady: true,
    mintError: undefined,
    balance: () => 0,
    watch: () => {},
    serial: (fn) => fn(),
    ensureQuote: async () => { throw new Error('unused'); },
    payWithToken: async () => { throw new Error('unused'); },
    withdrawAsToken: async () => { throw new Error('unused'); },
    checkSoon: () => {},
    tick: async () => {},
    ...over,
  };
}

function stubShop(url: string): ShopLike {
  return {
    url,
    pool: async () => ({ quota: 100, owed: 0, available: 100 }),
    balance: async () => ({ used: 0, remaining: 10, exhausted: false }),
    models: async () => [],
    usage: async () => ({ used: 0, remaining: 10, calls: [], totalCalls: 0 }),
    createKey: async () => { throw new Error('unused'); },
    topUp: async () => undefined,
    remaining: async () => 10,
    freeToken: async () => ({ id: 1, key: 'sk-free-test-key-0001' }),
    resetFreeToken: async () => ({ status: 1 }),
    recentCalls: async () => [],
  };
}

// ------------------------------------------------------------------ Fix 1: EPay empty/short key forgery (W3-333 P1-2)

test('W30 Fix 1 (W3-333 P1-2): epay sign/verify and merchants hard-reject empty, whitespace, and short-in-prod keys', async () => {
  const baseParams = {
    pid: '1001',
    type: 'bitcoin',
    out_trade_no: 'FORGE-001',
    notify_url: 'https://merchant.example/cb',
    return_url: 'https://merchant.example/ret',
    name: 'Top-up',
    money: '10.00',
  };

  // sign() must refuse empty and whitespace-only keys.
  assert.throws(() => sign(baseParams, ''), /must not be empty/i);
  assert.throws(() => sign(baseParams, '   \t\n '), /must not be empty/i);

  // Even when attacker computes exact MD5(signingString + "") or MD5(signingString + "   "), verify() MUST return false.
  const emptyForgeSig = crypto.createHash('md5').update(signingString(baseParams) + '').digest('hex');
  const wsForgeSig = crypto.createHash('md5').update(signingString(baseParams) + '   ').digest('hex');
  assert.equal(verify({ ...baseParams, sign: emptyForgeSig, sign_type: 'MD5' }, ''), false);
  assert.equal(verify({ ...baseParams, sign: wsForgeSig, sign_type: 'MD5' }, '   '), false);

  // submitMerchant() and merchantKey() must reject empty/whitespace keys even if Map was built manually.
  const forgedMap = new Map<string, Merchant>([
    ['1001', { pid: '1001', key: '', fiat: 'eur' }],
    ['1002', { pid: '1002', key: '   \t ', fiat: 'eur' }],
  ]);
  assert.equal(submitMerchant(forgedMap, { ...baseParams, pid: '1001', sign: emptyForgeSig, sign_type: 'MD5' }), undefined);
  assert.equal(submitMerchant(forgedMap, { ...baseParams, pid: '1002', sign: wsForgeSig, sign_type: 'MD5' }), undefined);
  const o1 = makeOrder(baseParams, { fiat: 'eur', btcPrice: 100_000, now: 1000, ttlMs: 60_000 });
  assert.throws(() => merchantKey(forgedMap, o1), /Merchant unavailable/);
  assert.throws(() => merchantKey(forgedMap, { ...o1, pid: '1002' }), /Merchant unavailable/);

  // merchantsFromEnv() rejects missing, empty, whitespace EPAY_KEY, short prod EPAY_KEY (<16), and 32-space extra key.
  assert.throws(() => merchantsFromEnv({}), /EPAY_KEY/);
  assert.throws(() => merchantsFromEnv({ EPAY_KEY: '' }), /EPAY_KEY/);
  assert.throws(() => merchantsFromEnv({ EPAY_KEY: '   \t ' }), /EPAY_KEY/);
  assert.throws(
    () => merchantsFromEnv({ NODE_ENV: 'production', EPAY_KEY: 'too-short-15chr' }),
    /at least 16 characters/i,
  );
  assert.equal(merchantsFromEnv({ NODE_ENV: 'production', EPAY_KEY: 'exact-16-char-ky' }).get('1001')?.key, 'exact-16-char-ky');
  assert.throws(
    () =>
      merchantsFromEnv({
        EPAY_KEY: 'valid-primary-key-0123456789',
        EPAY_MERCHANTS: JSON.stringify([
          {
            pid: '1002',
            key: ' '.repeat(32),
            fiat: 'usd',
            notifyUrl: 'https://m2.example/notify',
            returnUrl: 'https://m2.example/return',
          },
        ]),
      }),
    /Invalid merchant configuration/,
  );

  // createGatewayServer() rejects whitespace EPAY_KEY and <16-char production EPAY_KEY at startup.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-w30-fix1-'));
  try {
    await assert.rejects(
      () =>
        createGatewayServer({
          env: { EPAY_KEY: '   \t ', DATA_DIR: path.join(dir, 'ws') },
          gateway: stubGateway(),
          intervals: DISABLED_INTERVALS,
        }),
      /EPAY_KEY/,
    );
    await assert.rejects(
      () =>
        createGatewayServer({
          env: {
            NODE_ENV: 'production',
            EPAY_KEY: 'short-key-1234',
            ADMIN_KEY: 'distinct-admin-key-0123456789',
            MINT_URL: 'https://mint.example.com',
            DATA_DIR: path.join(dir, 'prod-short'),
          },
          gateway: stubGateway(),
          intervals: DISABLED_INTERVALS,
        }),
      /at least 16 characters/i,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ Fix 2: Production MINT_URL Testnut Guard (W3-338 P1-6)

test('W30 Fix 2 (W3-338 P1-6): production MINT_URL fails closed on omitted or testnut unless ALLOW_TESTNUT_IN_PROD=1', async () => {
  // Pure resolveMintUrl checks.
  assert.equal(resolveMintUrl({}), 'https://testnut.cashu.space');
  assert.equal(resolveMintUrl({ NODE_ENV: 'development' }), 'https://testnut.cashu.space');
  assert.equal(resolveMintUrl({ NODE_ENV: 'production', MINT_URL: 'https://mint.example.com' }), 'https://mint.example.com');
  assert.equal(resolveMintUrl({ NODE_ENV: 'production', ALLOW_TESTNUT_IN_PROD: '1' }), 'https://testnut.cashu.space');
  assert.equal(
    resolveMintUrl({ NODE_ENV: 'production', MINT_URL: 'https://testnut.cashu.space', ALLOW_TESTNUT_IN_PROD: '1' }),
    'https://testnut.cashu.space',
  );

  for (const badEnv of [
    { NODE_ENV: 'production' },
    { NODE_ENV: 'PRODUCTION', MINT_URL: '' },
    { NODE_ENV: 'production', MINT_URL: '   ' },
    { NODE_ENV: 'production', MINT_URL: 'https://testnut.cashu.space' },
    { NODE_ENV: 'production', MINT_URL: 'https://TESTNUT.CASHU.SPACE./' },
    { NODE_ENV: 'production', MINT_URL: 'https://staging.testnut.cashu.space/v1' },
    { NODE_ENV: 'production', MINT_URL: 'http://testnut.cashu.space' },
    { NODE_ENV: 'production', MINT_URL: 'https://testnut.cashu.space', ALLOW_TESTNUT_IN_PROD: '0' },
    { NODE_ENV: 'production', MINT_URL: 'not-a-url' },
    { NODE_ENV: 'production', MINT_URL: 'ftp://mint.example.com' },
  ] as NodeJS.ProcessEnv[]) {
    assert.throws(() => resolveMintUrl(badEnv), /MINT_URL/i, `expected reject for ${JSON.stringify(badEnv)}`);
  }

  // Server startup integration checks.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-w30-fix2-'));
  const baseProdEnv = {
    NODE_ENV: 'production',
    EPAY_KEY: 'prod-epay-secret-0123456789',
    ADMIN_KEY: 'prod-admin-secret-9876543210',
  };
  try {
    await assert.rejects(
      () => createGatewayServer({ env: { ...baseProdEnv, DATA_DIR: path.join(dir, 'omit') }, gateway: stubGateway(), intervals: DISABLED_INTERVALS }),
      /MINT_URL.*testnut/i,
    );
    await assert.rejects(
      () =>
        createGatewayServer({
          env: { ...baseProdEnv, MINT_URL: 'https://testnut.cashu.space', DATA_DIR: path.join(dir, 'testnut') },
          gateway: stubGateway(),
          intervals: DISABLED_INTERVALS,
        }),
      /testnut\.cashu\.space/i,
    );

    const prodOk = await createGatewayServer({
      env: { ...baseProdEnv, MINT_URL: 'https://mint.example.com', DATA_DIR: path.join(dir, 'ok') },
      gateway: stubGateway({ mintUrl: 'https://mint.example.com' }),
      intervals: DISABLED_INTERVALS,
    });
    await prodOk.close();

    const stagingOk = await createGatewayServer({
      env: { ...baseProdEnv, MINT_URL: 'https://testnut.cashu.space', ALLOW_TESTNUT_IN_PROD: '1', DATA_DIR: path.join(dir, 'staging') },
      gateway: stubGateway({ mintUrl: 'https://testnut.cashu.space' }),
      intervals: DISABLED_INTERVALS,
    });
    await stagingOk.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ Fix 3: notify_url SSRF Guard (W3-338 P1-2)

test('W30 Fix 3 (W3-338 P1-2): isSafeNotifyUrl, checkSubmit, merchantsFromEnv, /submit.php, and notifyOnce block SSRF targets', async () => {
  const blockedUrls = [
    'http://localhost/cb',
    'https://sub.localhost:8443/cb',
    'http://127.0.0.1/cb',
    'http://127.42.0.9:8080/cb',
    'http://0x7f000001/cb',
    'http://2130706433/cb',
    'http://10.0.0.1/cb',
    'http://10.255.255.254/cb',
    'http://172.16.0.1/cb',
    'http://172.31.255.254/cb',
    'http://192.168.0.1/cb',
    'http://192.168.1.100:8080/cb',
    'http://169.254.169.254/latest/meta-data/',
    'http://0.0.0.0/cb',
    'http://[::1]/cb',
    'http://[::]/cb',
    'http://[::ffff:127.0.0.1]/cb',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://[fc00::1]/cb',
    'http://[fd12:3456::1]/cb',
    'http://[fe80::1]/cb',
    'http://printer.local/cb',
    'http://service.local./cb',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://admin.internal/cb',
    'http://metadata/cb',
    'https://user:pass@merchant.example/cb',
  ];
  for (const u of blockedUrls) {
    assert.equal(isSafeNotifyUrl(u), false, `expected SSRF URL rejected: ${u}`);
    const res = checkSubmit(
      emptyLedger(),
      { pid: '1001', type: 'bitcoin', out_trade_no: 'SSRF-1', notify_url: u, name: 'x', money: '10.00' },
      '1001',
    );
    assert.deepEqual(res, { kind: 'reject', reason: 'bad notify_url' }, `checkSubmit must reject ${u}`);
  }

  // Public URLs and Docker service names pass.
  for (const okUrl of [
    'https://merchant.example/api/epay/notify',
    'http://new-api:3000/api/user/epay/notify',
    'https://1.1.1.1/cb',
    'http://172.15.0.1/cb',
    'http://172.32.0.1/cb',
    'http://[2606:4700:4700::1111]/cb',
  ]) {
    assert.equal(isSafeNotifyUrl(okUrl), true, `expected safe URL allowed: ${okUrl}`);
  }

  // Explicit loopback opt-in allows ONLY loopback (never metadata/RFC1918/ULA/internal).
  assert.equal(isSafeNotifyUrl('http://127.0.0.1:9999/cb', { allowLoopback: true }), true);
  assert.equal(isSafeNotifyUrl('http://localhost:9999/cb', { allowLoopback: true }), true);
  assert.equal(isSafeNotifyUrl('http://[::1]:9999/cb', { allowLoopback: true }), true);
  assert.equal(isSafeNotifyUrl('http://169.254.169.254/latest/meta-data/', { allowLoopback: true }), false);
  assert.equal(isSafeNotifyUrl('http://10.0.0.1/cb', { allowLoopback: true }), false);
  assert.equal(isSafeNotifyUrl('http://192.168.1.1/cb', { allowLoopback: true }), false);
  assert.equal(isSafeNotifyUrl('http://0.0.0.0/cb', { allowLoopback: true }), false);
  assert.equal(isSafeNotifyUrl('http://[fe80::1]/cb', { allowLoopback: true }), false);
  assert.equal(isSafeNotifyUrl('http://metadata.google.internal/cb', { allowLoopback: true }), false);

  // merchantsFromEnv rejects unsafe notifyUrl too.
  assert.throws(
    () => merchantsFromEnv({ EPAY_KEY: 'valid-key-0123456789', EPAY_NOTIFY_URL: 'http://169.254.169.254/latest/meta-data/' }),
    /EPAY_NOTIFY_URL/,
  );
  assert.throws(
    () =>
      merchantsFromEnv({
        EPAY_KEY: 'valid-key-0123456789',
        EPAY_MERCHANTS: JSON.stringify([
          {
            pid: '1002',
            key: 'merchant-two-secret-key-0123456789abcdef',
            fiat: 'usd',
            notifyUrl: 'https://127.0.0.1/notify',
            returnUrl: 'https://merchant.example/return',
          },
        ]),
      }),
    /notifyUrl/i,
  );

  // End-to-end: /submit.php rejects SSRF notify_url, and notifyOnce() refuses pre-seeded loopback order without touching socket.
  let rogueHits = 0;
  const rogue = http.createServer((_req, res) => {
    rogueHits++;
    res.end('success');
  });
  await new Promise<void>((r) => rogue.listen(0, '127.0.0.1', r));
  const roguePort = (rogue.address() as AddressInfo).port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-w30-fix3-'));
  const ledger = new Ledger(path.join(dir, 'ledger.json'));
  const seeded = makeOrder(
    { pid: '1001', type: 'bitcoin', out_trade_no: 'SEEDED-SSRF', notify_url: `http://127.0.0.1:${roguePort}/cb`, name: 'x', money: '5.00' },
    { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 60_000 },
  );
  seeded.state = 'PAID';
  seeded.notify.nextAt = 0;
  ledger.data.orders.push(seeded);
  ledger.save();

  const epayKey = 'w30-ssrf-epay-secret-0123456789';
  const app = await createGatewayServer({
    env: { EPAY_KEY: epayKey, EPAY_PID: '1001', DATA_DIR: dir, FIAT: 'eur', BTC_PRICE: '100000' },
    ledger,
    gateway: stubGateway(),
    intervals: { ...DISABLED_INTERVALS, notifyMs: 15 },
  });
  try {
    const { url } = await app.listen(0, '127.0.0.1');
    const badSubmit = signed(
      {
        pid: '1001',
        type: 'bitcoin',
        out_trade_no: 'HTTP-SSRF-1',
        notify_url: 'http://169.254.169.254/latest/meta-data/',
        name: 'Top-up',
        money: '5.00',
      },
      epayKey,
    );
    const res = await fetch(url + '/submit.php', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(badSubmit).toString(),
      redirect: 'manual',
    });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /bad notify_url/);

    for (let i = 0; i < 60 && seeded.notify.attempts < 1; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(seeded.notify.attempts >= 1, 'notifyLoop must attempt and record failure for unsafe URL');
    assert.match(seeded.notify.lastError ?? '', /Refusing unsafe notify_url/i);
    assert.equal(seeded.notify.done, false);
    assert.equal(rogueHits, 0, 'notifyOnce must NEVER send an HTTP request to a blocked SSRF target');
  } finally {
    await app.close();
    rogue.closeAllConnections();
    await new Promise<void>((r) => rogue.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ Fix 4: Bounded upstream error read + log redaction (W3-338 P1-5 & P2-1)

test('W30 Fix 4 (W3-338 P1-5 & P2-1): readBoundedText caps stream at 16 KiB, sanitizeLogSnippet redacts secrets, freeChat & notifyOnce bound & redact', async () => {
  assert.equal(MAX_UPSTREAM_ERROR_BYTES, 16 * 1024);

  // 1. Streaming readBoundedText cancels stream once cap is reached.
  let chunksPulled = 0;
  let cancelled = false;
  const bigStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunksPulled++;
      if (chunksPulled > 200) {
        controller.close();
        return;
      }
      controller.enqueue(new Uint8Array(4096).fill(65)); // 4 KiB 'A'
    },
    cancel() {
      cancelled = true;
    },
  });
  const bounded = await readBoundedText(new Response(bigStream));
  assert.equal(Buffer.byteLength(bounded, 'utf8'), MAX_UPSTREAM_ERROR_BYTES);
  assert.equal(cancelled, true, 'stream must be cancelled at maxBytes');
  assert.ok(chunksPulled <= 6, `expected early stop near 4 chunks, pulled ${chunksPulled}`);

  // Short response passes through intact.
  assert.equal(await readBoundedText(new Response('success')), 'success');

  // 2. sanitizeLogSnippet redacts all common secret patterns and flattens CRLF log injection.
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMSJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const s1 = sanitizeLogSnippet(`err sk-proj-supersecret123456\r\nAuthorization: Bearer my-bearer-token-999`, 200);
  assert.ok(!s1.includes('supersecret123456'), `leaked sk-: ${s1}`);
  assert.ok(!s1.includes('my-bearer-token-999'), `leaked Bearer: ${s1}`);
  assert.ok(!/[\r\n]/.test(s1), `leaked newline: ${s1}`);
  assert.match(s1, /\[REDACTED\]/);

  const s2 = sanitizeLogSnippet(`{"api_key":"raw_key_888","access_token":"tok_777","jwt":"${jwt}"}`, 200);
  assert.ok(!s2.includes('raw_key_888'), `leaked api_key: ${s2}`);
  assert.ok(!s2.includes('tok_777'), `leaked access_token: ${s2}`);
  assert.ok(!s2.includes('SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'), `leaked JWT: ${s2}`);

  const s3 = sanitizeLogSnippet('callback failed https://m.example/cb?pid=1001&sign=deadbeef01234567&token=abc99999', 200);
  assert.ok(!s3.includes('deadbeef01234567'), `leaked sign: ${s3}`);
  assert.ok(!s3.includes('abc99999'), `leaked token: ${s3}`);

  const s4 = sanitizeLogSnippet('cashuBo2F0gaJhaUg0123456789 nostr+walletconnect://abcdef?secret=0123456789', 200);
  assert.ok(!s4.includes('0123456789'), `leaked cashu/nwc: ${s4}`);

  // 3. End-to-end notifyOnce + freeChat against a huge-body local mock server.
  const mockUpstream = http.createServer((req, res) => {
    if (req.url?.startsWith('/notify-secret')) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.write('upstream fail sk-secretkey999999 Bearer secretbearer888888 ');
      for (let i = 0; i < 64; i++) res.write('Z'.repeat(4096)); // 256 KiB
      res.end();
      return;
    }
    if (req.url?.startsWith('/notify-ok')) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('success');
      return;
    }
    if (req.url === '/v1/chat/completions') {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.write('upstream boom insufficient quota ');
      for (let i = 0; i < 64; i++) res.write('Q'.repeat(4096)); // 256 KiB
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => mockUpstream.listen(0, '127.0.0.1', r));
  const upPort = (mockUpstream.address() as AddressInfo).port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-w30-fix4-'));
  const ledger = new Ledger(path.join(dir, 'ledger.json'));
  const oFail = makeOrder(
    { pid: '1001', type: 'bitcoin', out_trade_no: 'N-SECRET', notify_url: `http://127.0.0.1:${upPort}/notify-secret`, name: 'x', money: '5.00' },
    { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 60_000 },
  );
  oFail.state = 'PAID';
  oFail.notify.nextAt = 0;
  const oOk = makeOrder(
    { pid: '1001', type: 'bitcoin', out_trade_no: 'N-OK', notify_url: `http://127.0.0.1:${upPort}/notify-ok`, name: 'x', money: '5.00' },
    { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 60_000 },
  );
  oOk.state = 'PAID';
  oOk.notify.nextAt = 0;
  ledger.data.orders.push(oFail, oOk);
  ledger.save();

  const warns: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warns.push(args.map(String).join(' '));
  };

  const app = await createGatewayServer({
    env: {
      EPAY_KEY: 'w30-bounded-epay-secret-012345',
      EPAY_PID: '1001',
      DATA_DIR: dir,
      FIAT: 'eur',
      BTC_PRICE: '100000',
      FREE_MODELS: 'gpt-test',
      FREE_PER_DAY: '5',
      FREE_BUDGET: '1',
    },
    ledger,
    gateway: stubGateway(),
    shop: stubShop(`http://127.0.0.1:${upPort}`),
    allowLoopbackNotify: true,
    intervals: { ...DISABLED_INTERVALS, notifyMs: 15 },
  });
  try {
    const { url } = await app.listen(0, '127.0.0.1');
    for (let i = 0; i < 100 && (oFail.notify.attempts < 1 || !oOk.notify.done); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(oOk.notify.done, true, 'valid callback returning success must complete');
    assert.ok(oFail.notify.attempts >= 1, 'failing callback must record failure');
    const lastErr = oFail.notify.lastError ?? '';
    assert.ok(lastErr.length <= 95, `notify error snippet must be bounded: len=${lastErr.length}`);
    assert.ok(!lastErr.includes('secretkey999999'), `lastError leaked sk-: ${lastErr}`);
    assert.ok(!lastErr.includes('secretbearer888888'), `lastError leaked Bearer: ${lastErr}`);
    assert.match(lastErr, /\[REDACTED\]/);
    const allWarns = warns.join('\n');
    assert.ok(!allWarns.includes('secretkey999999'), `console.warn leaked sk-: ${allWarns}`);
    assert.ok(!allWarns.includes('secretbearer888888'), `console.warn leaked Bearer: ${allWarns}`);

    // freeChat handles 256 KiB error response with bounded read and refunds visitor count.
    const chatRes = await fetch(url + '/api/free/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-test', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(chatRes.status, 429);
    const chatBody = (await chatRes.json()) as { kind: string; left: number };
    assert.equal(chatBody.kind, 'budget');
    assert.equal(chatBody.left, 5, 'failed freeChat must refund visitor message quota');
  } finally {
    console.warn = origWarn;
    await app.close();
    mockUpstream.closeAllConnections();
    await new Promise<void>((r) => mockUpstream.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ Fix 5: Parent Directory fsync on Ledger.save (W3-338 P1-4)

test('W30 Fix 5 (W3-338 P1-4): Ledger.save fsyncs parent dir after renameSync, ignores EINVAL/EISDIR/ENOTSUP, propagates EIO, and leaks zero FDs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-w30-fix5-'));
  const file = path.join(dir, 'ledger.json');
  const origOpenSync = fs.openSync;
  const origFsyncSync = fs.fsyncSync;
  const origCloseSync = fs.closeSync;
  const origRenameSync = fs.renameSync;
  try {
    const events: string[] = [];
    let dirFdOpened: number | undefined;
    (fs as any).openSync = (p: fs.PathLike, flags: any, mode?: any) => {
      const fd = origOpenSync(p, flags, mode);
      if (path.resolve(String(p)) === path.resolve(dir)) {
        dirFdOpened = fd;
        events.push('open-dir');
      }
      return fd;
    };
    (fs as any).renameSync = (oldP: fs.PathLike, newP: fs.PathLike) => {
      events.push('rename');
      return origRenameSync(oldP, newP);
    };
    (fs as any).fsyncSync = (fd: number) => {
      events.push(fd === dirFdOpened ? 'fsync-dir' : 'fsync-file');
      return origFsyncSync(fd);
    };
    (fs as any).closeSync = (fd: number) => {
      if (fd === dirFdOpened) events.push('close-dir');
      return origCloseSync(fd);
    };

    const fdDir = '/dev/fd';
    const beforeFds = fs.existsSync(fdDir) ? fs.readdirSync(fdDir).length : -1;
    const l = new Ledger(file);
    l.data.nextCounter = 7;
    l.save();
    const afterFds = fs.existsSync(fdDir) ? fs.readdirSync(fdDir).length : -1;
    assert.equal(afterFds - beforeFds, 0, 'parent dir fsync must leak zero file descriptors');
    assert.deepEqual(events, ['fsync-file', 'rename', 'open-dir', 'fsync-dir', 'close-dir']);

    // Ignorable OS error codes (EINVAL, EISDIR, ENOTSUP) must not fail save/fsyncDir, and must close dirFd.
    for (const code of ['EINVAL', 'EISDIR', 'ENOTSUP'] as const) {
      let closed = false;
      (fs as any).openSync = origOpenSync;
      (fs as any).fsyncSync = () => {
        const err = Object.assign(new Error(`simulated ${code}`), { code });
        throw err;
      };
      (fs as any).closeSync = (fd: number) => {
        closed = true;
        return origCloseSync(fd);
      };
      assert.doesNotThrow(() => fsyncDir(dir), `fsyncDir should ignore ${code}`);
      assert.equal(closed, true, `dirFd must still be closed after ${code}`);
    }

    // Non-ignorable I/O errors (e.g. EIO) MUST propagate and still close dirFd.
    let closedOnEio = false;
    (fs as any).openSync = origOpenSync;
    (fs as any).fsyncSync = () => {
      throw Object.assign(new Error('disk I/O failure'), { code: 'EIO' });
    };
    (fs as any).closeSync = (fd: number) => {
      closedOnEio = true;
      return origCloseSync(fd);
    };
    assert.throws(() => fsyncDir(dir), /disk I\/O failure/);
    assert.equal(closedOnEio, true, 'dirFd must be closed even when fsyncSync throws EIO');
  } finally {
    fs.openSync = origOpenSync;
    fs.fsyncSync = origFsyncSync;
    fs.closeSync = origCloseSync;
    fs.renameSync = origRenameSync;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ Fix 6: Constant-time checkChallenge (W3-333 P2-1)

test('W30 Fix 6 (W3-333 P2-1): checkChallenge uses timingSafeEqual and handles UTF-8 byte-length mismatches safely', () => {
  const addr = 'bc1q9vza2e8x573nczrlzms0wvx3gsqjx7vavgkx0l';
  const now = Date.parse('2026-12-26T12:00:00Z');
  const valid = challengeFor('challenge-secret-xyz', addr, now + 30 * 60_000);
  assert.equal(checkChallenge('challenge-secret-xyz', addr, valid, now), undefined);

  // Flip single character in nonce (same byte length).
  const nonceIdx = valid.indexOf(' nonce ') + ' nonce '.length;
  const flippedChar = valid[nonceIdx] === 'a' ? 'b' : 'a';
  const flipped = valid.slice(0, nonceIdx) + flippedChar + valid.slice(nonceIdx + 1);
  assert.match(checkChallenge('challenge-secret-xyz', addr, flipped, now) ?? '', /not the message/);

  // Same UTF-16 `.length` as `valid` but different UTF-8 byte length (multi-byte char): must NOT throw RangeError.
  const multiByte = 'é' + valid.slice(1);
  assert.equal(multiByte.length, valid.length);
  assert.notEqual(Buffer.byteLength(multiByte, 'utf8'), Buffer.byteLength(valid, 'utf8'));
  assert.match(checkChallenge('challenge-secret-xyz', addr, multiByte, now) ?? '', /not the message/);

  // Shorter and longer strings must reject without throwing.
  assert.match(checkChallenge('challenge-secret-xyz', addr, valid.slice(1), now) ?? '', /not the message/);
  assert.match(checkChallenge('challenge-secret-xyz', addr, ' ' + valid, now) ?? '', /not the message/);

  // Source check: checkChallenge must use timingSafeEqual rather than raw !== comparison.
  const src = fs.readFileSync(path.resolve(import.meta.dirname, '../src/btcproof.ts'), 'utf8');
  const fnBlock = src.slice(src.indexOf('function safeStringEqual'), src.indexOf('export const addressTag'));
  assert.match(fnBlock, /timingSafeEqual/);
  assert.doesNotMatch(fnBlock, /challengeFor\([^)]*\)\s*!==\s*message/);
});

// ------------------------------------------------------------------ Fix 7: Safe aliasSuffixFromEnv Regex Guard (W3-333 P2-3)

test('W30 Fix 7 (W3-333 P2-3): aliasSuffixFromEnv enforces length cap and rejects ReDoS / invalid regex patterns fail-closed', () => {
  // Valid patterns compile cleanly and work with aliasesOf().
  assert.equal(aliasSuffixFromEnv({}), undefined);
  assert.equal(aliasSuffixFromEnv({ MODEL_ALIAS_SUFFIX: '' }), undefined);
  for (const good of ['-alt$', '-a$|-b$', '-x$|-compat$', '-(?:a|b|alt)$', '-[a-z0-9]{1,8}$', '-[a-z]+-[0-9]+$', '-(?:v\\d+|beta)?$']) {
    const re = aliasSuffixFromEnv({ MODEL_ALIAS_SUFFIX: good });
    assert.ok(re instanceof RegExp, `expected valid regex for ${good}`);
  }
  const compiled = aliasSuffixFromEnv({ MODEL_ALIAS_SUFFIX: '-a$|-b$' });
  assert.deepEqual([...aliasesOf(['gpt-5', 'gpt-5-a', 'claude-4-b'], compiled)], [['gpt-5-a', 'gpt-5']]);

  // Length cap (> 256) rejected.
  assert.throws(() => validateAliasSuffixPattern('a'.repeat(MAX_ALIAS_SUFFIX_LEN + 1)), /maximum length/i);
  assert.doesNotThrow(() => validateAliasSuffixPattern('a'.repeat(MAX_ALIAS_SUFFIX_LEN)));

  // Catastrophic backtracking / ReDoS / lookaround / backreference / syntax-invalid patterns must throw fail-closed.
  const unsafePatterns = [
    '(a+)+$',
    '(a*)*$',
    '(a+)*$',
    '([a-zA-Z]+)+$',
    '(a{1,3}){2,}$',
    '((a+)b)+$',
    '(a|aa)+$',
    '((a|ab))+$',
    '(?:foo|foobar)*$',
    '.*.*$',
    '(?:.*)(?:.*)$',
    '(?=foo)bar$',
    '(?<=foo)bar$',
    '(a)\\1$',
    '(?<g>a)\\k<g>$',
    'a{1,500}$',
    'a{200}$',
    '[unterminated',
    '(unbalanced',
    'unbalanced)',
    'trailing\\',
    '+invalid',
  ];
  for (const bad of unsafePatterns) {
    assert.throws(() => aliasSuffixFromEnv({ MODEL_ALIAS_SUFFIX: bad }), /MODEL_ALIAS_SUFFIX/i, `expected unsafe regex rejected: ${bad}`);
  }

  // KeyShop.fromEnv and Network.fromEnv fail closed on unsafe MODEL_ALIAS_SUFFIX.
  assert.throws(
    () =>
      KeyShop.fromEnv({
        NEWAPI_URL: 'http://127.0.0.1:3000',
        NEWAPI_USER_ID: '1',
        NEWAPI_TOKEN: 'tok',
        MODEL_ALIAS_SUFFIX: '(a+)+$',
      }),
    /MODEL_ALIAS_SUFFIX/i,
  );
  assert.throws(
    () =>
      Network.fromEnv(undefined, {
        UPSTREAMS_FILE: '/tmp/does-not-need-to-exist.json',
        MODEL_ALIAS_SUFFIX: '(a|aa)+$',
      }),
    /MODEL_ALIAS_SUFFIX/i,
  );
});
