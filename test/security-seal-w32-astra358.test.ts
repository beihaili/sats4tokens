import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Ledger, isSafeNotifyUrl, makeOrder } from '../src/ledger.ts';
import { isProdEnv, merchantsFromEnv } from '../src/merchants.ts';
import { isPrivateOrReservedIp } from '../src/nwc.ts';
import { aliasSuffixFromEnv, validateAliasSuffixPattern } from '../src/keyshop.ts';
import {
  MAX_UPSTREAM_ERROR_BYTES,
  buildPinnedNotifyRequestOptions,
  createGatewayServer,
  readBoundedText,
  resolveMintUrl,
  resolveSafeNotifyTarget,
  sendPinnedNotifyRequest,
  type GatewayLike,
  type NotifyLookupFn,
} from '../src/gateway-server.ts';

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
    mintUrl: 'https://mint.example.com',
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

// ------------------------------------------------------------------ P1-1: DNS Rebinding SSRF Protection

test('W32 Astra-358 P1-1a: resolveSafeNotifyTarget rejects every private/reserved/loopback/CGNAT/IPv6 DNS answer and dual-record poisoning', async () => {
  const blockedResolvedIps = [
    '127.0.0.1',
    '127.42.0.9',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.1',
    '169.254.169.254',
    '0.0.0.0',
    '100.64.0.1',
    '100.127.255.254',
    '224.0.0.1',
    '240.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'fe80::1%eth0',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:169.254.169.254',
    '::ffff:10.0.0.1',
    '::ffff:100.64.0.1',
    '64:ff9b::127.0.0.1',
    '2002:7f00:0001::1',
    'not-an-ip',
  ];

  for (const ip of blockedResolvedIps) {
    const lookup: NotifyLookupFn = async () => [{ address: ip }];
    await assert.rejects(
      () => resolveSafeNotifyTarget('https://rebind.attacker.example/cb', { lookup }),
      /Refusing unsafe notify_url/i,
      `DNS resolving to ${ip} must be rejected`,
    );
  }

  // Dual-record poisoning: one public IP + one private IP MUST reject the entire resolution.
  await assert.rejects(
    () =>
      resolveSafeNotifyTarget('https://dual.attacker.example/cb', {
        lookup: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ],
      }),
    /Refusing unsafe notify_url/i,
  );
  await assert.rejects(
    () =>
      resolveSafeNotifyTarget('https://dual6.attacker.example/cb', {
        lookup: async () => [
          { address: '2606:4700:4700::1111', family: 6 },
          { address: 'fe80::1', family: 6 },
        ],
      }),
    /Refusing unsafe notify_url/i,
  );

  // Empty DNS response must fail closed.
  await assert.rejects(
    () => resolveSafeNotifyTarget('https://empty.example/cb', { lookup: async () => [] }),
    /no addresses/i,
  );

  // Even when allowLoopback=true, non-loopback domains resolving to 127.0.0.1 and localhost resolving to metadata/RFC1918 are rejected.
  await assert.rejects(
    () =>
      resolveSafeNotifyTarget('https://rebind.attacker.example/cb', {
        allowLoopback: true,
        lookup: async () => [{ address: '127.0.0.1', family: 4 }],
      }),
    /Refusing unsafe notify_url/i,
  );
  await assert.rejects(
    () =>
      resolveSafeNotifyTarget('http://localhost:8080/cb', {
        allowLoopback: true,
        lookup: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
    /Refusing unsafe notify_url/i,
  );

  // Valid public A/AAAA records succeed and carry servername for TLS SNI.
  const ok = await resolveSafeNotifyTarget('https://merchant.example/cb', {
    lookup: async (_h, opts) => {
      assert.deepEqual(opts, { all: true, verbatim: true });
      return [
        { address: '93.184.216.34', family: 4 },
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
      ];
    },
  });
  assert.equal(ok.address, '93.184.216.34');
  assert.equal(ok.family, 4);
  assert.equal(ok.servername, 'merchant.example');
  assert.equal(ok.addresses.length, 2);
});

test('W32 Astra-358 P1-1b: pinned lookup eliminates TOCTOU DNS rebinding, sets TLS SNI, and blocks crafted private targets', async () => {
  let lookupCalls = 0;
  const rebindingLookup: NotifyLookupFn = async () => {
    lookupCalls++;
    if (lookupCalls === 1) return [{ address: '93.184.216.34', family: 4 }];
    // Simulated attacker flipping DNS to loopback on any second resolution.
    return [{ address: '127.0.0.1', family: 4 }];
  };

  const target = await resolveSafeNotifyTarget('https://rebind-race.example:8443/cb?x=1', { lookup: rebindingLookup });
  assert.equal(lookupCalls, 1);

  const reqOpts = buildPinnedNotifyRequestOptions(target);
  assert.equal(reqOpts.protocol, 'https:');
  assert.equal(reqOpts.hostname, 'rebind-race.example');
  assert.equal(reqOpts.port, 8443);
  assert.equal(reqOpts.path, '/cb?x=1');
  assert.equal(reqOpts.agent, false);
  assert.equal(reqOpts.servername, 'rebind-race.example');
  assert.equal((reqOpts.headers as Record<string, string>).host, 'rebind-race.example:8443');
  assert.equal(typeof reqOpts.lookup, 'function');

  // Calling pinned lookup with Node 24's `{ all: true }` and `{ all: false }` returns ONLY the pre-validated IP, NEVER re-querying DNS.
  const allResult = await new Promise<Array<{ address: string; family: number }>>((resolve, reject) => {
    (reqOpts.lookup as any)('rebind-race.example', { all: true }, (err: Error | null, addrs: Array<{ address: string; family: number }>) => {
      if (err) reject(err);
      else resolve(addrs);
    });
  });
  assert.deepEqual(allResult, [{ address: '93.184.216.34', family: 4 }]);

  const singleResult = await new Promise<{ address: string; family: number }>((resolve, reject) => {
    (reqOpts.lookup as any)('rebind-race.example', { all: false }, (err: Error | null, address: string, family: number) => {
      if (err) reject(err);
      else resolve({ address, family });
    });
  });
  assert.deepEqual(singleResult, { address: '93.184.216.34', family: 4 });

  // Requesting IPv6 when only IPv4 was pinned returns ENOTFOUND instead of leaking or re-resolving.
  const v6Err = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
    (reqOpts.lookup as any)('rebind-race.example', { family: 6 }, (err: NodeJS.ErrnoException | null) => resolve(err));
  });
  assert.equal(v6Err?.code, 'ENOTFOUND');
  assert.equal(lookupCalls, 1, 'pinned lookup must never re-invoke DNS resolver');

  // IP literal HTTPS target omits TLS SNI per RFC 6066 and skips DNS lookup entirely.
  let ipLookupCalled = false;
  const ipTarget = await resolveSafeNotifyTarget('https://1.1.1.1/cb', {
    lookup: async () => {
      ipLookupCalled = true;
      return [{ address: '1.1.1.1', family: 4 }];
    },
  });
  assert.equal(ipLookupCalled, false);
  assert.equal(ipTarget.servername, undefined);
  assert.equal(buildPinnedNotifyRequestOptions(ipTarget).servername, undefined);

  // Defense-in-depth: buildPinnedNotifyRequestOptions rejects hand-crafted private target directly.
  assert.throws(
    () =>
      buildPinnedNotifyRequestOptions({
        url: new URL('https://merchant.example/cb'),
        host: 'merchant.example',
        address: '169.254.169.254',
        family: 4,
        addresses: [{ address: '169.254.169.254', family: 4 }],
        servername: 'merchant.example',
      }),
    /Refusing unsafe pinned notify address/i,
  );
  assert.throws(
    () =>
      buildPinnedNotifyRequestOptions({
        url: new URL('http://127.0.0.1/cb'),
        host: '127.0.0.1',
        address: '127.0.0.1',
        family: 4,
        addresses: [{ address: '127.0.0.1', family: 4 }],
      }),
    /Refusing unsafe pinned notify address/i,
  );
});

test('W32 Astra-358 P1-1c: https pinned connect transmits TLS SNI on the wire to the pre-validated IP', async () => {
  let wireClientHello = Buffer.alloc(0);
  const rawTcp = net.createServer((sock) => {
    sock.once('data', (chunk) => {
      wireClientHello = Buffer.from(chunk);
      sock.destroy();
    });
  });
  await new Promise<void>((r) => rawTcp.listen(0, '127.0.0.1', r));
  const port = (rawTcp.address() as AddressInfo).port;
  try {
    await assert.rejects(() =>
      sendPinnedNotifyRequest(
        {
          url: new URL(`https://merchant-sni-check.invalid:${port}/cb`),
          host: 'merchant-sni-check.invalid',
          address: '127.0.0.1',
          family: 4,
          addresses: [{ address: '127.0.0.1', family: 4 }],
          servername: 'merchant-sni-check.invalid',
          allowLoopback: true,
        },
        { timeoutMs: 3000 },
      ),
    );
    assert.ok(
      wireClientHello.includes(Buffer.from('merchant-sni-check.invalid', 'ascii')),
      'TLS ClientHello must carry servername SNI to pinned IP',
    );
  } finally {
    rawTcp.close();
  }
});

test('W32 Astra-358 P1-1d: end-to-end notifyOnce blocks DNS rebinding, blocks 3xx redirects, pins localhost once, and bounds body', async () => {
  let rebindHits = 0;
  let okHits = 0;
  let lastOkHost = '';
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/rebind-target')) {
      rebindHits++;
      res.writeHead(200);
      res.end('success');
      return;
    }
    if (req.url?.startsWith('/redir')) {
      res.writeHead(302, { location: '/ok' });
      res.end('success'); // Even if redirect body says "success", 3xx MUST be rejected.
      return;
    }
    if (req.url?.startsWith('/ok')) {
      okHits++;
      lastOkHost = String(req.headers.host ?? '');
      res.writeHead(200);
      res.end('success');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;

  try {
    // 1. Rebinding domain resolves to 127.0.0.1 -> blocked with zero socket hits when allowLoopbackNotify=false.
    const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-w32-rebind-'));
    const ledger1 = new Ledger(path.join(dir1, 'ledger.json'));
    const oRebind = makeOrder(
      { pid: '1001', type: 'bitcoin', out_trade_no: 'REBIND-1', notify_url: `http://rebind.attacker.example:${port}/rebind-target`, name: 'x', money: '5.00' },
      { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 60_000 },
    );
    oRebind.state = 'PAID';
    oRebind.notify.nextAt = 0;
    ledger1.data.orders.push(oRebind);
    ledger1.save();

    const app1 = await createGatewayServer({
      env: { EPAY_KEY: 'w32-rebind-epay-secret-0123456', EPAY_PID: '1001', DATA_DIR: dir1, FIAT: 'eur', BTC_PRICE: '100000' },
      ledger: ledger1,
      gateway: stubGateway(),
      notifyLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      intervals: { ...DISABLED_INTERVALS, notifyMs: 15 },
    });
    try {
      await app1.listen(0, '127.0.0.1');
      for (let i = 0; i < 60 && oRebind.notify.attempts < 1; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(oRebind.notify.attempts >= 1);
      assert.match(oRebind.notify.lastError ?? '', /Refusing unsafe notify_url resolved address/i);
      assert.equal(oRebind.notify.done, false);
      assert.equal(rebindHits, 0, 'DNS-rebound notify_url must NEVER reach internal socket');
    } finally {
      await app1.close();
      fs.rmSync(dir1, { recursive: true, force: true });
    }

    // 2. With allowLoopbackNotify=true: 302 redirect is strictly rejected; localhost succeeds with single pinned DNS call; 127.0.0.1 works.
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-w32-loopback-'));
    const ledger2 = new Ledger(path.join(dir2, 'ledger.json'));
    const oRedir = makeOrder(
      { pid: '1001', type: 'bitcoin', out_trade_no: 'REDIR-1', notify_url: `http://localhost:${port}/redir`, name: 'x', money: '5.00' },
      { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 60_000 },
    );
    oRedir.state = 'PAID';
    oRedir.notify.nextAt = 0;
    const oLocalhost = makeOrder(
      { pid: '1001', type: 'bitcoin', out_trade_no: 'LOCAL-1', notify_url: `http://localhost:${port}/ok`, name: 'x', money: '5.00' },
      { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 60_000 },
    );
    oLocalhost.state = 'PAID';
    oLocalhost.notify.nextAt = 0;
    const oLoopIp = makeOrder(
      { pid: '1001', type: 'bitcoin', out_trade_no: 'IP-1', notify_url: `http://127.0.0.1:${port}/ok`, name: 'x', money: '5.00' },
      { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 60_000 },
    );
    oLoopIp.state = 'PAID';
    oLoopIp.notify.nextAt = 0;
    ledger2.data.orders.push(oRedir, oLocalhost, oLoopIp);
    ledger2.save();

    let localhostLookups = 0;
    const app2 = await createGatewayServer({
      env: { EPAY_KEY: 'w32-loop-epay-secret-012345678', EPAY_PID: '1001', DATA_DIR: dir2, FIAT: 'eur', BTC_PRICE: '100000' },
      ledger: ledger2,
      gateway: stubGateway(),
      allowLoopbackNotify: true,
      notifyLookup: async (h) => {
        assert.equal(h, 'localhost');
        localhostLookups++;
        return [{ address: '127.0.0.1', family: 4 }];
      },
      intervals: { ...DISABLED_INTERVALS, notifyMs: 15 },
    });
    try {
      await app2.listen(0, '127.0.0.1');
      for (let i = 0; i < 80 && (oRedir.notify.attempts < 1 || !oLocalhost.notify.done || !oLoopIp.notify.done); i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(oRedir.notify.attempts >= 1);
      assert.match(oRedir.notify.lastError ?? '', /Refusing HTTP redirect \(302\)/);
      assert.equal(oRedir.notify.done, false);
      assert.equal(oLocalhost.notify.done, true);
      assert.equal(oLoopIp.notify.done, true);
      assert.equal(okHits, 2, 'only /ok orders should hit /ok; /redir must never be followed');
      assert.ok(lastOkHost.includes(`:${port}`));
      assert.ok(localhostLookups >= 2, 'each localhost order resolves once via notifyLookup');
    } finally {
      await app2.close();
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

// ------------------------------------------------------------------ P1-2: Nested Optional Quantifier ReDoS Fix

test('W32 Astra-358 P1-2: validateAliasSuffixPattern rejects nested optional, brace, and lazy quantifier ReDoS patterns', () => {
  const nestedOptionalUnsafe = [
    '(?:a?)+',
    '(?:a{0,1})+',
    '(a?)*',
    '(?:[a-z]?)+',
    '(?:a??)+',
    '(?:a{0,1}?)+',
    '(?:a?){2,}',
    '(?:a?){2,5}',
    '(?:a?){2}',
    '((?:a?))+',
    '(?:(?:a)?)+',
    '(?:a?b?)+',
    '(?:a?)+?',
    '(?:a{1})+',
    '(?:a{0})+',
    '(?:-(?:v\\d+|beta)?)+$',
    'a+?+',
    'a??+',
  ];

  for (const pat of nestedOptionalUnsafe) {
    assert.throws(
      () => validateAliasSuffixPattern(pat),
      /MODEL_ALIAS_SUFFIX/i,
      `expected nested optional/invalid quantifier pattern rejected: ${pat}`,
    );
    assert.throws(
      () => aliasSuffixFromEnv({ MODEL_ALIAS_SUFFIX: pat }),
      /MODEL_ALIAS_SUFFIX/i,
      `aliasSuffixFromEnv must reject: ${pat}`,
    );
  }

  // Legitimate single-level optional/lazy suffix patterns continue to pass cleanly.
  for (const safe of ['-alt$', '-a$|-b$', '-(?:v\\d+|beta)?$', '-v\\d{0,1}$', '-[a-z0-9]{1,8}$', '-[a-z]+?$']) {
    assert.doesNotThrow(() => validateAliasSuffixPattern(safe), `safe pattern must pass: ${safe}`);
    assert.ok(aliasSuffixFromEnv({ MODEL_ALIAS_SUFFIX: safe }) instanceof RegExp);
  }
});

// ------------------------------------------------------------------ P1-3 & P1-4: Production MINT_URL HTTPS-Only & NODE_ENV Normalization

test('W32 Astra-358 P1-3 & P1-4: isProdEnv normalizes production/prod/live and resolveMintUrl requires https:// in production', () => {
  for (const prodVal of ['production', 'PRODUCTION', 'Production', '  production  ', 'prod', 'PROD', ' Prod ', 'live', 'LIVE', 'Live']) {
    assert.equal(isProdEnv({ NODE_ENV: prodVal }), true, `expected isProdEnv=true for NODE_ENV=${JSON.stringify(prodVal)}`);
  }
  for (const nonProdVal of [undefined, '', '   ', 'development', 'dev', 'test', 'staging', 'preview', 'prod-local']) {
    assert.equal(isProdEnv({ NODE_ENV: nonProdVal }), false, `expected isProdEnv=false for NODE_ENV=${JSON.stringify(nonProdVal)}`);
  }

  // Production environments (production, prod, live) strictly reject plaintext http:// MINT_URL (even with ALLOW_TESTNUT_IN_PROD=1).
  for (const nodeEnv of ['production', 'prod', 'PROD', 'live', 'LIVE', ' live ']) {
    assert.throws(
      () => resolveMintUrl({ NODE_ENV: nodeEnv, MINT_URL: 'http://mint.example.com' }),
      /https:\/\//i,
      `http:// MINT_URL must be rejected under NODE_ENV=${nodeEnv}`,
    );
    assert.throws(
      () => resolveMintUrl({ NODE_ENV: nodeEnv, MINT_URL: 'http://127.0.0.1:3338' }),
      /https:\/\//i,
    );
    assert.throws(
      () => resolveMintUrl({ NODE_ENV: nodeEnv, MINT_URL: 'http://testnut.cashu.space', ALLOW_TESTNUT_IN_PROD: '1' }),
      /https:\/\//i,
      `ALLOW_TESTNUT_IN_PROD=1 must NOT allow plaintext http:// under NODE_ENV=${nodeEnv}`,
    );
    assert.throws(
      () => resolveMintUrl({ NODE_ENV: nodeEnv }),
      /MINT_URL is required/i,
      `omitted MINT_URL must fail closed under NODE_ENV=${nodeEnv}`,
    );
    assert.throws(
      () => resolveMintUrl({ NODE_ENV: nodeEnv, MINT_URL: 'https://testnut.cashu.space' }),
      /testnut\.cashu\.space/i,
      `testnut must be rejected under NODE_ENV=${nodeEnv}`,
    );
    // Valid https:// production mint passes, and explicit ALLOW_TESTNUT_IN_PROD=1 works with https:// testnut.
    assert.equal(resolveMintUrl({ NODE_ENV: nodeEnv, MINT_URL: 'https://mint.example.com' }), 'https://mint.example.com');
    assert.equal(
      resolveMintUrl({ NODE_ENV: nodeEnv, MINT_URL: 'https://testnut.cashu.space', ALLOW_TESTNUT_IN_PROD: '1' }),
      'https://testnut.cashu.space',
    );
  }

  // Non-production permits local http:// mint URLs for dev/testing.
  assert.equal(resolveMintUrl({ NODE_ENV: 'development', MINT_URL: 'http://127.0.0.1:3338' }), 'http://127.0.0.1:3338');
  assert.equal(resolveMintUrl({ MINT_URL: 'http://127.0.0.1:3338' }), 'http://127.0.0.1:3338');
});

test('W32 Astra-358 P1-4 integration: NODE_ENV=prod and NODE_ENV=live enforce EPAY_KEY length, ADMIN_KEY, and HTTPS MINT_URL at startup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-w32-prod-'));
  try {
    for (const nodeEnv of ['prod', 'LIVE']) {
      // merchantsFromEnv enforces >= 16 char EPAY_KEY.
      assert.throws(
        () => merchantsFromEnv({ NODE_ENV: nodeEnv, EPAY_KEY: 'too-short-15chr' }),
        /at least 16 characters/i,
      );
      assert.equal(merchantsFromEnv({ NODE_ENV: nodeEnv, EPAY_KEY: 'valid-16-char-ky' }).get('1001')?.key, 'valid-16-char-ky');

      // createGatewayServer enforces ADMIN_KEY required.
      await assert.rejects(
        () =>
          createGatewayServer({
            env: {
              NODE_ENV: nodeEnv,
              EPAY_KEY: 'prod-epay-secret-0123456789',
              MINT_URL: 'https://mint.example.com',
              DATA_DIR: path.join(dir, `${nodeEnv}-noadmin`),
            },
            gateway: stubGateway(),
            intervals: DISABLED_INTERVALS,
          }),
        /ADMIN_KEY is required in production/i,
      );

      // createGatewayServer rejects http:// MINT_URL.
      await assert.rejects(
        () =>
          createGatewayServer({
            env: {
              NODE_ENV: nodeEnv,
              EPAY_KEY: 'prod-epay-secret-0123456789',
              ADMIN_KEY: 'prod-admin-secret-9876543210',
              MINT_URL: 'http://mint.example.com',
              DATA_DIR: path.join(dir, `${nodeEnv}-httpmint`),
            },
            gateway: stubGateway(),
            intervals: DISABLED_INTERVALS,
          }),
        /https:\/\//i,
      );

      // Valid production config boots cleanly.
      const app = await createGatewayServer({
        env: {
          NODE_ENV: nodeEnv,
          EPAY_KEY: 'prod-epay-secret-0123456789',
          ADMIN_KEY: 'prod-admin-secret-9876543210',
          MINT_URL: 'https://mint.example.com',
          DATA_DIR: path.join(dir, `${nodeEnv}-ok`),
        },
        gateway: stubGateway(),
        intervals: DISABLED_INTERVALS,
      });
      await app.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ P2 Cleanups: readBoundedText & Numeric IPv4 / IPv6 Locks

test('W32 Astra-358 P2-1: readBoundedText validates maxBytes as positive safe integer and caps fallback r.text() branch', async () => {
  const invalidLimits: unknown[] = [
    Infinity,
    -Infinity,
    NaN,
    0,
    -1,
    -1024,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
    null,
    '1024',
  ];

  for (const bad of invalidLimits) {
    await assert.rejects(
      () => readBoundedText(new Response('hello'), bad as number),
      RangeError,
      `readBoundedText must throw RangeError for maxBytes=${String(bad)}`,
    );
    const nullBodyResp = { body: null, text: async () => 'hello' } as unknown as Response;
    await assert.rejects(
      () => readBoundedText(nullBodyResp, bad as number),
      RangeError,
      `readBoundedText (null body) must throw RangeError for maxBytes=${String(bad)}`,
    );
  }

  // Fallback r.text() branch (r.body === null) strictly caps bytes at maxBytes (default 16 KiB and custom cap).
  const hugeNullBody = { body: null, text: async () => 'B'.repeat(100_000) } as unknown as Response;
  const cappedDefault = await readBoundedText(hugeNullBody);
  assert.equal(Buffer.byteLength(cappedDefault, 'utf8'), MAX_UPSTREAM_ERROR_BYTES);

  const cappedSmall = await readBoundedText(hugeNullBody, 64);
  assert.equal(Buffer.byteLength(cappedSmall, 'utf8'), 64);
  assert.equal(cappedSmall, 'B'.repeat(64));

  // Multi-byte UTF-8 in fallback branch stays strictly within maxBytes bytes.
  const utf8NullBody = { body: null, text: async () => '€'.repeat(500) } as unknown as Response;
  const cappedUtf8 = await readBoundedText(utf8NullBody, 30);
  assert.equal(Buffer.byteLength(cappedUtf8, 'utf8'), 30);
  assert.equal(cappedUtf8, '€'.repeat(10));
});

test('W32 Astra-358 P2-2: decimal/hex/octal/shorthand IPv4 and IPv6 ULA/link-local/IPv4-mapped rejection locked in isSafeNotifyUrl & isPrivateOrReservedIp', () => {
  const numericIpv4Hosts = [
    // Decimal IPv4
    '2130706433', // 127.0.0.1
    '2852039166', // 169.254.169.254
    '167772161',  // 10.0.0.1
    '3232235777', // 192.168.1.1
    // Hex IPv4
    '0x7f000001',
    '0x7f.0.0.1',
    '0xa9fea9fe',
    '0x0a000001',
    // Octal IPv4
    '0177.0.0.1',
    '0177.0000.0000.0001',
    '012.0.0.1',
    '0251.0376.0251.0376',
    // Shorthand IPv4
    '127.1',
    '127.0.1',
    '10.1',
    '192.168.1',
    '0',
    // CGNAT & multicast/reserved
    '100.64.0.1',
    '100.127.255.254',
    '224.0.0.1',
    '240.0.0.1',
    '255.255.255.255',
  ];

  for (const host of numericIpv4Hosts) {
    assert.equal(isSafeNotifyUrl(`http://${host}/cb`), false, `isSafeNotifyUrl must reject http://${host}/cb`);
    assert.equal(isSafeNotifyUrl(`https://${host}/cb`), false, `isSafeNotifyUrl must reject https://${host}/cb`);
    assert.equal(isPrivateOrReservedIp(host), true, `isPrivateOrReservedIp must fail closed for ${host}`);
  }

  const blockedIpv6Hosts = [
    '[::1]',
    '[::]',
    '[0:0:0:0:0:0:0:1]',
    '[::ffff:127.0.0.1]',
    '[::ffff:7f00:1]',
    '[::ffff:169.254.169.254]',
    '[::ffff:10.0.0.1]',
    '[::ffff:100.64.0.1]',
    '[::ffff:192.168.1.1]',
    '[fe80::1]',
    '[febf::ffff]',
    '[fc00::1]',
    '[fd00::1]',
    '[fdff:ffff::1]',
    '[ff02::1]',
    '[64:ff9b::127.0.0.1]',
    '[2002:7f00:0001::1]',
  ];

  for (const host of blockedIpv6Hosts) {
    assert.equal(isSafeNotifyUrl(`http://${host}/cb`), false, `isSafeNotifyUrl must reject http://${host}/cb`);
    assert.equal(isSafeNotifyUrl(`https://${host}/cb`), false, `isSafeNotifyUrl must reject https://${host}/cb`);
    assert.equal(isPrivateOrReservedIp(host), true, `isPrivateOrReservedIp must reject ${host}`);
    assert.equal(isPrivateOrReservedIp(host.slice(1, -1)), true, `isPrivateOrReservedIp must reject bare ${host.slice(1, -1)}`);
  }

  // IPv4-mapped loopback must stay blocked even when allowLoopback=true.
  assert.equal(isSafeNotifyUrl('http://[::ffff:127.0.0.1]/cb', { allowLoopback: true }), false);
  assert.equal(isSafeNotifyUrl('http://[::ffff:7f00:1]/cb', { allowLoopback: true }), false);

  // Public IPv4 & IPv6 literals remain accepted.
  for (const pub of ['1.1.1.1', '8.8.8.8', '93.184.216.34']) {
    assert.equal(isPrivateOrReservedIp(pub), false, `public IPv4 ${pub} must not be marked private`);
    assert.equal(isSafeNotifyUrl(`https://${pub}/cb`), true);
  }
  for (const pub6 of ['2606:4700:4700::1111', '2001:4860:4860::8888']) {
    assert.equal(isPrivateOrReservedIp(pub6), false, `public IPv6 ${pub6} must not be marked private`);
    assert.equal(isSafeNotifyUrl(`https://[${pub6}]/cb`), true);
  }
});
