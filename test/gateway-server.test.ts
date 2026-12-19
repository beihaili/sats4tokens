import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createGatewayServer, parseJsonBody } from '../src/gateway-server.ts';
import { Ledger, makeKeyOrder, makeOrder, openTopups } from '../src/ledger.ts';
import { signed } from '../src/epay.ts';
import { accountRate } from '../src/price.ts';
import { KeyShop } from '../src/keyshop.ts';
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
      buy({ money: 100, currency: 'cny', key }),
      buy({ money: 500, currency: 'cny', key }),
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
          notify_url: 'http://127.0.0.1:1/cb',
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
