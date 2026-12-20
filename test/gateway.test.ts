// mintProblems() & degraded startup: refuses mints without crash-recovery NUTs, and allows soft startup + recovery.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MintInfo, Wallet } from '@cashu/cashu-ts';
import { Gateway, mintProblems } from '../src/gateway.ts';
import { Ledger, makeKeyOrder } from '../src/ledger.ts';

/** A fake NUT-06 info: `nuts` lists the generic NUTs the mint claims, `bolt11` whether NUT-04 has bolt11/sat. */
const info = (nuts: number[], bolt11 = true, disabled = false) =>
  ({
    isSupported: (n: number) =>
      n === 4
        ? { disabled, params: bolt11 ? [{ method: 'bolt11', unit: 'sat' }] : [{ method: 'bolt11', unit: 'usd' }] }
        : { supported: nuts.includes(n) },
  }) as unknown as Pick<MintInfo, 'isSupported'>;

test('mintProblems: a mint with NUT-04 bolt11/sat, 07 and 09 is fine', () => {
  assert.deepEqual(mintProblems(info([7, 9])), []);
});

test('mintProblems: missing restore or state check is refused', () => {
  assert.deepEqual(mintProblems(info([7])), ['no restore (NUT-09), crash recovery impossible']);
  assert.deepEqual(mintProblems(info([9])), ['no proof state check (NUT-07)']);
});

test('mintProblems: minting disabled or no sat bolt11', () => {
  assert.equal(mintProblems(info([7, 9], true, true)).length, 1);
  assert.equal(mintProblems(info([7, 9], false)).length, 1);
});

test('Gateway.open: strict mode throws on unreachable mint, degraded mode starts safely and recovers once NUT-04/07/09 pass', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-gw-degraded-'));
  try {
    const ledger = new Ledger(path.join(dir, 'ledger.json'));
    const expired = makeKeyOrder('1', { fiat: 'eur', btcPrice: 80000, now: Date.now() - 60_000, ttlMs: 1000 });
    const active = makeKeyOrder('1', { fiat: 'eur', btcPrice: 80000, now: Date.now(), ttlMs: 600_000 });
    ledger.data.orders.push(expired, active);
    ledger.save();

    let stage: 'down' | 'bad_nuts' | 'ok' = 'down';
    const createWallet = () => ({
      loadMint: async () => {
        if (stage === 'down') throw new Error('HTTP 404 Not Found');
      },
      getMintInfo: () => info(stage === 'ok' ? [7, 9] : [7]),
    }) as unknown as Wallet;

    // Default strict mode still throws
    await assert.rejects(() => Gateway.open(ledger, 'https://mint.example', new Uint8Array(32), { createWallet }), /404/);

    // Degraded mode starts cleanly without throwing
    const gw = await Gateway.open(ledger, 'https://mint.example', new Uint8Array(32), { allowDegraded: true, createWallet });
    assert.equal(gw.mintReady, false);
    assert.match(gw.mintError ?? '', /404/);

    // Lightning/Cashu operations refuse cleanly while degraded
    await assert.rejects(() => gw.ensureQuote(active.id), /temporarily unavailable/);
    await assert.rejects(() => gw.payWithToken(active.id, 'cashuBtest'), /temporarily unavailable/);

    // Unquoted expired orders still expire during degraded mode
    await gw.tick();
    assert.equal(ledger.order(expired.id)?.state, 'EXPIRED');
    assert.equal(gw.mintReady, false);

    // Mint missing NUT-09 must still be refused on reconnect
    stage = 'bad_nuts';
    assert.equal(await gw.tryReconnectMint(Date.now()), false);
    assert.equal(gw.mintReady, false);
    assert.match(gw.mintError ?? '', /NUT-09/);

    // Once mint returns valid NUT-04/07/09, gateway recovers cleanly
    stage = 'ok';
    assert.equal(await gw.tryReconnectMint(Date.now()), true);
    assert.equal(gw.mintReady, true);
    assert.equal(gw.mintError, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gateway rolls back beginSettle and finishSettle when write-ahead save() throws', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-gw-wal-'));
  const file = path.join(dir, 'ledger.json');
  try {
    const quotes = new Map<string, { state: 'UNPAID' | 'PAID' | 'ISSUED'; amount: number }>();
    const signed = new Map<number, { id: string; amount: number; secret: string; C: string }>();
    let quoteSeq = 0;
    let completeMintCalls = 0;
    let failCompleteOnce = false;
    const fakeWallet = {
      loadMint: async () => {},
      getMintInfo: () => info([7, 9]),
      createMintQuoteBolt11: async (amount: number) => {
        const q = 'q' + ++quoteSeq;
        quotes.set(q, { state: 'UNPAID', amount });
        return { quote: q, request: 'lnbcrt' + q };
      },
      checkMintQuoteBolt11: async (q: string) => ({ quote: q, state: quotes.get(q)!.state }),
      prepareMint: async (_m: string, amount: number, q: { quote: string }, _u: unknown, o: { counter: number }) => ({
        quoteId: q.quote,
        amount,
        counter: o.counter,
        outputData: [{ blindedMessage: { id: '00aa' } }],
      }),
      completeMint: async (p: { quoteId: string; amount: number; counter: number }) => {
        completeMintCalls++;
        if (signed.has(p.counter)) throw new Error('outputs already signed');
        const proof = { id: '00aa', amount: p.amount, secret: `s-${p.counter}`, C: '02' + String(p.counter).padStart(64, '0') };
        signed.set(p.counter, proof);
        quotes.get(p.quoteId)!.state = 'ISSUED';
        if (failCompleteOnce) {
          failCompleteOnce = false;
          throw new Error('crash after mint signed');
        }
        return [proof];
      },
      restore: async (counter: number, count: number) => ({
        proofs: [...Array(count).keys()].map((i) => signed.get(counter + i)).filter(Boolean),
      }),
      on: { mintQuoteUpdates: async () => () => {} },
    } as unknown as Wallet;

    const l1 = new Ledger(file);
    const a = makeKeyOrder('5', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 1_800_000 });
    l1.data.orders.push(a);
    l1.save();

    let failNextSaves = 0;
    const origSave = l1.save.bind(l1);
    l1.save = () => {
      if (failNextSaves > 0) {
        failNextSaves--;
        throw new Error('ENOSPC write-ahead');
      }
      origSave();
    };

    const gw1 = await Gateway.open(l1, 'https://mint.example', new Uint8Array(32), { createWallet: () => fakeWallet });
    await gw1.ensureQuote(a.id);
    quotes.get(a.quote!.id)!.state = 'PAID';

    failNextSaves = 2;
    await gw1.tick();
    assert.equal(a.state, 'PENDING');
    assert.equal(a.settle, undefined);
    assert.equal(l1.data.nextCounter, 1);
    assert.equal(completeMintCalls, 0);

    (gw1 as any).lastQuoteCheck = 0;
    (gw1 as any).nextPoll.set(a.id, 0);
    await gw1.tick();
    assert.equal(a.state, 'PENDING');
    assert.equal(completeMintCalls, 0);

    failCompleteOnce = true;
    (gw1 as any).lastQuoteCheck = 0;
    (gw1 as any).nextPoll.set(a.id, 0);
    await gw1.tick();
    assert.equal(completeMintCalls, 1);
    assert.equal(new Ledger(file).order(a.id)!.state, 'SETTLING');

    const l2 = new Ledger(file);
    const gw2 = await Gateway.open(l2, 'https://mint.example', new Uint8Array(32), { createWallet: () => fakeWallet });
    await gw2.tick();
    assert.equal(l2.order(a.id)!.state, 'PAID');
    assert.equal(gw2.balance(), a.sats);

    const b = makeKeyOrder('7', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 1_800_000 });
    l2.data.orders.push(b);
    l2.save();
    await gw2.ensureQuote(b.id);
    quotes.get(b.quote!.id)!.state = 'PAID';
    (gw2 as any).lastQuoteCheck = 0;
    await gw2.tick();
    assert.equal(l2.order(b.id)!.state, 'PAID');
    assert.equal(gw2.balance(), a.sats + b.sats);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
