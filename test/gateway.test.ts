// mintProblems() & degraded startup: refuses mints without crash-recovery NUTs, and allows soft startup + recovery.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Amount, getDecodedToken, serializeProofs, type MintInfo, type Wallet } from '@cashu/cashu-ts';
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
    gw.close();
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
        amount: Amount.from(amount),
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
    gw1.close();

    const l2 = new Ledger(file);
    const gw2 = await Gateway.open(l2, 'https://mint.example', new Uint8Array(32), { createWallet: () => fakeWallet });
    try {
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
      gw2.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gateway.withdrawAsToken: enforces O_NOFOLLOW|O_EXCL, 0600 mode, same-ms uniqueness, fsync before wipe, and preserves proofs on failure', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-gw-withdraw-'));
  const ledgerFile = path.join(dir, 'ledger.json');
  const outDir = path.join(dir, 'withdrawals');
  const fakeWallet = {
    loadMint: async () => {},
    getMintInfo: () => info([7, 9]),
    on: { mintQuoteUpdates: async () => () => {} },
  } as unknown as Wallet;
  const makeProofs = (amount: number, tag: string) =>
    serializeProofs([
      {
        id: '009a1f293253e41e',
        amount: Amount.from(amount),
        secret: `secret-${tag}`,
        C: '02' + '1'.repeat(64),
      },
    ]);

  const origOpenSync = fs.openSync;
  const origFsyncSync = fs.fsyncSync;
  const origDateNow = Date.now;
  let gw: Gateway | undefined;
  try {
    const ledger = new Ledger(ledgerFile);
    ledger.data.proofs = makeProofs(128, 'first');
    ledger.save();
    gw = await Gateway.open(ledger, 'https://mint.example', new Uint8Array(32), { createWallet: () => fakeWallet });

    // 1. Reject symlink withdrawal directory and preserve proofs.
    const realTargetDir = path.join(dir, 'real-dir');
    fs.mkdirSync(realTargetDir, { mode: 0o755 });
    const symlinkDir = path.join(dir, 'link-dir');
    fs.symlinkSync(realTargetDir, symlinkDir);
    await assert.rejects(() => gw!.withdrawAsToken(symlinkDir), /non-symlink directory/);
    assert.equal(ledger.data.proofs.length, 1);
    assert.deepEqual(fs.readdirSync(realTargetDir), []);

    // 2. Reject symlink file open (ELOOP) and verify O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW + 0o600 flags.
    const seenOpenFlags: number[] = [];
    const seenOpenModes: (fs.Mode | undefined)[] = [];
    const canary = path.join(dir, 'canary.txt');
    fs.writeFileSync(canary, 'KEEP-INTACT', { mode: 0o644 });
    const preSymlink = path.join(outDir, 'withdraw-1700000000000-fixed.txt');
    fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
    fs.symlinkSync(canary, preSymlink);

    let forceSymlinkError = true;
    (fs as any).openSync = (p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      if (String(p).includes('withdraw-')) {
        seenOpenFlags.push(flags as number);
        seenOpenModes.push(mode);
        if (forceSymlinkError) {
          const err = Object.assign(new Error(`ELOOP: too many levels of symbolic links, open '${preSymlink}'`), { code: 'ELOOP' });
          throw err;
        }
      }
      return origOpenSync(p, flags, mode);
    };
    await assert.rejects(() => gw!.withdrawAsToken(outDir), /ELOOP/);
    assert.equal(fs.readFileSync(canary, 'utf8'), 'KEEP-INTACT');
    assert.equal(fs.statSync(canary).mode & 0o777, 0o644);
    assert.equal(ledger.data.proofs.length, 1);
    assert.ok(seenOpenFlags.length === 1);
    assert.equal(seenOpenFlags[0] & fs.constants.O_CREAT, fs.constants.O_CREAT);
    assert.equal(seenOpenFlags[0] & fs.constants.O_EXCL, fs.constants.O_EXCL);
    assert.equal(seenOpenFlags[0] & fs.constants.O_WRONLY, fs.constants.O_WRONLY);
    assert.equal(seenOpenFlags[0] & fs.constants.O_NOFOLLOW, fs.constants.O_NOFOLLOW);
    assert.equal(seenOpenModes[0], 0o600);
    forceSymlinkError = false;

    // 3. Failure during fs.fsyncSync preserves proofs and cleans up partial file.
    let failFsync = true;
    const events: string[] = [];
    (fs as any).fsyncSync = (fd: number) => {
      if (failFsync) throw new Error('EIO fsync failed');
      const st = fs.fstatSync(fd);
      events.push(st.isDirectory() ? 'fsync:dir' : 'fsync:file');
      return origFsyncSync(fd);
    };
    await assert.rejects(() => gw!.withdrawAsToken(outDir), /EIO fsync failed/);
    assert.equal(ledger.data.proofs.length, 1);
    assert.deepEqual(fs.readdirSync(outDir), ['withdraw-1700000000000-fixed.txt']);
    failFsync = false;

    // 4. Failure during ledger.save() restores in-memory proofs (file remains durable on disk).
    const origSave = ledger.save.bind(ledger);
    let failSaveOnce = true;
    ledger.save = () => {
      events.push('ledger:save');
      if (failSaveOnce) {
        failSaveOnce = false;
        throw new Error('ENOSPC ledger save');
      }
      origSave();
    };
    await assert.rejects(() => gw!.withdrawAsToken(outDir), /ENOSPC ledger save/);
    assert.equal(ledger.data.proofs.length, 1, 'proofs must be restored when ledger.save() throws');
    assert.deepEqual(events, ['fsync:file', 'fsync:dir', 'ledger:save'], 'file and dir fsync must happen before ledger.save()');

    // Clean outDir before testing two same-ms withdrawals.
    for (const f of fs.readdirSync(outDir)) fs.unlinkSync(path.join(outDir, f));

    // 5. Two same-millisecond withdrawals produce distinct 0o600 files containing each token.
    Date.now = () => 1_700_000_000_000;
    events.length = 0;
    const w1 = await gw!.withdrawAsToken(outDir);
    assert.equal(w1.sats, 128);
    assert.equal(ledger.data.proofs.length, 0);
    assert.deepEqual(events, ['fsync:file', 'fsync:dir', 'ledger:save', 'fsync:file', 'fsync:dir']);

    ledger.data.proofs = makeProofs(256, 'second');
    ledger.save();
    events.length = 0;
    const w2 = await gw!.withdrawAsToken(outDir);
    assert.equal(w2.sats, 256);
    assert.notEqual(w1.file, w2.file, 'same-ms withdrawals must not overwrite each other');
    assert.equal(fs.statSync(w1.file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(w2.file).mode & 0o777, 0o600);
    assert.equal(getDecodedToken(fs.readFileSync(w1.file, 'utf8').trim(), ['009a1f293253e41e']).proofs[0].amount.toNumber(), 128);
    assert.equal(getDecodedToken(fs.readFileSync(w2.file, 'utf8').trim(), ['009a1f293253e41e']).proofs[0].amount.toNumber(), 256);
    assert.deepEqual(fs.readdirSync(outDir).sort(), [path.basename(w1.file), path.basename(w2.file)].sort());
    assert.deepEqual(events, ['fsync:file', 'fsync:dir', 'ledger:save', 'fsync:file', 'fsync:dir']);
  } finally {
    Date.now = origDateNow;
    (fs as any).openSync = origOpenSync;
    (fs as any).fsyncSync = origFsyncSync;
    gw?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy/demo/sync-channels.sh escapes backslashes before quotes, avoids argv password & || true, and traps seed cleanup', () => {
  const scriptPath = path.resolve(import.meta.dirname, '..', 'deploy', 'demo', 'sync-channels.sh');
  const script = fs.readFileSync(scriptPath, 'utf8');

  assert.equal(script.includes('-p"$MYSQL_ROOT_PASSWORD"'), false, 'must pass MySQL password via MYSQL_PWD, never CLI argv');
  assert.match(script, /trap 'rm -f seed\/channels\.sql seed\/options\.sql seed\/demo-options\.sql' EXIT INT TERM/);
  assert.equal(/grep -v 'Using a password' \|\| true/.test(script), false, 'must not swallow main SQL load errors with || true');

  const noticeMatch = script.match(/if \[ -s secrets\/eu-notice\.md \]; then\s+q Notice "\$\((.+?)\)"\s+fi/);
  assert.ok(noticeMatch, 'eu-notice.md SQL escaping snippet missing');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-sync-esc-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'secrets'));
    fs.writeFileSync(path.join(tmpDir, 'secrets', 'eu-notice.md'), "hello\\'world\ntrail\\", 'utf8');
    const expr = noticeMatch[1];
    const escaped = execFileSync('/bin/sh', ['-eu', '-c', `cd "$1" && ${expr}`, '--', tmpDir], { encoding: 'utf8' });
    assert.equal(escaped, "hello\\\\''world\ntrail\\\\");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
