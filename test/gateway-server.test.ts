import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createGatewayServer, parseJsonBody } from '../src/gateway-server.ts';
import { Ledger, makeKeyOrder, makeOrder, makeTopupOrder, openTopups, pendingMoney } from '../src/ledger.ts';
import { signed } from '../src/epay.ts';
import { accountRate } from '../src/price.ts';
import { KeyShop, PoolContendedError } from '../src/keyshop.ts';
import { BitcoinWallet } from '../src/bitcoin.ts';
import { Network } from '../src/upstreams.ts';
import { AutoTopups } from '../src/autotopup.ts';
import { DISABLED_INTERVALS, stubGateway, stubShop } from './helpers.ts';

function fakeReq(body: string): Readable {
  return Readable.from(body === '' ? [] : [Buffer.from(body)]);
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function httpRequest(
  agent: http.Agent,
  url: string,
  opts: { method?: string; headers?: http.OutgoingHttpHeaders; body?: string } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    let settled = false;
    const u = new URL(url);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: opts.method ?? 'GET',
        headers: opts.headers,
        agent,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          resolveReq({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      rejectReq(err);
    });
    if (opts.body !== undefined) req.end(opts.body);
    else req.end();
  });
}

async function closeWithin(app: { close: () => Promise<void>; server: http.Server }, ms = 1000): Promise<number> {
  const t0 = performance.now();
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      app.close(),
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => {
          app.server.closeAllConnections();
          rej(new Error(`app.close() timed out after ${ms}ms`));
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return performance.now() - t0;
}

const TEST_NWC = `nostr+walletconnect://${'a'.repeat(64)}?relay=wss://relay.example.com&secret=${'b'.repeat(64)}`;

test('parseJsonBody parses objects and empty bodies, rejects malformed/non-object/oversized payloads', async () => {
  assert.deepEqual(await parseJsonBody(fakeReq('')), { ok: true, value: {} });
  assert.deepEqual(await parseJsonBody(fakeReq('{"money":10}')), { ok: true, value: { money: 10 } });
  assert.deepEqual(await parseJsonBody(fakeReq('{broken')), { ok: false, status: 400, error: 'bad JSON' });
  assert.deepEqual(await parseJsonBody(fakeReq('   ')), { ok: false, status: 400, error: 'bad JSON' });
  assert.deepEqual(await parseJsonBody(fakeReq('null')), { ok: false, status: 400, error: 'JSON body must be an object' });
  assert.deepEqual(await parseJsonBody(fakeReq('[1,2]')), { ok: false, status: 400, error: 'JSON body must be an object' });
  assert.deepEqual(await parseJsonBody(fakeReq('"str"')), { ok: false, status: 400, error: 'JSON body must be an object' });
  assert.deepEqual(await parseJsonBody(fakeReq('x'.repeat(64 * 1024 + 1))), { ok: false, status: 413, error: 'body too large' });
});

test('invalid or non-object JSON returns 400 on every JSON POST endpoint (never 500 or 503)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's4t-json-'));
  const ledger = new Ledger(join(dir, 'ledger.json'));
  const order = makeKeyOrder('10', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 30 * 60_000 });
  ledger.data.orders.push(order);
  ledger.save();

  const app = await createGatewayServer({
    env: {
      EPAY_KEY: 'synthetic',
      DATA_DIR: dir,
      FIAT: 'eur',
      BTC_PRICE: '100000',
      USD_PER_EUR: '1.2',
      FREE_MODELS: 'deepseek-chat',
      PROOF_SNAPSHOT_HEIGHT: '800000',
      STABLE_ADDR_EVM: '0x0860755f2ac7ae5dd5330d4aeb6a53ed06effe7c',
    },
    ledger,
    gateway: stubGateway({ mintReady: false }),
    shop: stubShop(),
    intervals: DISABLED_INTERVALS,
  });
  const { url: base } = await app.listen(0, '127.0.0.1');

  try {
    const routes = [
      '/api/buy',
      '/api/key',
      '/api/free/chat',
      '/api/autotopup',
      '/api/proof/challenge',
      '/api/proof/claim',
      '/api/hit',
      `/api/order/${order.id}/stable`,
      `/api/order/${order.id}/token`,
    ];
    const payloads = ['{invalid', '   ', 'null', '[]', '123'];

    for (const route of routes) {
      for (const payload of payloads) {
        const res = await fetch(base + route, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: payload,
        });
        const body = (await res.json()) as { error?: string; kind?: string };
        assert.equal(res.status, 400, `${route} with ${JSON.stringify(payload)} returned ${res.status}: ${JSON.stringify(body)}`);
        assert.equal(typeof body.error, 'string');
        if (route === '/api/free/chat') {
          assert.equal(body.kind, 'input', `/api/free/chat must keep kind='input' on ${JSON.stringify(payload)}`);
        }
      }
    }

    const huge = await fetch(base + '/api/buy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'x'.repeat(70 * 1024) }),
    });
    assert.equal(huge.status, 413);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /api/buy serializes openTopups cap and reuse checks under concurrent load', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's4t-race-'));
  const ledger = new Ledger(join(dir, 'ledger.json'));
  const parent = makeKeyOrder('10', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 30 * 60_000 });
  parent.state = 'PAID';
  parent.apiKey = { key: 'sk-synthetic-race-key-0001', baseUrl: 'http://local/v1', tokenId: 42 };
  parent.notify.done = true;
  ledger.data.orders.push(parent);
  ledger.save();

  const slowBtcPrice = async () => {
    await new Promise((r) => setTimeout(r, 25));
    return 100_000;
  };

  const app = await createGatewayServer({
    env: {
      EPAY_KEY: 'synthetic',
      DATA_DIR: dir,
      FIAT: 'eur',
      BTC_PRICE: '100000',
      USD_PER_EUR: '1.2',
      USD_PER_CNY: '0.15',
    },
    ledger,
    gateway: stubGateway(),
    shop: stubShop(),
    btcPrice: slowBtcPrice,
    intervals: DISABLED_INTERVALS,
  });
  const { url: base } = await app.listen(0, '127.0.0.1');

  const buy = async (payload: Record<string, unknown>) => {
    const res = await fetch(base + '/api/buy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return { status: res.status, body: (await res.json()) as { id?: string; reused?: boolean; error?: string } };
  };

  try {
    const key = parent.apiKey.key;
    const sameBurst = await Promise.all(
      Array.from({ length: 5 }, () => buy({ money: 10, currency: 'usd', key })),
    );
    assert.ok(sameBurst.every((r) => r.status === 200));
    const uniqueIds = new Set(sameBurst.map((r) => r.body.id));
    assert.equal(uniqueIds.size, 1, `expected 1 shared order id, got ${uniqueIds.size}`);
    assert.equal(sameBurst.filter((r) => r.body.reused === true).length, 4);
    assert.equal(sameBurst.filter((r) => r.body.reused === undefined).length, 1);
    assert.equal(openTopups(ledger.data, 42, Date.now()).length, 1);

    const distinctBurst = await Promise.all([
      buy({ money: 1, currency: 'usd', key }),
      buy({ money: 100, currency: 'usd', key }),
      buy({ money: 500, currency: 'usd', key }),
      buy({ money: 1, currency: 'eur', key }),
      buy({ money: 10, currency: 'eur', key }),
    ]);
    const okCount = distinctBurst.filter((r) => r.status === 200).length;
    const cappedCount = distinctBurst.filter((r) => r.status === 429).length;
    assert.equal(okCount, 2, `expected exactly 2 additional top-ups up to cap 3, got ${okCount}`);
    assert.equal(cappedCount, 3, `expected 3 requests rejected with 429, got ${cappedCount}`);
    assert.equal(openTopups(ledger.data, 42, Date.now()).length, 3);

    const existingId = sameBurst[0].body.id!;
    const [retryA, retryB, overA, overB] = await Promise.all([
      buy({ money: 10, currency: 'usd', key }),
      buy({ money: 10, currency: 'usd', key }),
      buy({ money: 100, currency: 'eur', key }),
      buy({ money: 500, currency: 'eur', key }),
    ]);
    assert.deepEqual(retryA, { status: 200, body: { id: existingId, reused: true } });
    assert.deepEqual(retryB, { status: 200, body: { id: existingId, reused: true } });
    assert.equal(overA.status, 429);
    assert.equal(overB.status, 429);
    assert.equal(openTopups(ledger.data, 42, Date.now()).length, 3);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createGatewayServer requires EPAY_KEY and supports clean ephemeral listen and idempotent close', async () => {
  await assert.rejects(
    () => createGatewayServer({ env: {}, gateway: stubGateway(), intervals: DISABLED_INTERVALS }),
    /EPAY_KEY is required/,
  );

  const dir = mkdtempSync(join(tmpdir(), 's4t-life-'));
  const app = await createGatewayServer({
    env: { EPAY_KEY: 'synthetic', DATA_DIR: dir, FIAT: 'eur', BTC_PRICE: '100000' },
    gateway: stubGateway(),
    intervals: DISABLED_INTERVALS,
  });
  try {
    const { port, url } = await app.listen(0, '127.0.0.1');
    assert.ok(port > 0);
    const res = await fetch(url + '/healthz');
    assert.equal(res.status, 200);
    const health = (await res.json()) as { status: string; degraded: boolean };
    assert.equal(health.status, 'ok');
    assert.equal(health.degraded, true);
  } finally {
    await app.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('auto.tick() racing with manual POST /api/buy isolates auto top-ups from manual reuse and cap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's4t-auto-race-'));
  const ledger = new Ledger(join(dir, 'ledger.json'));
  const now = Date.now();

  const parentSame = makeKeyOrder('10', { fiat: 'eur', btcPrice: 100_000, now, ttlMs: 30 * 60_000 });
  parentSame.state = 'PAID';
  parentSame.apiKey = { key: 'sk-synthetic-auto-same-0001', baseUrl: 'http://local/v1', tokenId: 77 };
  parentSame.notify.done = true;
  parentSame.auto = { nwc: TEST_NWC, wallet: 'a'.repeat(64), relay: 'relay.example.com', money: '10', below: 50, perDay: 100, since: now - 1000, failures: 0 };

  const parentCap = makeKeyOrder('10', { fiat: 'eur', btcPrice: 100_000, now, ttlMs: 30 * 60_000 });
  parentCap.state = 'PAID';
  parentCap.apiKey = { key: 'sk-synthetic-auto-cap-0002', baseUrl: 'http://local/v1', tokenId: 78 };
  parentCap.notify.done = true;
  parentCap.auto = { nwc: TEST_NWC, wallet: 'a'.repeat(64), relay: 'relay.example.com', money: '10', below: 50, perDay: 100, since: now - 1000, failures: 0 };

  ledger.data.orders.push(parentSame, parentCap);
  ledger.save();

  let poolGate: { entered: ReturnType<typeof deferred<void>>; release: ReturnType<typeof deferred<void>> } | undefined;
  let remainingForToken: Record<number, number> = { 77: 1, 78: 100 };

  const app = await createGatewayServer({
    env: { EPAY_KEY: 'synthetic', DATA_DIR: dir, FIAT: 'eur', BTC_PRICE: '100000', USD_PER_EUR: '1.2' },
    ledger,
    gateway: stubGateway(),
    shop: stubShop(10_000, {
      remaining: async (tokenId) => remainingForToken[tokenId] ?? 100,
      pool: async () => {
        if (poolGate) {
          const g = poolGate;
          poolGate = undefined;
          g.entered.resolve();
          await g.release.promise;
        }
        return { quota: 10_000, owed: 0, available: 10_000 };
      },
    }),
    intervals: DISABLED_INTERVALS,
  });
  const { url: base } = await app.listen(0, '127.0.0.1');

  try {
    const gate1 = { entered: deferred(), release: deferred() };
    poolGate = gate1;

    const trigger1 = await fetch(base + '/api/autotopup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: parentSame.apiKey.key, money: '10', below: 50, perDay: 100 }),
    });
    assert.equal(trigger1.status, 200);
    await gate1.entered.promise;

    const manualSameP = fetch(base + '/api/buy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ money: 10, currency: 'eur', key: parentSame.apiKey.key }),
    });
    await new Promise((r) => setTimeout(r, 20));
    gate1.release.resolve();

    const manualSameRes = await manualSameP;
    const manualSameBody = (await manualSameRes.json()) as { id?: string; reused?: boolean };
    assert.equal(manualSameRes.status, 200);
    assert.equal(manualSameBody.reused, undefined);
    const manualOrder = ledger.order(manualSameBody.id!);
    assert.ok(manualOrder);
    assert.equal(manualOrder.bonus, 5);
    assert.equal(manualOrder.ref, 'direct');
    assert.equal(manualOrder.topup?.auto, undefined);

    const autoOrders1 = ledger.data.orders.filter((o) => o.kind === 'keytopup' && o.topup?.of === parentSame.id && o.ref === 'auto');
    assert.equal(autoOrders1.length, 1);
    assert.notEqual(autoOrders1[0].id, manualOrder.id);
    assert.ok(autoOrders1[0].topup?.auto);

    remainingForToken = { 77: 100, 78: 1 };
    for (const amount of [1, 100]) {
      const buyRes: Response = await fetch(base + '/api/buy', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ money: amount, currency: 'eur', key: parentCap.apiKey.key }),
      });
      assert.equal(buyRes.status, 200);
    }
    assert.equal(openTopups(ledger.data, 78, Date.now()).length, 2);

    const gate2 = { entered: deferred(), release: deferred() };
    poolGate = gate2;
    const trigger2 = await fetch(base + '/api/autotopup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: parentCap.apiKey.key, money: '10', below: 50, perDay: 100 }),
    });
    assert.equal(trigger2.status, 200);
    await gate2.entered.promise;

    const manualThirdP = fetch(base + '/api/buy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ money: 500, currency: 'eur', key: parentCap.apiKey.key }),
    });
    await new Promise((r) => setTimeout(r, 20));
    gate2.release.resolve();

    const manualThirdRes = await manualThirdP;
    assert.equal(manualThirdRes.status, 200);
    assert.equal(openTopups(ledger.data, 78, Date.now()).length, 3);

    const autoLedger = new Ledger(join(dir, 'auto-merge.json'));
    const k = makeKeyOrder('10', { fiat: 'eur', btcPrice: 100_000, now, ttlMs: 30 * 60_000 });
    k.state = 'PAID';
    k.apiKey = { key: 'sk-synthetic-auto-merge-0003', baseUrl: 'http://local/v1', tokenId: 79 };
    k.auto = { nwc: TEST_NWC, wallet: 'a'.repeat(64), relay: 'relay.example.com', money: '10', below: 50, perDay: 100, since: now - 1000, failures: 0 };
    autoLedger.data.orders.push(k);
    const presetAuto: { sentAt?: number; outcome?: 'paid' | 'declined' | 'unknown'; error?: string } = { error: 'pre-existing' };
    let createdOrderId = '';
    const autoRunner = new AutoTopups({
      data: () => autoLedger.data,
      save: () => {},
      remaining: async () => 1,
      newTopup: async (keyOrder, money) => {
        const order = makeKeyOrder(money, { fiat: 'eur', btcPrice: 100_000, now, ttlMs: 30 * 60_000 });
        order.kind = 'keytopup';
        order.topup = { of: keyOrder.id, tokenId: keyOrder.apiKey!.tokenId, keyHint: 'sk-…0003', auto: presetAuto };
        autoLedger.data.orders.push(order);
        createdOrderId = order.id;
        return order;
      },
      invoice: async () => 'lnbc100',
      checkSoon: () => {},
      pay: async () => ({ preimage: '00' }),
      now: () => now,
      log: () => {},
    });
    await autoRunner.tick();
    assert.equal(autoLedger.order(createdOrderId)?.topup?.auto, presetAuto);
    assert.equal(presetAuto.error, 'pre-existing');
    assert.equal(presetAuto.outcome, 'paid');
  } finally {
    await closeWithin(app);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('oversized >=256KB POST returns 413 with connection: close, avoids ECONNRESET on keepAlive agent, and closes <1s with funnel flush', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's4t-413-'));
  const app = await createGatewayServer({
    env: {
      EPAY_KEY: 'synthetic',
      DATA_DIR: dir,
      FIAT: 'eur',
      BTC_PRICE: '100000',
      FREE_MODELS: 'deepseek-chat',
    },
    gateway: stubGateway(),
    shop: stubShop(),
    intervals: DISABLED_INTERVALS,
  });
  const { port, url: base } = await app.listen(0, '127.0.0.1');
  const agent = new http.Agent({ keepAlive: true });
  let halfOpenSock: net.Socket | undefined;

  try {
    const hit = await httpRequest(agent, base + '/api/hit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ref: 'p02', first: true }),
    });
    assert.equal(hit.status, 204);

    const routes: Array<{ path: string; type: string; body: string }> = [
      { path: '/api/buy', type: 'application/json', body: JSON.stringify({ key: 'x'.repeat(260 * 1024) }) },
      { path: '/api/free/chat', type: 'application/json', body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'y'.repeat(260 * 1024) }] }) },
      { path: '/submit.php', type: 'application/x-www-form-urlencoded', body: 'name=' + 'z'.repeat(260 * 1024) },
    ];

    for (const r of routes) {
      const res = await httpRequest(agent, base + r.path, {
        method: 'POST',
        headers: { 'content-type': r.type },
        body: r.body,
      });
      assert.equal(res.status, 413, `${r.path} expected 413, got ${res.status}`);
      assert.equal(res.headers.connection, 'close', `${r.path} expected connection: close`);

      const next = await httpRequest(agent, base + '/healthz');
      assert.equal(next.status, 200, `follow-up GET /healthz after ${r.path} 413 failed`);
    }

    halfOpenSock = net.connect(port, '127.0.0.1');
    const got413 = new Promise<string>((resolveSock, rejectSock) => {
      let buf = '';
      halfOpenSock!.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.includes('body too large')) resolveSock(buf);
      });
      halfOpenSock!.on('error', rejectSock);
    });
    halfOpenSock.write(
      `POST /api/buy HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: keep-alive\r\nContent-Type: application/json\r\nContent-Length: ${300 * 1024}\r\n\r\n` +
      'a'.repeat(80 * 1024),
    );
    const rawResp = await got413;
    assert.match(rawResp, /^HTTP\/1\.1 413 /);
    assert.match(rawResp, /\r\nconnection: close\r\n/i);

    const elapsed = await closeWithin(app, 1000);
    assert.ok(elapsed < 1000, `close took ${elapsed.toFixed(1)}ms`);
    assert.equal(existsSync(join(dir, 'funnel.json')), true);
  } finally {
    halfOpenSock?.destroy();
    agent.destroy();
    await app.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test('listen()/close() lifecycle handles pre-close, mid-tick/mid-bind close, concurrent close, active SSE, double listen, and IPv6 URLs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's4t-lifecycle-'));
  try {
    {
      let ticks = 0;
      const app = await createGatewayServer({
        env: { EPAY_KEY: 'synthetic', DATA_DIR: join(dir, 'a1'), FIAT: 'eur', BTC_PRICE: '100000' },
        gateway: stubGateway({ tick: async () => { ticks++; } }),
        intervals: DISABLED_INTERVALS,
      });
      await app.close();
      await assert.rejects(() => app.listen(0, '127.0.0.1'), /closed/i);
      assert.equal(ticks, 0);
      assert.equal(app.server.listening, false);
    }

    {
      const tickStarted = deferred();
      const releaseTick = deferred();
      const app = await createGatewayServer({
        env: { EPAY_KEY: 'synthetic', DATA_DIR: join(dir, 'a2'), FIAT: 'eur', BTC_PRICE: '100000' },
        gateway: stubGateway({
          tick: async () => {
            tickStarted.resolve();
            await releaseTick.promise;
          },
        }),
        intervals: DISABLED_INTERVALS,
      });
      const listenP = app.listen(0, '127.0.0.1');
      await tickStarted.promise;
      let closeDone = false;
      const closeP = app.close().then(() => { closeDone = true; });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(closeDone, false);
      releaseTick.resolve();
      await assert.rejects(() => listenP, /closed/i);
      await closeP;
      assert.equal(app.server.listening, false);
    }

    {
      const app = await createGatewayServer({
        env: { EPAY_KEY: 'synthetic', DATA_DIR: join(dir, 'a3'), FIAT: 'eur', BTC_PRICE: '100000' },
        gateway: stubGateway(),
        intervals: DISABLED_INTERVALS,
      });
      let listenCalled = false;
      let closeP: Promise<void> | undefined;
      const origListen = app.server.listen.bind(app.server);
      app.server.listen = ((...args: Parameters<typeof app.server.listen>) => {
        listenCalled = true;
        const ret = origListen(...args);
        assert.equal(app.server.listening, false);
        closeP = app.close();
        return ret;
      }) as typeof app.server.listen;
      await assert.rejects(() => app.listen(0, '127.0.0.1'), /closed/i);
      assert.equal(listenCalled, true);
      assert.ok(closeP);
      await closeP;
      assert.equal(app.server.listening, false);
    }

    {
      const bgStarted = deferred();
      const releaseBg = deferred();
      let tickCount = 0;
      const subDir = join(dir, 'b');
      const app = await createGatewayServer({
        env: { EPAY_KEY: 'synthetic', DATA_DIR: subDir, FIAT: 'eur', BTC_PRICE: '100000' },
        gateway: stubGateway({
          tick: async () => {
            tickCount++;
            if (tickCount === 2) {
              bgStarted.resolve();
              await releaseBg.promise;
            }
          },
        }),
        intervals: { ...DISABLED_INTERVALS, gwTickMs: 10 },
      });
      const { url } = await app.listen(0, '127.0.0.1');
      await fetch(url + '/api/hit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ref: 'concurrent-close', first: true }),
      });
      await bgStarted.promise;

      let c1Done = false;
      let c2Done = false;
      const c1 = app.close().then(() => { c1Done = true; });
      const c2 = app.close().then(() => { c2Done = true; });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(c1Done, false);
      assert.equal(c2Done, false);
      assert.equal(existsSync(join(subDir, 'funnel.json')), false);

      releaseBg.resolve();
      await Promise.all([c1, c2]);
      assert.equal(app.server.listening, false);
      assert.equal(existsSync(join(subDir, 'funnel.json')), true);
    }

    {
      const upstreamAborted = deferred();
      const upstream = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
        req.on('close', () => upstreamAborted.resolve());
      });
      await new Promise<void>((resolveUp) => upstream.listen(0, '127.0.0.1', resolveUp));
      const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

      const app = await createGatewayServer({
        env: {
          EPAY_KEY: 'synthetic',
          DATA_DIR: join(dir, 'c'),
          FIAT: 'eur',
          BTC_PRICE: '100000',
          FREE_MODELS: 'deepseek-chat',
        },
        gateway: stubGateway(),
        shop: stubShop(10_000, {
          url: upstreamUrl,
          freeToken: async () => ({ id: 1, key: 'sk-synthetic-free' }),
          resetFreeToken: async () => ({ status: 1 }),
        }),
        intervals: DISABLED_INTERVALS,
      });
      const { url } = await app.listen(0, '127.0.0.1');
      const agent = new http.Agent({ keepAlive: true });
      try {
        const firstChunk = deferred<string>();
        const u = new URL(url + '/api/free/chat');
        const req = http.request(
          {
            hostname: u.hostname,
            port: u.port,
            path: u.pathname,
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            agent,
          },
          (res) => {
            res.on('data', (d: Buffer) => firstChunk.resolve(d.toString('utf8')));
          },
        );
        req.on('error', () => {});
        req.end(JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] }));
        const chunk = await firstChunk.promise;
        assert.match(chunk, /data:/);

        const elapsed = await closeWithin(app, 1000);
        assert.ok(elapsed < 1000, `SSE close took ${elapsed.toFixed(1)}ms`);
        await Promise.race([
          upstreamAborted.promise,
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('upstream SSE was not aborted')), 500)),
        ]);
      } finally {
        agent.destroy();
        upstream.closeAllConnections();
        await new Promise<void>((resolveUp) => upstream.close(() => resolveUp()));
      }
    }

    {
      const tickStarted = deferred();
      const releaseTick = deferred();
      let tickCalls = 0;
      const app = await createGatewayServer({
        env: { EPAY_KEY: 'synthetic', DATA_DIR: join(dir, 'd'), FIAT: 'eur', BTC_PRICE: '100000' },
        gateway: stubGateway({
          tick: async () => {
            tickCalls++;
            if (tickCalls === 2) {
              tickStarted.resolve();
              await releaseTick.promise;
            }
          },
        }),
        intervals: DISABLED_INTERVALS,
      });
      try {
        const baseError = app.server.listenerCount('error');
        const baseListening = app.server.listenerCount('listening');
        await assert.rejects(() => app.listen(-1, '127.0.0.1'));
        assert.equal(app.server.listenerCount('error'), baseError);
        assert.equal(app.server.listenerCount('listening'), baseListening);

        const firstListen = app.listen(0, '127.0.0.1');
        await tickStarted.promise;
        await assert.rejects(() => app.listen(0, '127.0.0.1'), /already listening/i);
        releaseTick.resolve();
        await firstListen;

        await assert.rejects(() => app.listen(0, '127.0.0.1'), /already listening/i);
        await assert.rejects(() => app.listen(0, '127.0.0.1'), /already listening/i);
        assert.equal(app.server.listenerCount('error'), baseError);
        assert.equal(app.server.listenerCount('listening'), baseListening);
      } finally {
        releaseTick.resolve();
        await closeWithin(app);
      }
    }

    {
      const app = await createGatewayServer({
        env: { EPAY_KEY: 'synthetic', DATA_DIR: join(dir, 'e'), FIAT: 'eur', BTC_PRICE: '100000' },
        gateway: stubGateway(),
        intervals: DISABLED_INTERVALS,
      });
      try {
        const { port, url } = await app.listen(0, '::1');
        assert.equal(url, `http://[::1]:${port}`);
        const res = await fetch(url + '/healthz');
        assert.equal(res.status, 200);
      } finally {
        await closeWithin(app);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('slow accountRate on POST /api/buy does not head-of-line block POST /submit.php or cached reuse', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's4t-hol-'));
  const ledger = new Ledger(join(dir, 'ledger.json'));
  const parent = makeKeyOrder('10', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 30 * 60_000 });
  parent.state = 'PAID';
  parent.apiKey = { key: 'sk-synthetic-hol-key-0001', baseUrl: 'http://local/v1', tokenId: 91 };
  parent.notify.done = true;
  ledger.data.orders.push(parent);
  ledger.save();

  const slowRateStarted = deferred();
  const releaseSlowRate = deferred<number>();
  let blockSlowUsd = false;

  const app = await createGatewayServer({
    env: {
      EPAY_KEY: 'synthetic',
      EPAY_PID: '1001',
      DATA_DIR: dir,
      FIAT: 'eur',
      BTC_PRICE: '100000',
    },
    ledger,
    gateway: stubGateway(),
    shop: stubShop(),
    accountRate: async (currency) => {
      if (currency === 'usd' && blockSlowUsd) {
        slowRateStarted.resolve();
        return releaseSlowRate.promise;
      }
      return currency === 'eur' ? 1 : 0.8;
    },
    intervals: DISABLED_INTERVALS,
  });
  const { url: base } = await app.listen(0, '127.0.0.1');

  try {
    const seedRes = await fetch(base + '/api/buy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ money: 10, currency: 'usd', key: parent.apiKey.key }),
    });
    const seedBody = (await seedRes.json()) as { id: string };
    assert.equal(seedRes.status, 200);

    blockSlowUsd = true;
    const safetyTimer = setTimeout(() => releaseSlowRate.resolve(0.8), 350);
    try {
      const slowBuyP = fetch(base + '/api/buy', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ money: 100, currency: 'usd' }),
      });
      await slowRateStarted.promise;

      const params = signed(
        {
          pid: '1001',
          type: 'bitcoin',
          out_trade_no: 'HOL-ORDER-1',
          notify_url: 'https://merchant.example/cb',
          name: 'HOL test',
          money: '5.00',
        },
        'synthetic',
      );
      const t0 = performance.now();
      const submitRes = await fetch(base + '/submit.php', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
        redirect: 'manual',
      });
      const submitMs = performance.now() - t0;
      assert.equal(submitRes.status, 302);
      assert.match(submitRes.headers.get('location') ?? '', /^\/pay\//);
      assert.ok(submitMs < 100, `/submit.php blocked for ${submitMs.toFixed(1)}ms`);

      const tReuse = performance.now();
      const reuseRes = await fetch(base + '/api/buy', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ money: 10, currency: 'usd', key: parent.apiKey.key }),
      });
      const reuseMs = performance.now() - tReuse;
      assert.equal(reuseRes.status, 200);
      assert.deepEqual(await reuseRes.json(), { id: seedBody.id, reused: true });
      assert.ok(reuseMs < 100, `reused /api/buy blocked for ${reuseMs.toFixed(1)}ms`);

      releaseSlowRate.resolve(0.8);
      const slowBuyRes = await slowBuyP;
      assert.equal(slowBuyRes.status, 200);
    } finally {
      clearTimeout(safetyTimer);
    }
  } finally {
    releaseSlowRate.resolve(0.8);
    await closeWithin(app);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('failing gw.tick() and invalid merchant/URL orders in notifyLoop() do not trigger unhandledRejection and app.close() completes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's4t-unhandled-'));
  const ledger = new Ledger(join(dir, 'ledger.json'));
  const now = Date.now();

  const missingMerchantOrder = makeOrder(
    { pid: 'removed-pid', type: 'bitcoin', out_trade_no: 'M1', notify_url: 'http://127.0.0.1:1/cb', name: 'Missing merchant', money: '1.00' },
    { fiat: 'eur', btcPrice: 100_000, now, ttlMs: 30 * 60_000 },
  );
  missingMerchantOrder.state = 'PAID';
  missingMerchantOrder.notify.nextAt = 0;

  const badUrlOrder = makeOrder(
    { pid: '1001', type: 'bitcoin', out_trade_no: 'M2', notify_url: 'not a url', name: 'Bad URL', money: '1.00' },
    { fiat: 'eur', btcPrice: 100_000, now, ttlMs: 30 * 60_000 },
  );
  badUrlOrder.state = 'PAID';
  badUrlOrder.notify.nextAt = 0;

  ledger.data.orders.push(missingMerchantOrder, badUrlOrder);
  ledger.save();

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  let tickCalls = 0;
  const app = await createGatewayServer({
    env: { EPAY_KEY: 'synthetic', EPAY_PID: '1001', DATA_DIR: dir, FIAT: 'eur', BTC_PRICE: '100000' },
    ledger,
    gateway: stubGateway({
      tick: async () => {
        tickCalls++;
        if (tickCalls > 1) throw new Error('simulated tick boom');
      },
    }),
    intervals: { ...DISABLED_INTERVALS, gwTickMs: 15, notifyMs: 15 },
  });

  try {
    await app.listen(0, '127.0.0.1');
    for (let i = 0; i < 60; i++) {
      if (tickCalls >= 3 && missingMerchantOrder.notify.attempts >= 1 && badUrlOrder.notify.attempts >= 1) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(tickCalls >= 3, `expected failing tick to retry, saw ${tickCalls}`);
    assert.ok(missingMerchantOrder.notify.attempts >= 1);
    assert.match(missingMerchantOrder.notify.lastError ?? '', /Merchant unavailable/);
    assert.ok(missingMerchantOrder.notify.nextAt > now);
    assert.ok(badUrlOrder.notify.attempts >= 1);
    assert.ok(badUrlOrder.notify.nextAt > now);

    await closeWithin(app);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await app.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test('env and FX injection closed loop: case-insensitive accountRate, usdPerFiat derivation, per-env MODEL_ALIAS_SUFFIX, and server.ts smoke', async () => {
  assert.equal(await accountRate('EUR', { FIAT: 'eur' }), 1);
  assert.equal(await accountRate('USD', { FIAT: 'eur', USD_PER_EUR: '1.25' }), 0.8);

  const dir = mkdtempSync(join(tmpdir(), 's4t-env-fx-'));
  const mockApi = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/api/pricing') {
      res.end(JSON.stringify({
        data: [
          { model_name: 'claude-5', enable_groups: ['default'], vendor_id: 1, model_ratio: 1, completion_ratio: 5, supported_endpoint_types: ['anthropic'] },
          { model_name: 'claude-5-alt', enable_groups: ['default'], vendor_id: 1, model_ratio: 1, completion_ratio: 5, supported_endpoint_types: ['anthropic'] },
          { model_name: 'gpt-6', enable_groups: ['default'], vendor_id: 2, model_ratio: 1, completion_ratio: 4, supported_endpoint_types: ['openai'] },
        ],
        vendors: [{ id: 1, name: 'Anthropic' }, { id: 2, name: 'OpenAI' }],
        group_ratio: { default: 1 },
      }));
      return;
    }
    if (url.pathname === '/api/user/self') {
      res.end(JSON.stringify({ success: true, data: { group: 'default', quota: 500_000_000 } }));
      return;
    }
    if (url.pathname === '/api/status') {
      res.end(JSON.stringify({ success: true, data: { quota_per_unit: 500_000, price: 1, server_address: 'http://local' } }));
      return;
    }
    if (url.pathname === '/api/log/self') {
      res.end(JSON.stringify({
        success: true,
        data: { items: [{ id: 1, request_id: 'req-1', created_at: 1000, model_name: 'claude-5-alt', channel: 10 }] },
      }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((resolveApi) => mockApi.listen(0, '127.0.0.1', resolveApi));
  const apiUrl = `http://127.0.0.1:${(mockApi.address() as AddressInfo).port}`;

  const upstreamsFile = join(dir, 'upstreams.json');
  writeFileSync(
    upstreamsFile,
    JSON.stringify({
      generatedAt: 1000,
      group: 'default',
      providers: [{
        name: 'A',
        nodes: [{ name: 'A1', provider: 'A', channel: 10, active: true, families: ['Claude', 'GPT'], models: ['claude-5', 'claude-5-alt', 'gpt-6'] }],
      }],
      routes: {
        'claude-5': [[{ node: 'A1', share: 1 }]],
        'claude-5-alt': [[{ node: 'A1', share: 1 }]],
        'gpt-6': [[{ node: 'A1', share: 1 }]],
      },
    }),
  );

  try {
    const shopWithAlias = KeyShop.fromEnv({
      NEWAPI_URL: apiUrl,
      NEWAPI_USER_ID: '1',
      NEWAPI_TOKEN: 'synthetic',
      MODEL_ALIAS_SUFFIX: '-alt$',
    })!;
    const shopWithoutAlias = KeyShop.fromEnv({
      NEWAPI_URL: apiUrl,
      NEWAPI_USER_ID: '1',
      NEWAPI_TOKEN: 'synthetic',
    })!;
    assert.deepEqual((await shopWithAlias.models()).map((m) => m.model), ['claude-5', 'gpt-6']);
    assert.deepEqual((await shopWithoutAlias.models()).map((m) => m.model), ['claude-5', 'claude-5-alt', 'gpt-6']);

    const netWithAlias = Network.fromEnv(shopWithAlias, { UPSTREAMS_FILE: upstreamsFile, MODEL_ALIAS_SUFFIX: '-alt$' })!;
    const netWithoutAlias = Network.fromEnv(shopWithoutAlias, { UPSTREAMS_FILE: upstreamsFile })!;
    const viewWith = await netWithAlias.view();
    const viewWithout = await netWithoutAlias.view();
    assert.deepEqual(Object.keys(viewWith.routes), ['claude-5', 'gpt-6']);
    assert.equal(viewWith.recent[0]?.model, 'claude-5');
    assert.deepEqual(Object.keys(viewWithout.routes), ['claude-5', 'claude-5-alt', 'gpt-6']);
    assert.equal(viewWithout.recent[0]?.model, 'claude-5-alt');

    const usdCalls: string[] = [];
    const app = await createGatewayServer({
      env: { EPAY_KEY: 'synthetic', DATA_DIR: join(dir, 'fx'), FIAT: 'eur', BTC_PRICE: '100000' },
      gateway: stubGateway(),
      shop: stubShop(),
      usdPerFiat: async (f) => {
        const code = (f ?? 'eur').toLowerCase();
        usdCalls.push(code);
        if (code === 'usd') return 1;
        if (code === 'eur') return 1.25;
        throw new Error(`unexpected fiat ${code}`);
      },
      intervals: DISABLED_INTERVALS,
    });
    const { url } = await app.listen(0, '127.0.0.1');
    try {
      const shopRes = await fetch(url + '/api/shop?currency=usd');
      assert.equal(shopRes.status, 200);
      const shopJson = (await shopRes.json()) as { accountRate: number };
      assert.equal(shopJson.accountRate, 0.8);

      const buyRes = await fetch(url + '/api/buy', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ money: 10, currency: 'usd' }),
      });
      assert.equal(buyRes.status, 200);
      const { id } = (await buyRes.json()) as { id: string };
      assert.equal(app.ledger.order(id)?.money, '8');
      assert.ok(usdCalls.includes('usd') && usdCalls.includes('eur'));
    } finally {
      await closeWithin(app);
    }

    const smokeDir = join(dir, 'smoke');
    const repoRoot = resolve(import.meta.dirname, '..');
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.ts'], {
      cwd: repoRoot,
      env: {
        PATH: process.env.PATH,
        PORT: '0',
        EPAY_KEY: 'synthetic-smoke-key',
        DATA_DIR: smokeDir,
        FIAT: 'eur',
        BTC_PRICE: '100000',
        MINT_URL: 'http://127.0.0.1:1',
        NEWAPI_URL: 'http://127.0.0.1:1',
        NEWAPI_USER_ID: '1',
        NEWAPI_TOKEN: 'synthetic',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      const smokePort = await new Promise<number>((resolvePort, rejectPort) => {
        let out = '';
        let err = '';
        const timer = setTimeout(() => rejectPort(new Error(`server.ts smoke timed out. stdout=${out} stderr=${err}`)), 5000);
        child.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
          const m = out.match(/gateway on http:\/\/127\.0\.0\.1:(\d+)/);
          if (m) {
            clearTimeout(timer);
            resolvePort(Number(m[1]));
          }
        });
        child.stderr.on('data', (chunk: Buffer) => { err += chunk.toString('utf8'); });
        child.once('exit', (code) => {
          clearTimeout(timer);
          rejectPort(new Error(`server.ts exited early with code ${code}. stdout=${out} stderr=${err}`));
        });
      });

      const healthRes = await fetch(`http://127.0.0.1:${smokePort}/healthz`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as { status: string; degraded: boolean };
      assert.equal(health.status, 'ok');
      assert.equal(health.degraded, true);

      const hitRes = await fetch(`http://127.0.0.1:${smokePort}/api/hit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ref: 'smoke', first: true }),
      });
      assert.equal(hitRes.status, 204);

      const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
        const timer = setTimeout(() => rejectExit(new Error('server.ts did not exit on SIGTERM')), 3000);
        child.once('exit', (code) => {
          clearTimeout(timer);
          resolveExit(code);
        });
        child.kill('SIGTERM');
      });
      assert.equal(exitCode, 0);
      assert.equal(existsSync(join(smokeDir, 'funnel.json')), true);
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  } finally {
    mockApi.closeAllConnections();
    await new Promise<void>((resolveApi) => mockApi.close(() => resolveApi()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /api/autotopup off:true during poolLeft and app.close() during auto.tick() abort without creating phantom orders', async () => {
  {
    const dir = mkdtempSync(join(tmpdir(), 's4t-auto-off-'));
    const ledgerFile = join(dir, 'ledger.json');
    const ledger = new Ledger(ledgerFile);
    const now = Date.now();
    const key = makeKeyOrder('10', { fiat: 'eur', btcPrice: 100_000, now, ttlMs: 30 * 60_000 });
    key.state = 'PAID';
    key.apiKey = { key: 'sk-synthetic-auto-off-e2e', baseUrl: 'http://local/v1', tokenId: 11 };
    key.notify.done = true;
    key.auto = { nwc: TEST_NWC, wallet: 'a'.repeat(64), relay: 'relay.example.com', money: '10', below: 50, perDay: 100, since: now - 1000, failures: 0 };
    ledger.data.orders.push(key);
    ledger.save();

    const poolEntered = deferred();
    const poolRelease = deferred();
    let holdPool = true;
    const app = await createGatewayServer({
      env: { EPAY_KEY: 'synthetic', DATA_DIR: dir, FIAT: 'eur', BTC_PRICE: '100000' },
      ledger,
      gateway: stubGateway(),
      shop: stubShop(100, {
        remaining: async () => 1,
        pool: async () => {
          if (holdPool) {
            holdPool = false;
            poolEntered.resolve();
            await poolRelease.promise;
          }
          return { quota: 100, owed: 0, available: 100 };
        },
      }),
      intervals: DISABLED_INTERVALS,
    });
    const { url } = await app.listen(0, '127.0.0.1');
    try {
      const onRes = await fetch(url + '/api/autotopup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: key.apiKey.key, money: '10', below: 50, perDay: 100 }),
      });
      assert.equal(onRes.status, 200);
      await poolEntered.promise;

      const offRes = await fetch(url + '/api/autotopup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: key.apiKey.key, off: true }),
      });
      assert.equal(offRes.status, 200);
      assert.deepEqual(await offRes.json(), { auto: null });

      poolRelease.resolve();
      await closeWithin(app);

      assert.equal(ledger.data.orders.filter((o) => o.kind === 'keytopup').length, 0);
      const disk = JSON.parse(readFileSync(ledgerFile, 'utf8')) as typeof ledger.data;
      assert.equal(disk.orders.filter((o) => o.kind === 'keytopup').length, 0);
      assert.equal(pendingMoney(disk, Date.now()), 0);
    } finally {
      poolRelease.resolve();
      await app.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  }

  {
    const dir = mkdtempSync(join(tmpdir(), 's4t-auto-close-'));
    const ledger = new Ledger(join(dir, 'ledger.json'));
    const now = Date.now();
    const k1 = makeKeyOrder('10', { fiat: 'eur', btcPrice: 100_000, now, ttlMs: 30 * 60_000 });
    k1.state = 'PAID';
    k1.apiKey = { key: 'sk-synthetic-auto-close-1', baseUrl: 'http://local/v1', tokenId: 42 };
    k1.notify.done = true;
    k1.auto = { nwc: TEST_NWC, wallet: 'a'.repeat(64), relay: 'relay.example.com', money: '10', below: 5, perDay: 20, since: now, failures: 0 };
    const k2 = makeKeyOrder('10', { fiat: 'eur', btcPrice: 100_000, now, ttlMs: 30 * 60_000 });
    k2.state = 'PAID';
    k2.apiKey = { key: 'sk-synthetic-auto-close-2', baseUrl: 'http://local/v1', tokenId: 43 };
    k2.notify.done = true;
    k2.auto = { nwc: TEST_NWC, wallet: 'a'.repeat(64), relay: 'relay.example.com', money: '10', below: 5, perDay: 20, since: now, failures: 0 };
    ledger.data.orders.push(k1, k2);
    ledger.save();

    const remEntered = deferred();
    const remRelease = deferred<number>();
    let remainingCalls = 0;
    let btcPriceCalls = 0;
    let ensureQuoteCalls = 0;

    const app = await createGatewayServer({
      env: { EPAY_KEY: 'synthetic', DATA_DIR: dir, FIAT: 'eur', POOL_RESERVE: '0' },
      ledger,
      gateway: stubGateway({
        mintReady: true,
        ensureQuote: async (id) => {
          ensureQuoteCalls++;
          const o = ledger.order(id)!;
          o.quote = { id: 'q-' + id, request: 'lnbc-' + id };
          return o;
        },
      }),
      shop: stubShop(100, {
        remaining: async (tid) => {
          remainingCalls++;
          if (tid === 42) {
            remEntered.resolve();
            return remRelease.promise;
          }
          return 0.1;
        },
      }),
      btcPrice: async () => { btcPriceCalls++; return 100_000; },
      usdPerFiat: async () => 1.2,
      intervals: { ...DISABLED_INTERVALS, autoTopupMs: 15 },
    });
    try {
      await app.listen(0, '127.0.0.1');
      await remEntered.promise;
      const closeP = closeWithin(app);
      await new Promise((r) => setTimeout(r, 15));
      remRelease.resolve(0.1);
      await closeP;
      assert.equal(remainingCalls, 1);
      assert.equal(btcPriceCalls, 0);
      assert.equal(ensureQuoteCalls, 0);
      assert.equal(ledger.data.orders.filter((o) => o.kind === 'keytopup').length, 0);
    } finally {
      remRelease.resolve(0.1);
      await app.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('pool() cache race with notifyLoop createKey() never oversells pool quota', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's4t-pool-race-'));
  const ledger = new Ledger(join(dir, 'ledger.json'));
  const now = Date.now();
  const paidOrder = makeKeyOrder('15', { fiat: 'eur', btcPrice: 100_000, now, ttlMs: 30 * 60_000 });
  paidOrder.state = 'PAID';
  paidOrder.notify.nextAt = 0;
  ledger.data.orders.push(paidOrder);
  ledger.save();

  const tokens: Array<Record<string, any>> = [];
  const scanEntered = deferred();
  const scanRelease = deferred();
  let holdFirstScan = true;
  let allowCreateKey = false;

  const mockApi = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const b = body ? JSON.parse(body) : {};
    const u = new URL(req.url ?? '/', 'http://local');
    res.setHeader('content-type', 'application/json');
    let data: unknown;
    if (u.pathname === '/api/status') data = { quota_per_unit: 500_000, price: 1, server_address: 'http://local' };
    else if (u.pathname === '/api/user/self') data = { quota: 35 * 500_000 };
    else if (u.pathname === '/api/token/search') {
      if (!allowCreateKey) { res.statusCode = 500; res.end('{}'); return; }
      data = tokens.filter((t) => t.name === u.searchParams.get('keyword'));
    } else if (u.pathname === '/api/token/' && req.method === 'POST') {
      tokens.push({ ...b, id: tokens.length + 1, used_quota: 0, status: 1 });
      data = null;
    } else if (u.pathname === '/api/token/' && req.method === 'GET') {
      const snap = { items: [...tokens], total: tokens.length };
      if (holdFirstScan) {
        holdFirstScan = false;
        scanEntered.resolve();
        await scanRelease.promise;
      }
      data = snap;
    } else {
      const m = u.pathname.match(/^\/api\/token\/(\d+)\/key$/);
      if (m) data = { key: 'sk-synthetic-' + m[1] };
    }
    res.end(JSON.stringify({ success: true, data }));
  });
  await new Promise<void>((r) => mockApi.listen(0, '127.0.0.1', r));
  const apiUrl = `http://127.0.0.1:${(mockApi.address() as AddressInfo).port}`;

  const app = await createGatewayServer({
    env: {
      EPAY_KEY: 'synthetic',
      DATA_DIR: dir,
      FIAT: 'eur',
      BTC_PRICE: '100000',
      NEWAPI_URL: apiUrl,
      NEWAPI_USER_ID: '1',
      NEWAPI_TOKEN: 'synthetic',
      POOL_RESERVE: '10',
    },
    ledger,
    gateway: stubGateway(),
    intervals: { ...DISABLED_INTERVALS, notifyMs: 15 },
  });
  const { url } = await app.listen(0, '127.0.0.1');

  try {
    const buy1P = fetch(url + '/api/buy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ money: 10 }),
    });
    await scanEntered.promise;
    allowCreateKey = true;
    paidOrder.notify.nextAt = 0;
    for (let i = 0; i < 100 && !paidOrder.notify.done; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(paidOrder.notify.done, true);
    scanRelease.resolve();

    const buy1 = await buy1P;
    assert.equal(buy1.status, 503);

    const buy2 = await fetch(url + '/api/buy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ money: 10 }),
    });
    assert.equal(buy2.status, 503);
    assert.equal(pendingMoney(ledger.data, Date.now()), 0);
  } finally {
    scanRelease.resolve();
    await closeWithin(app);
    mockApi.closeAllConnections();
    await new Promise<void>((r) => mockApi.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('app.close() drains keep-alive requests with connection: close, aborts slowloris/disconnected/hung handlers, and flushes funnel', async () => {
  {
    const dir = mkdtempSync(join(tmpdir(), 's4t-close-ka-'));
    const entered = deferred();
    const release = deferred<number>();
    const app = await createGatewayServer({
      env: { EPAY_KEY: 'synthetic', DATA_DIR: dir, FIAT: 'eur', BTC_PRICE: '100000' },
      gateway: stubGateway(),
      shop: stubShop(),
      btcPrice: async () => { entered.resolve(); return release.promise; },
      intervals: DISABLED_INTERVALS,
    });
    const { url } = await app.listen(0, '127.0.0.1');
    const agent = new http.Agent({ keepAlive: true, keepAliveMsecs: 30_000 });
    try {
      const hit = await httpRequest(agent, url + '/api/hit', {
        method: 'POST',
        headers: { 'content-type': 'application/json', connection: 'keep-alive' },
        body: JSON.stringify({ ref: 'ka', first: true }),
      });
      assert.equal(hit.status, 204);

      const req1P = httpRequest(agent, url + '/api/buy', {
        method: 'POST',
        headers: { 'content-type': 'application/json', connection: 'keep-alive' },
        body: JSON.stringify({ money: 10 }),
      });
      await entered.promise;

      const closeP = closeWithin(app, 800);
      setTimeout(() => release.resolve(100_000), 20);
      const r1 = await req1P;
      assert.equal(r1.status, 200);
      assert.equal(r1.headers.connection, 'close');

      await closeP;
      assert.equal(existsSync(join(dir, 'funnel.json')), true);
      assert.equal(app.ledger.data.orders.length, 1);
    } finally {
      release.resolve(100_000);
      agent.destroy();
      await app.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  }

  {
    const dir = mkdtempSync(join(tmpdir(), 's4t-close-slow-'));
    const app = await createGatewayServer({
      env: { EPAY_KEY: 'synthetic', DATA_DIR: dir, FIAT: 'eur', BTC_PRICE: '100000' },
      gateway: stubGateway(),
      shop: stubShop(),
      intervals: DISABLED_INTERVALS,
    });
    const { port, url } = await app.listen(0, '127.0.0.1');
    const errors: unknown[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => { errors.push(args); };
    let sock: net.Socket | undefined;
    try {
      await fetch(url + '/api/hit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ref: 'slow', first: true }),
      });
      sock = net.connect(port, '127.0.0.1');
      await new Promise<void>((r) => sock!.once('connect', r));
      sock.on('error', () => {});
      sock.write('POST /api/buy HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"key":');
      await new Promise((r) => setTimeout(r, 30));

      const elapsed = await closeWithin(app, 800);
      assert.ok(elapsed < 800, `slowloris close took ${elapsed.toFixed(1)}ms`);
      assert.equal(existsSync(join(dir, 'funnel.json')), true);
      assert.deepEqual(errors, []);
    } finally {
      console.error = origError;
      sock?.destroy();
      await app.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  }

  {
    const dir = mkdtempSync(join(tmpdir(), 's4t-close-abort-'));
    const entered = deferred();
    const release = deferred<number>();
    const app = await createGatewayServer({
      env: { EPAY_KEY: 'synthetic', DATA_DIR: dir, FIAT: 'eur', BTC_PRICE: '100000' },
      gateway: stubGateway(),
      shop: stubShop(),
      btcPrice: async () => { entered.resolve(); return release.promise; },
      intervals: DISABLED_INTERVALS,
    });
    const { port } = await app.listen(0, '127.0.0.1');
    const sock = net.connect(port, '127.0.0.1');
    try {
      await new Promise<void>((r) => sock.once('connect', r));
      sock.write('POST /api/buy HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 14\r\n\r\n{"money":"10"}');
      await entered.promise;
      sock.destroy();
      await new Promise((r) => setTimeout(r, 30));
      await closeWithin(app, 800);
      assert.equal(app.ledger.data.orders.length, 0);
      release.resolve(100_000);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(app.ledger.data.orders.length, 0);
    } finally {
      release.resolve(100_000);
      sock.destroy();
      await app.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  }

  {
    const dir = mkdtempSync(join(tmpdir(), 's4t-close-hung-'));
    const app = await createGatewayServer({
      env: { EPAY_KEY: 'synthetic', DATA_DIR: dir, FIAT: 'eur' },
      gateway: stubGateway(),
      shop: stubShop(100),
      btcPrice: async () => 100_000,
      accountRate: () => new Promise(() => {}),
      intervals: DISABLED_INTERVALS,
    });
    const { url } = await app.listen(0, '127.0.0.1');
    try {
      const fp = fetch(url + '/api/shop?currency=usd', { signal: AbortSignal.timeout(2000) }).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 40));
      const elapsed = await closeWithin(app, 800);
      assert.ok(elapsed < 800, `hung /api/shop close took ${elapsed.toFixed(1)}ms`);
      await fp;
    } finally {
      await app.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  }

  {
    const stalled = new Readable({ read() {} });
    stalled.push('{"money":');
    await assert.rejects(() => parseJsonBody(stalled, { timeoutMs: 30 }), /timeout/i);
  }
});

test('large oversized POSTs (512KB-5MB), declared CL>64KB slow body, and pipelined 413 return 413 without EPIPE', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's4t-413-big-'));
  const app = await createGatewayServer({
    env: { EPAY_KEY: 'synthetic', DATA_DIR: dir, FIAT: 'eur', BTC_PRICE: '100000', FREE_MODELS: 'deepseek-chat' },
    gateway: stubGateway(),
    shop: stubShop(),
    intervals: DISABLED_INTERVALS,
  });
  const { port, url } = await app.listen(0, '127.0.0.1');
  const agent = new http.Agent({ keepAlive: true });
  let slowSock: net.Socket | undefined;

  try {
    const payload512k = JSON.stringify({ key: 'x'.repeat(512 * 1024) });
    const agentRes = await httpRequest(agent, url + '/api/buy', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload512k) },
      body: payload512k,
    });
    assert.equal(agentRes.status, 413);
    assert.equal(agentRes.headers.connection, 'close');

    const fetchRes = await fetch(url + '/api/buy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'x'.repeat(2 * 1024 * 1024) }),
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(fetchRes.status, 413);
    assert.equal(fetchRes.headers.get('connection'), 'close');
    await fetchRes.text();

    const big5m = Buffer.alloc(5 * 1024 * 1024, 0x61);
    for (let i = 0; i < 3; i++) {
      const r = await new Promise<{ status?: number; connection?: string }>((resolveReq, rejectReq) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/api/buy',
            method: 'POST',
            agent,
            headers: { 'content-type': 'application/json', 'content-length': String(big5m.length), connection: 'keep-alive' },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolveReq({ status: res.statusCode, connection: res.headers.connection }));
          },
        );
        req.on('error', rejectReq);
        req.end(big5m);
      });
      assert.equal(r.status, 413, `5MB run #${i}`);
      assert.equal(r.connection, 'close', `5MB run #${i}`);
    }

    slowSock = net.connect(port, '127.0.0.1');
    await new Promise<void>((r) => slowSock!.once('connect', r));
    const got413 = new Promise<string>((resolveRaw) => {
      let buf = '';
      slowSock!.on('data', (d) => {
        buf += d.toString('utf8');
        if (buf.includes('body too large')) resolveRaw(buf);
      });
    });
    slowSock.on('error', () => {});
    slowSock.write(`POST /api/buy HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: 300000\r\n\r\n{"money":1`);
    const rawResp = await Promise.race([
      got413,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('declared CL>64KB did not return 413 promptly')), 500)),
    ]);
    assert.match(rawResp, /^HTTP\/1\.1 413 /);
    assert.match(rawResp, /\r\nconnection: close\r\n/i);

    const elapsed = await closeWithin(app, 800);
    assert.ok(elapsed < 800, `close took ${elapsed.toFixed(1)}ms`);
  } finally {
    slowSock?.destroy();
    agent.destroy();
    await app.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /api/free/chat aborted by app.close() before upstream headers returns 503 JSON with connection: close', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's4t-free-close-'));
  const upstreamEntered = deferred();
  const upstream = http.createServer((_req, _res) => {
    upstreamEntered.resolve();
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const upUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  const app = await createGatewayServer({
    env: { EPAY_KEY: 'synthetic', DATA_DIR: dir, FIAT: 'eur', BTC_PRICE: '100000', FREE_MODELS: 'deepseek-chat' },
    gateway: stubGateway(),
    shop: stubShop(10_000, {
      url: upUrl,
      freeToken: async () => ({ id: 1, key: 'sk-synthetic-free' }),
      resetFreeToken: async () => ({ status: 1 }),
    }),
    intervals: DISABLED_INTERVALS,
  });
  const { url } = await app.listen(0, '127.0.0.1');

  try {
    const fetchP = fetch(url + '/api/free/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] }),
    });
    await upstreamEntered.promise;
    const closeP = closeWithin(app, 800);
    const res = await fetchP;
    const body = (await res.json()) as { kind: string; error: string };
    await closeP;

    assert.equal(res.status, 503);
    assert.equal(res.headers.get('connection'), 'close');
    assert.equal(body.kind, 'down');
    assert.match(body.error, /shutting down/i);
  } finally {
    await app.close().catch(() => {});
    upstream.closeAllConnections();
    await new Promise<void>((r) => upstream.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('transient ledger.save() failure rolls back in-memory mutations in /api/buy, /submit.php, /api/order/:id/stable, and /api/autotopup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's4t-save-rollback-'));
  const ledgerFile = join(dir, 'ledger.json');
  const ledger = new Ledger(ledgerFile);
  const parent = makeKeyOrder('10', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 30 * 60_000 });
  parent.state = 'PAID';
  parent.apiKey = { key: 'sk-synthetic-rollback-0001', baseUrl: 'http://local/v1', tokenId: 55 };
  parent.notify.done = true;
  ledger.data.orders.push(parent);
  ledger.save();

  const realSave = ledger.save.bind(ledger);
  let failSaves = 0;
  ledger.save = () => {
    if (failSaves > 0) {
      failSaves--;
      throw new Error('ENOSPC: simulated disk full');
    }
    realSave();
  };

  const app = await createGatewayServer({
    env: {
      EPAY_KEY: 'synthetic',
      EPAY_PID: '1001',
      DATA_DIR: dir,
      FIAT: 'eur',
      BTC_PRICE: '100000',
      USD_PER_EUR: '1.2',
      STABLE_ADDR_EVM: '0x0860755f2ac7ae5dd5330d4aeb6a53ed06effe7c',
    },
    ledger,
    gateway: stubGateway(),
    shop: stubShop(),
    intervals: DISABLED_INTERVALS,
  });
  const { url } = await app.listen(0, '127.0.0.1');

  try {
    failSaves = 1;
    const buy1 = await fetch(url + '/api/buy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ money: 10, currency: 'eur', key: parent.apiKey.key }),
    });
    assert.equal(buy1.status, 500);
    assert.equal(ledger.data.orders.length, 1);

    const buy2 = await fetch(url + '/api/buy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ money: 10, currency: 'eur', key: parent.apiKey.key }),
    });
    assert.equal(buy2.status, 200);
    const buy2Json = (await buy2.json()) as { id: string; reused?: boolean };
    assert.equal(buy2Json.reused, undefined);

    const epayBody = new URLSearchParams(signed({
      pid: '1001',
      type: 'bitcoin',
      out_trade_no: 'ORD-ROLLBACK-1',
      notify_url: 'https://merchant.example/cb',
      name: 'Console topup',
      money: '5.00',
    }, 'synthetic')).toString();

    failSaves = 1;
    const sub1 = await fetch(url + '/submit.php', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: epayBody,
      redirect: 'manual',
    });
    assert.equal(sub1.status, 500);
    assert.equal(ledger.data.orders.length, 2);

    const sub2 = await fetch(url + '/submit.php', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: epayBody,
      redirect: 'manual',
    });
    assert.equal(sub2.status, 302);
    const sub2Id = (sub2.headers.get('location') ?? '').replace('/pay/', '');

    failSaves = 1;
    const st1 = await fetch(url + `/api/order/${buy2Json.id}/stable`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rail: 'base-usdc' }),
    });
    assert.equal(st1.status, 500);
    assert.equal(ledger.order(buy2Json.id)?.stable, undefined);

    const st2 = await fetch(url + `/api/order/${buy2Json.id}/stable`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rail: 'base-usdc' }),
    });
    assert.equal(st2.status, 200);
    assert.equal(ledger.order(buy2Json.id)?.stable?.quotes.length, 1);

    parent.auto = { nwc: TEST_NWC, wallet: 'a'.repeat(64), relay: 'relay.example.com', money: '10', below: 5, perDay: 20, since: Date.now(), failures: 0 };
    realSave();
    failSaves = 1;
    const off1 = await fetch(url + '/api/autotopup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: parent.apiKey.key, off: true }),
    });
    assert.equal(off1.status, 500);
    assert.ok(parent.auto, 'k.auto must be restored when save() throws');

    const disk = JSON.parse(readFileSync(ledgerFile, 'utf8')) as { orders: Array<{ id: string }> };
    const diskIds = new Set(disk.orders.map((o) => o.id));
    assert.equal(ledger.data.orders.length, disk.orders.length);
    assert.equal(diskIds.has(buy2Json.id), true);
    assert.equal(diskIds.has(sub2Id), true);
  } finally {
    await closeWithin(app);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pool() >=5 mid-scan deliveries never oversell and PoolContendedError fails closed (503)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's4t-pool-5x-'));
  const ledger = new Ledger(join(dir, 'ledger.json'));
  const now = Date.now();
  const paid: ReturnType<typeof makeKeyOrder>[] = [];
  for (let i = 0; i < 5; i++) {
    const o = makeKeyOrder('5', { fiat: 'eur', btcPrice: 100_000, now, ttlMs: 30 * 60_000 });
    o.state = 'PAID';
    o.notify.nextAt = 0;
    ledger.data.orders.push(o);
    paid.push(o);
  }
  ledger.save();

  const tokens: Array<Record<string, any>> = [];
  let onScan: (() => void) | undefined;
  const mockApi = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const b = body ? JSON.parse(body) : {};
    const u = new URL(req.url ?? '/', 'http://local');
    res.setHeader('content-type', 'application/json');
    let data: unknown = null;
    if (u.pathname === '/api/status') data = { quota_per_unit: 500_000, price: 1, server_address: 'http://local' };
    else if (u.pathname === '/api/user/self') data = { quota: 31 * 500_000 };
    else if (u.pathname === '/api/token/search') data = tokens.filter((t) => t.name === u.searchParams.get('keyword'));
    else if (u.pathname === '/api/token/' && req.method === 'POST') {
      tokens.push({ ...b, id: tokens.length + 1, used_quota: 0, status: 1 });
      data = { id: tokens.length };
    } else if (u.pathname === '/api/token/' && req.method === 'GET') {
      const snap = { items: tokens.map((t) => ({ ...t })), total: tokens.length };
      if (onScan) {
        const fn = onScan;
        onScan = undefined;
        await fn();
      }
      data = snap;
    } else {
      const m = u.pathname.match(/^\/api\/token\/(\d+)\/key$/);
      if (m) data = { key: 'sk-synthetic-' + m[1] };
    }
    res.end(JSON.stringify({ success: true, data }));
  });
  await new Promise<void>((r) => mockApi.listen(0, '127.0.0.1', r));
  const apiUrl = `http://127.0.0.1:${(mockApi.address() as AddressInfo).port}`;
  const shop = new KeyShop(apiUrl, '1', 'synthetic');

  const app = await createGatewayServer({
    env: { EPAY_KEY: 'synthetic', DATA_DIR: dir, FIAT: 'eur', BTC_PRICE: '100000', POOL_RESERVE: '0', POOL_ALERT: '0' },
    ledger,
    gateway: stubGateway(),
    shop,
    intervals: DISABLED_INTERVALS,
  });
  const { url } = await app.listen(0, '127.0.0.1');

  try {
    let completed = 0;
    const arm = () => {
      if (completed >= paid.length) return;
      onScan = async () => {
        const o = paid[completed++];
        o.apiKey = await shop.createKey(o);
        o.notify = { ...o.notify, done: true, doneAt: Date.now(), lastError: undefined };
        ledger.save();
        arm();
      };
    };
    arm();

    const buyRes = await fetch(url + '/api/buy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ money: 10 }),
    });
    assert.equal(buyRes.status, 503);
    assert.equal(completed, 5);
  } finally {
    await closeWithin(app);
    mockApi.closeAllConnections();
    await new Promise<void>((r) => mockApi.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }

  const dir2 = mkdtempSync(join(tmpdir(), 's4t-pool-contend-'));
  const app2 = await createGatewayServer({
    env: { EPAY_KEY: 'synthetic', DATA_DIR: dir2, FIAT: 'eur', BTC_PRICE: '100000' },
    gateway: stubGateway(),
    shop: stubShop(10_000, { pool: async () => { throw new PoolContendedError(); } }),
    intervals: DISABLED_INTERVALS,
  });
  const { url: url2 } = await app2.listen(0, '127.0.0.1');
  try {
    const res = await fetch(url2 + '/api/buy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ money: 10 }),
    });
    assert.equal(res.status, 503);
  } finally {
    await closeWithin(app2);
    rmSync(dir2, { recursive: true, force: true });
  }
});

test('slow poolLeft() on manual /api/buy and auto.tick() does not head-of-line block POST /submit.php', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's4t-pool-hol-'));
  const ledger = new Ledger(join(dir, 'ledger.json'));
  const now = Date.now();
  const key = makeKeyOrder('10', { fiat: 'eur', btcPrice: 100_000, now, ttlMs: 30 * 60_000 });
  key.state = 'PAID';
  key.notify.done = true;
  key.apiKey = { key: 'sk-synthetic-hol-pool-0001', baseUrl: 'http://local/v1', tokenId: 61 };
  key.auto = { nwc: TEST_NWC, wallet: 'a'.repeat(64), relay: 'relay.example.com', money: '10', below: 50, perDay: 100, since: now - 1000, failures: 0 };
  ledger.data.orders.push(key);
  ledger.save();

  let poolGate: { entered: ReturnType<typeof deferred<void>>; release: ReturnType<typeof deferred<void>> } | undefined;
  const app = await createGatewayServer({
    env: { EPAY_KEY: 'synthetic', EPAY_PID: '1001', DATA_DIR: dir, FIAT: 'eur', BTC_PRICE: '100000' },
    ledger,
    gateway: stubGateway(),
    shop: stubShop(10_000, {
      remaining: async () => 1,
      pool: async () => {
        if (poolGate) {
          const g = poolGate;
          poolGate = undefined;
          g.entered.resolve();
          await g.release.promise;
        }
        return { quota: 10_000, owed: 0, available: 10_000 };
      },
    }),
    accountRate: async () => 1,
    intervals: DISABLED_INTERVALS,
  });
  const { url: base } = await app.listen(0, '127.0.0.1');
  const submit = async (n: string) => {
    const params = signed({ pid: '1001', type: 'bitcoin', out_trade_no: 'POOL-HOL-' + n, notify_url: 'https://merchant.example/cb', name: 'x', money: '5.00' }, 'synthetic');
    const t0 = performance.now();
    const r = await fetch(base + '/submit.php', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
      redirect: 'manual',
    });
    return { status: r.status, ms: performance.now() - t0 };
  };

  try {
    const gate1 = { entered: deferred(), release: deferred() };
    poolGate = gate1;
    const buyP = fetch(base + '/api/buy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ money: 10 }),
    });
    await gate1.entered.promise;
    const a = await submit('A');
    assert.equal(a.status, 302);
    assert.ok(a.ms < 100, `/submit.php behind manual poolLeft took ${a.ms.toFixed(1)}ms`);
    gate1.release.resolve();
    assert.equal((await buyP).status, 200);

    const gate2 = { entered: deferred(), release: deferred() };
    poolGate = gate2;
    const autoRes = await fetch(base + '/api/autotopup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: key.apiKey.key, money: '10', below: 50, perDay: 100 }),
    });
    assert.equal(autoRes.status, 200);
    await gate2.entered.promise;
    const b = await submit('B');
    assert.equal(b.status, 302);
    assert.ok(b.ms < 100, `/submit.php behind auto poolLeft took ${b.ms.toFixed(1)}ms`);
    gate2.release.resolve();
  } finally {
    poolGate?.release.resolve();
    await closeWithin(app);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('freeChat disconnect during freeDesk.ready() refunds quota and skips upstream; blocked ready()/bitcoin.address() respect closeGraceMs', async () => {
  {
    const dir = mkdtempSync(join(tmpdir(), 's4t-free-disc-'));
    const tokenEntered = deferred();
    const tokenRelease = deferred();
    let upstreamHits = 0;
    const upstream = http.createServer((_req, res) => {
      upstreamHits++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: [DONE]\n\n');
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const upPort = (upstream.address() as AddressInfo).port;

    const app = await createGatewayServer({
      env: { EPAY_KEY: 'synthetic', DATA_DIR: dir, FIAT: 'eur', FREE_MODELS: 'gpt-test', FREE_PER_DAY: '1', FREE_BUDGET: '1' },
      gateway: stubGateway(),
      shop: stubShop(10_000, {
        url: `http://127.0.0.1:${upPort}`,
        freeToken: async () => { tokenEntered.resolve(); await tokenRelease.promise; return { id: 1, key: 'sk-free' }; },
        resetFreeToken: async () => ({ status: 1 }),
      }),
      intervals: DISABLED_INTERVALS,
    });
    const { port, url } = await app.listen(0, '127.0.0.1');
    try {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/free/chat', headers: { 'content-type': 'application/json' } });
      req.on('error', () => {});
      req.end(JSON.stringify({ model: 'gpt-test', messages: [{ role: 'user', content: 'hi' }] }));
      await tokenEntered.promise;
      req.destroy();
      await new Promise((r) => setTimeout(r, 40));
      tokenRelease.resolve();
      await new Promise((r) => setTimeout(r, 40));

      const info = (await (await fetch(url + '/api/free')).json()) as { left: number };
      assert.equal(upstreamHits, 0);
      assert.equal(info.left, 1);
    } finally {
      tokenRelease.resolve();
      await closeWithin(app);
      await new Promise<void>((r) => upstream.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  }

  {
    const dir = mkdtempSync(join(tmpdir(), 's4t-close-hang-'));
    const ledger = new Ledger(join(dir, 'ledger.json'));
    const order = makeKeyOrder('10', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 30 * 60_000 });
    ledger.data.orders.push(order);
    ledger.save();

    const freeEntered = deferred();
    const freeRelease = deferred();
    const btcEntered = deferred();
    const btcRelease = deferred();
    const bitcoin = new BitcoinWallet(async (method) => {
      if (method === 'getblockchaininfo') {
        btcEntered.resolve();
        await btcRelease.promise;
        return { chain: 'main', initialblockdownload: false, blocks: 900000, headers: 900000, time: Math.floor(Date.now() / 1000) } as any;
      }
      if (method === 'getwalletinfo') return { scanning: false, private_keys_enabled: false, blank: false } as any;
      if (method === 'getnewaddress') return ('bc1q' + 'a'.repeat(38)) as any;
      throw new Error('unexpected ' + method);
    }, 3);

    const app = await createGatewayServer({
      env: { EPAY_KEY: 'synthetic', DATA_DIR: dir, FIAT: 'eur', FREE_MODELS: 'gpt-test', FREE_PER_DAY: '5', FREE_BUDGET: '1' },
      ledger,
      gateway: stubGateway(),
      shop: stubShop(10_000, {
        freeToken: async () => { freeEntered.resolve(); await freeRelease.promise; return { id: 1, key: 'sk-free' }; },
        resetFreeToken: async () => ({ status: 1 }),
      }),
      bitcoin,
      intervals: DISABLED_INTERVALS,
    });
    const { url } = await app.listen(0, '127.0.0.1');
    try {
      const freeP = fetch(url + '/api/free/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-test', messages: [{ role: 'user', content: 'hi' }] }),
      }).catch(() => undefined);
      const btcP = fetch(url + `/api/order/${order.id}/bitcoin`, { method: 'POST' }).catch(() => undefined);
      await Promise.all([freeEntered.promise, btcEntered.promise]);

      const elapsed = await closeWithin(app, 800);
      assert.ok(elapsed < 800, `app.close() took ${elapsed.toFixed(1)}ms`);
      assert.equal(order.bitcoin, undefined);

      freeRelease.resolve();
      btcRelease.resolve();
      await Promise.allSettled([freeP, btcP]);
      assert.equal(order.bitcoin, undefined);
    } finally {
      freeRelease.resolve();
      btcRelease.resolve();
      await app.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('src/server.ts SIGTERM drains in-flight POST /api/buy to 200 with connection: close before exiting', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's4t-sigterm-drain-'));
  let tokenHits = 0;
  const warmupDone = deferred();
  const buyEntered = deferred();
  const stubApi = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const json = (d: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, data: d }));
    };
    if (u.pathname === '/api/status') return json({ quota_per_unit: 500_000, price: 1, server_address: 'http://127.0.0.1:9999' });
    if (u.pathname === '/api/user/self') return json({ quota: 100 * 500_000, group: 'default' });
    if (u.pathname === '/api/token/') {
      tokenHits++;
      // Hit 1 is startup poolLeft() warming; return 500 so /api/buy always enters hit 2 deterministically.
      if (tokenHits === 1) {
        res.writeHead(500);
        res.end('{}');
        warmupDone.resolve();
        return;
      }
      buyEntered.resolve();
      await new Promise((r) => setTimeout(r, 350));
      return json({ items: [], total: 0 });
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => stubApi.listen(0, '127.0.0.1', r));
  const apiPort = (stubApi.address() as AddressInfo).port;
  const probe = net.createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));

  const repoRoot = resolve(import.meta.dirname, '..');
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.ts'], {
    cwd: repoRoot,
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      EPAY_KEY: 'synthetic',
      FIAT: 'eur',
      BTC_PRICE: '100000',
      DATA_DIR: dir,
      MINT_URL: 'http://127.0.0.1:1',
      MINT_ALLOW_DEGRADED: '1',
      NEWAPI_URL: `http://127.0.0.1:${apiPort}`,
      NEWAPI_USER_ID: '1',
      NEWAPI_TOKEN: 'synthetic',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exitP = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
  try {
    await new Promise<void>((resolveReady, rejectReady) => {
      let out = '';
      const t = setTimeout(() => rejectReady(new Error('server.ts start timeout')), 4000);
      child.stdout.on('data', (c: Buffer) => {
        out += c.toString('utf8');
        if (out.includes('gateway on')) {
          clearTimeout(t);
          resolveReady();
        }
      });
    });

    await warmupDone.promise;
    const buyP = fetch(`http://127.0.0.1:${port}/api/buy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ money: '10' }),
    });
    await buyEntered.promise;
    child.kill('SIGTERM');

    const res = await buyP;
    const exitCode = await exitP;
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('connection'), 'close');
    const body = (await res.json()) as { id: string };
    assert.equal(exitCode, 0);
    const disk = JSON.parse(readFileSync(join(dir, 'ledger.json'), 'utf8')) as { orders: Array<{ id: string }> };
    assert.equal(disk.orders.some((o) => o.id === body.id), true);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    stubApi.closeAllConnections();
    await new Promise<void>((r) => stubApi.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bitcoin.scan and makeKeyOnce/makeTopupOnce roll back in-memory mutations when ledger.save() throws transiently', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's4t-scan-notify-rb-'));
  const file = join(dir, 'ledger.json');
  const ledger = new Ledger(file);
  const now = Date.now();

  const btcOrder = makeKeyOrder('10', { fiat: 'eur', btcPrice: 100_000, now, ttlMs: 30 * 60_000 });
  btcOrder.bitcoin = { address: 'bc1q' + 'a'.repeat(38), need: 3, received: 0, confirmations: 0 };

  const keyOrder = makeKeyOrder('5', { fiat: 'eur', btcPrice: 100_000, now, ttlMs: 30 * 60_000 });
  keyOrder.state = 'PAID';
  keyOrder.paid = { at: now, via: 'lightning', sats: 5000, fee: 0 };
  keyOrder.notify.nextAt = 0;

  const parentKey = makeKeyOrder('10', { fiat: 'eur', btcPrice: 100_000, now, ttlMs: 30 * 60_000 });
  parentKey.state = 'PAID';
  parentKey.notify.done = true;
  parentKey.apiKey = { key: 'sk-synthetic-parent-0001', baseUrl: 'http://local/v1', tokenId: 7 };

  const topupOrder = makeTopupOrder(parentKey, '5', { fiat: 'eur', btcPrice: 100_000, now, ttlMs: 30 * 60_000 });
  topupOrder.state = 'PAID';
  topupOrder.paid = { at: now, via: 'lightning', sats: 5000, fee: 0 };
  topupOrder.notify.nextAt = 0;

  ledger.data.orders.push(btcOrder, keyOrder, parentKey, topupOrder);
  ledger.save();

  const origSave = ledger.save.bind(ledger);
  let failSaves = 0;
  ledger.save = () => {
    if (failSaves > 0) {
      failSaves--;
      throw new Error('ENOSPC transient');
    }
    origSave();
  };

  let scanCalls = 0;
  const bitcoin = new BitcoinWallet(async (method) => {
    if (method === 'getblockchaininfo') return { chain: 'main', initialblockdownload: false, blocks: 900000, headers: 900000, time: Math.floor(Date.now() / 1000) } as any;
    if (method === 'getwalletinfo') return { scanning: false, private_keys_enabled: false, blank: false } as any;
    if (method === 'listreceivedbyaddress') {
      scanCalls++;
      return [{ address: btcOrder.bitcoin!.address, amount: btcOrder.sats / 1e8, confirmations: 3, txids: ['tx1'] }] as any;
    }
    if (method === 'gettransaction') return { timereceived: Math.floor(now / 1000) + 1 } as any;
    throw new Error('unexpected ' + method);
  }, 3);

  failSaves = 3;
  let createCalls = 0;
  const app = await createGatewayServer({
    env: { EPAY_KEY: 'synthetic', DATA_DIR: dir, FIAT: 'eur' },
    ledger,
    gateway: stubGateway(),
    shop: stubShop(10_000, {
      createKey: async (o) => {
        createCalls++;
        if (o.id === btcOrder.id) return { key: 'sk-btc-1', baseUrl: 'http://local/v1', tokenId: 8 };
        return { key: 'sk-key-1', baseUrl: 'http://local/v1', tokenId: 9 };
      },
      topUp: async () => ({ remaining: 15 }),
    }),
    bitcoin,
    intervals: { ...DISABLED_INTERVALS, bitcoinScanMs: 20, notifyMs: 20 },
  });

  try {
    await app.listen(0, '127.0.0.1');
    for (let i = 0; i < 60 && !(keyOrder.notify.done && topupOrder.notify.done && btcOrder.state === 'PAID' && btcOrder.notify.done); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(scanCalls >= 1);
    assert.ok(createCalls >= 2);
    assert.equal(btcOrder.state, 'PAID');
    assert.equal(keyOrder.notify.done, true);
    assert.equal(keyOrder.notify.lastError, undefined);
    assert.equal(keyOrder.notify.attempts, 0);
    assert.equal(topupOrder.notify.done, true);
    assert.equal(topupOrder.notify.lastError, undefined);
    assert.equal(topupOrder.notify.attempts, 0);

    const disk = JSON.parse(readFileSync(file, 'utf8')) as typeof ledger.data;
    assert.equal(disk.orders.find((o) => o.id === keyOrder.id)?.notify.lastError, undefined);
    assert.equal(disk.orders.find((o) => o.id === topupOrder.id)?.notify.done, true);
    assert.equal(disk.orders.find((o) => o.id === btcOrder.id)?.state, 'PAID');
  } finally {
    await closeWithin(app);
    rmSync(dir, { recursive: true, force: true });
  }
});
