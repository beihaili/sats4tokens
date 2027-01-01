// Permanent regression suite for Neon XHigh third-model pre-launch red-team audit.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Amount, getEncodedToken, type Wallet } from '@cashu/cashu-ts';
import { publicRelay } from '../src/autotopup.ts';
import { checkChallenge } from '../src/btcproof.ts';
import { Scanner, railsFromEnv, type Rail } from '../src/chain.ts';
import { Gateway } from '../src/gateway.ts';
import { createGatewayServer } from '../src/gateway-server.ts';
import { KeyShop } from '../src/keyshop.ts';
import { Ledger, emptyLedger, finishSettle, makeKeyOrder, pendingMoney } from '../src/ledger.ts';
import { assertPublicRelayHost, isPrivateOrReservedIp, payInvoice, publicKeyOf, signEvent, walletInfo, type Connect, type Socket } from '../src/nwc.ts';
import { StableWatcher, applyPayment, matchTransfer, quoteStable } from '../src/stable.ts';

const TRON_RAIL: Rail = {
  id: 'tron-usdt',
  net: 'tron',
  netName: 'Tron (TRC-20)',
  kind: 'tron',
  token: 'USDT',
  contract: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
  decimals: 6,
  address: 'TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL',
  rpc: 'https://api.trongrid.test',
  confirmations: 19,
  blockTimeS: 3,
  maxRange: 0,
  explorer: 'https://tronscan.org/#/transaction/',
};

const BASE_RAIL: Rail = {
  id: 'base-usdc',
  net: 'base',
  netName: 'Base',
  kind: 'evm',
  token: 'USDC',
  contract: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  decimals: 6,
  address: '0x0860755f2ac7ae5dd5330d4aeb6a53ed06effe7c',
  rpc: 'https://base.rpc.test',
  confirmations: 30,
  blockTimeS: 2,
  maxRange: 2000,
  explorer: 'https://basescan.org/tx/',
};

test('Cashu deterministic mint rejection aborts SETTLING after 0-proof restore, preventing pool lockout and mint spam', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-neon-cashu-'));
  try {
    const ledger = new Ledger(path.join(dir, 'ledger.json'));
    const now = Date.now();
    const order = makeKeyOrder('500', { fiat: 'eur', btcPrice: 100_000, now, ttlMs: 30 * 60_000, bonus: 10 });
    ledger.data.orders.push(order);
    ledger.save();

    const fakeMint = 'https://mint.neon.test';
    let mode: 'reject' | 'transient' | 'restored' | 'short-states' = 'reject';
    let restoreCalls = 0;
    const proof = { id: '009a1f293253e41e', amount: Amount.from(order.sats), secret: 'forged-secret-1', C: '02' + 'ab'.repeat(32) };

    const fakeWallet = {
      loadMint: async () => {},
      getMintInfo: () => ({
        isSupported: (n: number) =>
          n === 4 ? { disabled: false, params: [{ method: 'bolt11', unit: 'sat' }] } : { supported: true },
      }),
      decodeToken: () => ({ mint: fakeMint, unit: 'sat', proofs: [proof] }),
      checkProofsStates: async () => (mode === 'short-states' ? [] : [{ state: 'UNSPENT' }]),
      ops: {
        receive: () => ({
          asDeterministic: () => ({
            prepare: async () => ({
              keepOutputs: [{ blindedMessage: { id: '009a1f293253e41e' } }],
              fees: { toNumber: () => 0 },
            }),
          }),
        }),
      },
      completeSwap: async () => {
        if (mode === 'transient') throw new Error('fetch failed: ECONNRESET');
        throw new Error('Token could not be verified');
      },
      restore: async () => {
        restoreCalls++;
        if (mode === 'restored') {
          return { proofs: [{ id: '009a1f293253e41e', amount: order.sats, secret: 'minted-1', C: '02' + 'cd'.repeat(32) }] };
        }
        return { proofs: [] };
      },
      on: { mintQuoteUpdates: async () => () => {} },
    } as unknown as Wallet;

    const gw = await Gateway.open(ledger, fakeMint, new Uint8Array(32), { createWallet: () => fakeWallet });
    const tok = getEncodedToken({ mint: fakeMint, unit: 'sat', proofs: [proof] });

    // Short NUT-07 response must fail closed before write-ahead.
    mode = 'short-states';
    await assert.rejects(() => gw.payWithToken(order.id, tok), /already spent/);
    assert.equal(order.state, 'PENDING');
    assert.equal(ledger.data.nextCounter, 1);

    // Deterministic mint rejection with 0 restored proofs must roll back SETTLING -> PENDING.
    mode = 'reject';
    await assert.rejects(() => gw.payWithToken(order.id, tok), /could not be verified/);
    assert.equal(order.state, 'PENDING');
    assert.equal(order.settle, undefined);
    assert.equal(order.tokenHash, undefined);
    assert.equal(ledger.data.nextCounter, 2, 'counter range must not be reused');
    assert.equal(restoreCalls, 1);

    // Once expired, order does not remain trapped in SETTLING or hold pendingMoney forever.
    order.expiresAt = now - 1000;
    assert.equal(pendingMoney(ledger.data, now), 0);

    // Transient network errors must preserve SETTLING for crash recovery.
    const order2 = makeKeyOrder('10', { fiat: 'eur', btcPrice: 100_000, now, ttlMs: 30 * 60_000 });
    ledger.data.orders.push(order2);
    mode = 'transient';
    const tok2 = getEncodedToken({
      mint: fakeMint,
      unit: 'sat',
      proofs: [{ id: '009a1f293253e41e', amount: Amount.from(order2.sats), secret: 'net-drop-2', C: '02' + 'ab'.repeat(32) }],
    });
    (fakeWallet as any).decodeToken = () => ({
      mint: fakeMint,
      unit: 'sat',
      proofs: [{ id: '009a1f293253e41e', amount: Amount.from(order2.sats), secret: 'net-drop-2', C: '02' + 'ab'.repeat(32) }],
    });
    await assert.rejects(() => gw.payWithToken(order2.id, tok2), /fetch failed/);
    assert.equal(order2.state, 'SETTLING');

    // If restore proves the mint actually signed despite an error, finishSettle credits PAID.
    const order3 = makeKeyOrder('10', { fiat: 'eur', btcPrice: 100_000, now, ttlMs: 30 * 60_000 });
    ledger.data.orders.push(order3);
    mode = 'restored';
    (fakeWallet as any).restore = async () => ({
      proofs: [{ id: '009a1f293253e41e', amount: order3.sats, secret: 'minted-3', C: '02' + 'ef'.repeat(32) }],
    });
    await gw.payWithToken(order3.id, tok2);
    assert.equal(order3.state, 'PAID');
    assert.equal(gw.balance(), order3.sats);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gateway.tick backs off per-order recovery on non-transient CONFLICT instead of hammering mint every tick', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-neon-backoff-'));
  try {
    const ledger = new Ledger(path.join(dir, 'ledger.json'));
    const order = makeKeyOrder('10', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 30 * 60_000 });
    order.state = 'SETTLING';
    order.quote = { id: 'q_conflict', request: 'lnbcrt1qconflict' };
    order.settle = { via: 'lightning', keysetId: '00aa', counter: 1, count: 1, startedAt: Date.now() };
    ledger.data.nextCounter = 2;
    ledger.data.orders.push(order);
    ledger.save();

    let restoreCalls = 0;
    const fakeWallet = {
      loadMint: async () => {},
      getMintInfo: () => ({
        isSupported: (n: number) =>
          n === 4 ? { disabled: false, params: [{ method: 'bolt11', unit: 'sat' }] } : { supported: true },
      }),
      restore: async () => {
        restoreCalls++;
        return { proofs: [] };
      },
      checkMintQuoteBolt11: async () => ({ quote: 'q_conflict', state: 'ISSUED' }),
      on: { mintQuoteUpdates: async () => () => {} },
    } as unknown as Wallet;

    const gw = await Gateway.open(ledger, 'https://mint.neon.test', new Uint8Array(32), { createWallet: () => fakeWallet });
    await gw.tick();
    await gw.tick();
    await gw.tick();
    assert.equal(restoreCalls, 1, 'CONFLICT recovery must back off instead of polling mint on every tick');
    assert.match(order.lastError ?? '', /CONFLICT/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /api/buy enforces per-IP open unpaid new-key cap under concurrency and /admin accepts x-admin-key header', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-neon-buycap-'));
  try {
    const ledger = new Ledger(path.join(dir, 'ledger.json'));
    const adminKey = 'neon-admin-secret-0123456789abcdef';
    const app = await createGatewayServer({
      env: {
        EPAY_KEY: 'epay-secret-0123456789abcdef012345',
        ADMIN_KEY: adminKey,
        FIAT: 'eur',
        DATA_DIR: dir,
        TRUST_PROXY: '1',
        MAX_OPEN_NEW_KEYS: '2',
      },
      ledger,
      gateway: {
        mintUrl: 'https://m.test',
        mintReady: true,
        balance: () => 0,
        watch: () => {},
        serial: (f) => f(),
        ensureQuote: async () => { throw new Error('unused'); },
        payWithToken: async () => { throw new Error('unused'); },
        withdrawAsToken: async () => { throw new Error('balance is 0'); },
        checkSoon: () => {},
        tick: async () => {},
      },
      shop: {
        url: 'http://127.0.0.1:9',
        pool: async () => ({ quota: 10_000, owed: 0, available: 10_000 }),
        balance: async () => undefined,
        models: async () => [],
        usage: async () => ({ used: 0, remaining: 0, calls: [], totalCalls: 0 }),
        createKey: async () => { throw new Error('unused'); },
        topUp: async () => undefined,
        remaining: async () => 1,
        freeToken: async () => ({ id: 1, key: 'sk-f' }),
        resetFreeToken: async () => ({ status: 1 }),
        recentCalls: async () => [],
      },
      btcPrice: async () => 100_000,
      usdPerFiat: async () => 1.1,
      accountRate: async () => 1,
      intervals: { gwTickMs: 0, notifyMs: 0, bitcoinScanMs: 0, stableTickMs: 0, autoTopupMs: 0, funnelFlushMs: 0, poolCheckMs: 0 },
    });
    const { url } = await app.listen(0, '127.0.0.1');
    try {
      // Concurrent burst of 5 anonymous buy requests from the same IP must admit at most 2.
      const burst = await Promise.all(
        Array.from({ length: 5 }, () =>
          fetch(`${url}/api/buy`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.42' },
            body: JSON.stringify({ money: '500', currency: 'eur' }),
          }),
        ),
      );
      const statuses = burst.map((r) => r.status).sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 200, 429, 429, 429]);
      const createdIds = new Set<string>();
      for (const r of burst) {
        const j = (await r.json()) as { id?: string };
        if (r.status === 200) createdIds.add(j.id!);
      }
      assert.equal(createdIds.size, 2, 'anonymous orders must never be reused/shared across requests');

      // Different IP is unaffected.
      const otherIp = await fetch(`${url}/api/buy`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.99' },
        body: JSON.stringify({ money: '10', currency: 'eur' }),
      });
      assert.equal(otherIp.status, 200);

      // Once one order is PAID, the original IP gets a slot back.
      const firstId = [...createdIds][0];
      ledger.order(firstId)!.state = 'PAID';
      const afterPaid = await fetch(`${url}/api/buy`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.42' },
        body: JSON.stringify({ money: '10', currency: 'eur' }),
      });
      assert.equal(afterPaid.status, 200);

      // /admin and /admin/withdraw strictly require x-admin-key header and reject ?key= query-param auth.
      const adminDenied = await fetch(`${url}/admin`, { headers: { 'x-admin-key': 'wrong' } });
      assert.equal(adminDenied.status, 403);
      const adminQueryRejected = await fetch(`${url}/admin?key=${encodeURIComponent(adminKey)}`);
      assert.equal(adminQueryRejected.status, 403);
      const adminQueryPlusHeaderRejected = await fetch(`${url}/admin?key=${encodeURIComponent(adminKey)}`, {
        headers: { 'x-admin-key': adminKey },
      });
      assert.equal(adminQueryPlusHeaderRejected.status, 403);
      const withdrawQueryRejected = await fetch(`${url}/admin/withdraw?key=${encodeURIComponent(adminKey)}`, { method: 'POST' });
      assert.equal(withdrawQueryRejected.status, 403);
      const adminOk = await fetch(`${url}/admin`, { headers: { 'x-admin-key': adminKey } });
      assert.equal(adminOk.status, 200);
      const withdrawOk = await fetch(`${url}/admin/withdraw`, { method: 'POST', headers: { 'x-admin-key': adminKey } });
      assert.equal(withdrawOk.status, 400); // auth passed, balance is 0
    } finally {
      await app.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('StableWatcher Tron dust filter prevents gettransactioninfobyid RPC exhaustion and rejects NaN timestamps; EVM validates decimals & logs', async () => {
  const now = 1_750_000_000_000;
  const data = emptyLedger();
  const order = makeKeyOrder('10', { fiat: 'usd', btcPrice: 100_000, now, ttlMs: 30 * 60_000 });
  data.orders.push(order);
  quoteStable(data, order, TRON_RAIL, 1, now, 24 * 3600_000);

  let infoCalls = 0;
  const dustAndReal = [
    { transaction_id: 'tx_bad_ts', type: 'Transfer', to: TRON_RAIL.address, token_info: { address: TRON_RAIL.contract }, value: '10000000', block_timestamp: 'not-a-ts' },
    ...Array.from({ length: 500 }, (_, i) => ({
      transaction_id: `tx_dust_${i}`,
      type: 'Transfer',
      to: TRON_RAIL.address,
      token_info: { address: TRON_RAIL.contract },
      value: '1',
      block_timestamp: now + 1000 + i,
    })),
    { transaction_id: 'tx_real_10', type: 'Transfer', to: TRON_RAIL.address, token_info: { address: TRON_RAIL.contract }, value: '10000000', block_timestamp: now + 5000 },
  ];

  const scanner = new Scanner(TRON_RAIL, async (url: string | URL) => {
    const u = String(url);
    if (u.includes('/transactions/trc20')) {
      return Response.json({ success: true, data: dustAndReal, meta: {} });
    }
    if (u.includes('/wallet/getblock')) {
      return Response.json({ block_header: { raw_data: { number: 2000 } } });
    }
    if (u.includes('/wallet/gettransactioninfobyid')) {
      infoCalls++;
      return Response.json({ blockNumber: 1950, receipt: { result: 'SUCCESS' } });
    }
    throw new Error(`unexpected ${u}`);
  });

  const watcher = new StableWatcher({
    data: () => data,
    save: () => {},
    now: () => now + 6000,
    log: () => {},
    rails: [TRON_RAIL],
    scanner: () => scanner,
    lateMs: 24 * 3600_000,
  });
  await watcher.tick();

  assert.equal(infoCalls, 1, '500 dust transfers + 1 NaN-timestamp tx must trigger 0 gettransactioninfobyid calls (only the 1 real tx)');
  assert.equal(order.state, 'PAID');
  assert.equal(data.stable?.unmatched.length, 0);

  // railsFromEnv must reject invalid EVM token decimals.
  for (const badDecimals of [0, 1, -6, 1.5, 31, null]) {
    assert.throws(
      () =>
        railsFromEnv({
          STABLE_ADDR_EVM: '0x0860755f2ac7ae5dd5330d4aeb6a53ed06effe7c',
          STABLE_EVM_CHAINS: JSON.stringify([
            {
              id: 'arb',
              name: 'Arbitrum',
              rpc: 'https://arb.rpc.test',
              confirmations: 20,
              blockTime: 1,
              explorer: 'https://arbiscan.io/tx/',
              tokens: { USDC: { contract: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: badDecimals } },
            },
          ]),
        }),
      /bad USDC decimals/,
    );
  }

  // EVM scanner ignores malformed log payloads without throwing and aborting valid logs.
  const toTopic = '0x' + BASE_RAIL.address.slice(2).padStart(64, '0');
  const fromTopic = '0x' + '11'.repeat(32);
  const evmScanner = new Scanner(BASE_RAIL, async (_url, init) => {
    const { method } = JSON.parse(String(init?.body));
    if (method === 'eth_blockNumber') return Response.json({ result: '0x64' });
    if (method === 'eth_getBlockByNumber') return Response.json({ result: { timestamp: '0x' + Math.floor(now / 1000).toString(16) } });
    if (method === 'eth_getLogs') {
      return Response.json({
        result: [
          { transactionHash: '0xbad1', logIndex: '0x0', blockNumber: '0x50', address: BASE_RAIL.contract, topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', fromTopic, toTopic], data: 'not-hex' },
          { transactionHash: '0xbad2', logIndex: '0x1', blockNumber: '0x50', address: BASE_RAIL.contract, topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'], data: '0x01' },
          { transactionHash: '0xgood', logIndex: '0x2', blockNumber: '0x50', blockTimestamp: '0x' + Math.floor(now / 1000).toString(16), address: BASE_RAIL.contract, topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', fromTopic, toTopic], data: '0x989680' },
        ],
      });
    }
    throw new Error(`unexpected ${method}`);
  });
  const evmGot = await evmScanner.scan(now - 60_000, { cursor: 70 }, new Set(), now + 1000, 10_000n);
  assert.equal(evmGot.length, 1);
  assert.equal(evmGot[0].tx, '0xgood');
  assert.equal(evmGot[0].units, 10_000_000n);
});

test('quoteStable avoids colliding with a part-paid order remaining balance and finishSettle flags partial stablecoin as overpaid', () => {
  const now = 1_750_000_000_000;
  const late = 24 * 3600_000;
  const data = emptyLedger();

  // Order A: $10 quoted, $6 partially paid -> lacks $4.00.
  const orderA = makeKeyOrder('10', { fiat: 'usd', btcPrice: 100_000, now, ttlMs: 30 * 60_000 });
  data.orders.push(orderA);
  quoteStable(data, orderA, TRON_RAIL, 1, now, late);
  applyPayment(orderA, { rail: TRON_RAIL.id, key: 'tx_part', tx: 'tx_part', units: '6000000', decimals: 6, at: now + 1000, countedAt: now + 1000 }, now + 1000);
  assert.equal(orderA.state, 'PENDING');

  // Order B: $4.00 order on the same rail must bump to $4.01 instead of colliding with Order A's lacks ($4.00).
  const orderB = makeKeyOrder('4', { fiat: 'usd', btcPrice: 100_000, now, ttlMs: 30 * 60_000 });
  data.orders.push(orderB);
  const qB = quoteStable(data, orderB, TRON_RAIL, 1, now + 2000, late);
  assert.equal(qB.amount, '4.01');
  assert.equal(matchTransfer(data, { rail: TRON_RAIL.id, units: 4_000_000n, at: now + 3000 }, 6, now + 3000, late)?.order, orderA);
  assert.equal(matchTransfer(data, { rail: TRON_RAIL.id, units: 4_010_000n, at: now + 3000 }, 6, now + 3000, late)?.order, orderB);

  // Invalid usdPerFiat must throw cleanly before BigInt conversion.
  const orderC = makeKeyOrder('5', { fiat: 'usd', btcPrice: 100_000, now, ttlMs: 30 * 60_000 });
  assert.throws(() => quoteStable(data, orderC, TRON_RAIL, Number.NaN, now, late), /invalid exchange rate/);
  assert.throws(() => quoteStable(data, orderC, TRON_RAIL, 0, now, late), /invalid exchange rate/);

  // If Order A is subsequently settled via Lightning/Cashu, its prior $6 stablecoin payment must be flagged overpaid.
  orderA.settle = { via: 'lightning', keysetId: '00aa', counter: 1, count: 1, startedAt: now + 4000 };
  finishSettle(data, orderA, [], orderA.sats, now + 4000);
  assert.equal(orderA.state, 'PAID');
  assert.equal(orderA.stable?.overpaid, '6.00');
});

test('NWC blocks 192.88.99.0/24 and URL credentials, tolerates malformed/flooding relay frames, and honors AbortSignal', async () => {
  assert.equal(isPrivateOrReservedIp('192.88.99.1'), true);
  assert.equal(publicRelay('wss://user:pass@relay.example.com/ws'), false);
  await assert.rejects(() => assertPublicRelayHost('wss://user:pass@relay.example.com/ws', async () => [{ address: '1.1.1.1' }]), /credentials/);

  const walletSecret = '11'.repeat(32);
  const clientSecret = '22'.repeat(32);
  const walletPub = publicKeyOf(walletSecret);
  const conn = { wallet: walletPub, relays: ['wss://relay.example.com/ws'], secret: clientSecret };

  // Relay sends oversized garbage frames, flood of 500 unmatched frames, and malformed null/non-array EVENTs before valid info.
  let closedCount = 0;
  const floodingConnect: Connect = async () => {
    const sock: Socket = {
      send(text) {
        const msg = JSON.parse(text);
        if (msg[0] === 'REQ') {
          const sub = msg[1];
          queueMicrotask(() => {
            sock.onmessage?.('x'.repeat(200 * 1024));
            for (let i = 0; i < 500; i++) sock.onmessage?.(JSON.stringify(['NOTICE', `spam-${i}`]));
            sock.onmessage?.(JSON.stringify(['EVENT', sub, null]));
            sock.onmessage?.(JSON.stringify(['EVENT', sub, { pubkey: walletPub, kind: 13194, tags: 'bad', content: 'pay_invoice' }]));
            const validInfo = signEvent(walletSecret, { created_at: 1_700_000_000, kind: 13194, tags: [['encryption', 'nip44_v2']], content: 'pay_invoice' });
            sock.onmessage?.(JSON.stringify(['EVENT', sub, validInfo]));
          });
        }
      },
      close() {
        closedCount++;
        sock.onclose?.();
      },
    };
    return sock;
  };
  const info = await walletInfo(conn, floodingConnect);
  // First EVENT matching sub was null (rejected safely by readInfo -> undefined), without throwing TypeError!
  assert.equal(info, undefined);
  assert.equal(closedCount, 1);

  // payInvoice ignores malformed null/non-array EVENTs and keeps waiting for a valid reply.
  const payConnect: Connect = async () => {
    const sock: Socket = {
      send(text) {
        const msg = JSON.parse(text);
        if (msg[0] === 'REQ' && msg[2]?.kinds?.[0] === 13194) {
          queueMicrotask(() => sock.onmessage?.(JSON.stringify(['EOSE', msg[1]])));
        } else if (msg[0] === 'REQ' && msg[2]?.kinds?.[0] === 23195) {
          const sub = msg[1];
          queueMicrotask(() => {
            sock.onmessage?.(JSON.stringify(['EOSE', sub]));
            sock.onmessage?.(JSON.stringify(['EVENT', sub, null]));
            sock.onmessage?.(JSON.stringify(['EVENT', sub, { pubkey: walletPub, kind: 23195, tags: 'not-an-array', content: '' }]));
          });
        } else if (msg[0] === 'EVENT') {
          queueMicrotask(() => sock.onmessage?.(JSON.stringify(['OK', msg[1].id, true, ''])));
        }
      },
      close() {
        sock.onclose?.();
      },
    };
    return sock;
  };
  await assert.rejects(() => payInvoice(conn, 'lnbc1test', { timeoutMs: 80, connect: payConnect }), /TIMEOUT/);

  // AbortSignal immediately aborts hanging walletInfo and closes the socket.
  let abortedSocketClosed = false;
  const ac = new AbortController();
  const hangingConnect: Connect = async (_url, _ms, signal) => {
    const sock: Socket = {
      send() {},
      close() {
        abortedSocketClosed = true;
        sock.onclose?.();
      },
    };
    if (signal?.aborted) throw new Error('aborted');
    setTimeout(() => ac.abort(), 20);
    return sock;
  };
  await assert.rejects(() => walletInfo(conn, hangingConnect, ac.signal), /aborted|no relay reachable/);
  assert.equal(abortedSocketClosed, true);
});

test('KeyShop.pool paginates array/missing-total responses, deduplicates shifted IDs, rejects NaN quota, and models checks HTTP status', async () => {
  const origFetch = globalThis.fetch;
  try {
    let pages = 0;
    globalThis.fetch = (async (u: string | URL) => {
      const s = String(u);
      if (s.endsWith('/api/status')) return Response.json({ success: true, data: { quota_per_unit: 500_000, price: 1 } });
      if (s.endsWith('/api/user/self')) return Response.json({ success: true, data: { quota: 200 * 500_000 } });
      if (s.includes('/api/token/?p=')) {
        pages++;
        if (pages === 1) {
          // Bare array (no total field) of 100 items: must NOT stop at page 1.
          return Response.json({
            success: true,
            data: Array.from({ length: 100 }, (_, i) => ({ id: i + 1, unlimited_quota: false, status: 1, remain_quota: 500_000 })),
          });
        }
        // Page 2 contains shifted duplicate id=100 plus 20 new tokens (ids 101..120).
        return Response.json({
          success: true,
          data: [
            { id: 100, unlimited_quota: false, status: 1, remain_quota: 500_000 },
            ...Array.from({ length: 20 }, (_, i) => ({ id: 101 + i, unlimited_quota: false, status: 1, remain_quota: 500_000 })),
          ],
        });
      }
      if (s.endsWith('/api/pricing')) return new Response('bad gateway', { status: 502 });
      throw new Error(`unexpected ${s}`);
    }) as typeof fetch;

    const shop = new KeyShop('http://mock.test', '1', 'tok');
    const pool = await shop.pool();
    assert.equal(pages, 2);
    assert.deepEqual(pool, { quota: 200, owed: 120, available: 80 });
    await assert.rejects(() => shop.models(), /HTTP 502/);

    // Non-finite remain_quota must fail closed instead of silently producing NaN.
    globalThis.fetch = (async (u: string | URL) => {
      const s = String(u);
      if (s.endsWith('/api/status')) return Response.json({ success: true, data: { quota_per_unit: 500_000, price: 1 } });
      if (s.endsWith('/api/user/self')) return Response.json({ success: true, data: { quota: 100 * 500_000 } });
      if (s.includes('/api/token/?p=')) {
        return Response.json({ success: true, data: { total: 1, items: [{ id: 1, unlimited_quota: false, status: 1, remain_quota: 'corrupt' }] } });
      }
      throw new Error(`unexpected ${s}`);
    }) as typeof fetch;
    shop.poolCache = undefined;
    await assert.rejects(() => shop.pool(), /invalid token quota/);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('btcproof checkChallenge safely rejects invalid calendar dates without throwing RangeError', () => {
  const err = checkChallenge('secret-hex', 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', 'Sats4Tokens trial key for bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4 nonce 0123456789abcdef expires 9999-99-99T99:99Z', Date.now());
  assert.equal(typeof err, 'string');
  assert.match(err!, /not the message/);
});
