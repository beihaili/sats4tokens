// Pure ledger logic: submit idempotency, pricing, write-ahead settle, recovery table, notify.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  Ledger, abortSettle, beginSettle, checkSubmit, decideSettle, dueForNotify, emptyLedger, finishSettle,
  isTokenRetry, makeOrder, notifyBackoffMs, notifyParams, requireNoFollowFlag, satsFor, tokenFingerprint,
} from '../src/ledger.ts';

const PID = '1001';
const submit = (over: Record<string, string> = {}) => ({
  pid: PID, type: 'bitcoin', out_trade_no: 'USR2NOx1', notify_url: 'http://new-api:3000/api/user/epay/notify',
  return_url: 'http://x/usage', name: 'TUC10', money: '10.00', ...over,
});
const NOW = 1_759_400_000_000;
const newOrder = (data = emptyLedger(), p = submit()) => {
  const o = makeOrder(p, { fiat: 'cny', btcPrice: 800_000, now: NOW, ttlMs: 30 * 60_000 });
  data.orders.push(o);
  return { data, o };
};

test('checkSubmit: new, idempotent resubmit, conflicting reuse', () => {
  const { data, o } = newOrder();
  assert.deepEqual(checkSubmit(emptyLedger(), submit(), PID), { kind: 'new' });
  assert.deepEqual(checkSubmit(data, submit(), PID), { kind: 'existing', order: o });
  assert.equal(checkSubmit(data, submit({ money: '20.00' }), PID).kind, 'reject');
  assert.equal(checkSubmit(data, submit({ notify_url: 'http://evil/' }), PID).kind, 'reject');
});

test('checkSubmit: validation', () => {
  const reason = (p: Record<string, string>) => {
    const r = checkSubmit(emptyLedger(), submit(p), PID);
    return r.kind === 'reject' ? r.reason : r.kind;
  };
  assert.equal(reason({ money: '' }), 'missing money');
  assert.equal(reason({ pid: '9' }), 'unknown pid');
  for (const m of ['0', '0.00', '-1', '1.234', 'abc', '1e3']) assert.equal(reason({ money: m }), 'bad money', m);
  assert.equal(reason({ notify_url: 'javascript:alert(1)' }), 'bad notify_url');
  assert.equal(reason({ money: '7' }), 'new');
});

test('satsFor rounds up and never returns 0', () => {
  assert.equal(satsFor('10.00', 800_000), 1250); // exact
  assert.equal(satsFor('1', 100_000), 1000); // exact despite float error
  assert.equal(satsFor('10.00', 700_000), 1429); // 1428.57… → up
  assert.equal(satsFor('0.01', 10_000_000), 1); // 0.1 sat → 1
});

test('makeOrder locks price and sats, starts PENDING', () => {
  const { o } = newOrder();
  assert.equal(o.state, 'PENDING');
  assert.equal(o.sats, 1250);
  assert.equal(o.expiresAt - o.createdAt, 30 * 60_000);
  assert.match(o.id, /^CE[0-9A-Z]+$/);
});

test('beginSettle claims a fresh counter range (write-ahead) and finishSettle pays', () => {
  const { data, o } = newOrder();
  const o2 = newOrder(data, submit({ out_trade_no: 'USR2NOx2' })).o;
  const s1 = beginSettle(data, o, { via: 'cashu', keysetId: 'k', count: 4, token: 'cashuB…' }, NOW);
  const s2 = beginSettle(data, o2, { via: 'lightning', keysetId: 'k', count: 3 }, NOW);
  assert.equal(s1.counter, 1);
  assert.equal(s2.counter, 5, 'ranges never overlap');
  assert.equal(data.nextCounter, 8);
  assert.equal(o.state, 'SETTLING');
  assert.throws(() => beginSettle(data, o, { via: 'cashu', keysetId: 'k', count: 1 }, NOW), /SETTLING/);

  finishSettle(data, o, ['p1', 'p2'], 1249, NOW + 1);
  assert.equal(o.state, 'PAID');
  assert.deepEqual(o.paid, { at: NOW + 1, via: 'cashu', sats: 1249, fee: 1 });
  assert.equal(o.settle?.token, undefined, 'bearer token dropped once swapped');
  assert.deepEqual(data.proofs, ['p1', 'p2']);
  assert.ok(dueForNotify(o, NOW + 1));
  assert.throws(() => beginSettle(data, o, { via: 'cashu', keysetId: 'k', count: 1 }, NOW), /PAID/, 'no double pay');
});

test('expired orders: lightning may still settle, cashu may not', () => {
  const { data, o } = newOrder();
  o.state = 'EXPIRED';
  assert.throws(() => beginSettle(data, o, { via: 'cashu', keysetId: 'k', count: 1 }, NOW), /EXPIRED/);
  assert.equal(beginSettle(data, o, { via: 'lightning', keysetId: 'k', count: 1 }, NOW).via, 'lightning');
});

test('abortSettle returns to PENDING with a reason; counter range is not reused', () => {
  const { data, o } = newOrder();
  beginSettle(data, o, { via: 'cashu', keysetId: 'k', count: 2 }, NOW);
  abortSettle(o, 'token already spent');
  assert.equal(o.state, 'PENDING');
  assert.equal(o.lastError, 'token already spent');
  assert.equal(beginSettle(data, o, { via: 'cashu', keysetId: 'k', count: 2 }, NOW).counter, 3);
});

test('isTokenRetry: the token that paid an order gets the same answer again, others don\'t', () => {
  const { data, o } = newOrder();
  assert.equal(isTokenRetry(o, 'cashuBabc'), false, 'PENDING: a real payment attempt');
  beginSettle(data, o, { via: 'cashu', keysetId: 'k', count: 2, token: 'cashuBabc' }, NOW);
  o.tokenHash = tokenFingerprint('cashuBabc');
  assert.ok(isTokenRetry(o, ' cashu:cashuBabc\n'), 'SETTLING, same token (cashu: prefix and spaces ignored)');
  finishSettle(data, o, ['p'], 1250, NOW);
  assert.ok(isTokenRetry(o, 'cashuBabc'), 'PAID, same token');
  assert.equal(isTokenRetry(o, 'cashuBxyz'), false, 'another token still gets "order is paid"');
  const { o: o2 } = newOrder(data, submit({ out_trade_no: 'USR2NOx3' }));
  beginSettle(data, o2, { via: 'cashu', keysetId: 'k', count: 1 }, NOW);
  o2.tokenHash = tokenFingerprint('cashuBdef');
  abortSettle(o2, 'token already spent');
  assert.equal(o2.tokenHash, undefined, 'a failed token is forgotten');
});

test('decideSettle recovery table', () => {
  assert.equal(decideSettle('lightning', { restored: 2, quoteState: 'ISSUED' }), 'finish');
  assert.equal(decideSettle('cashu', { restored: 1, inputState: 'SPENT' }), 'finish');
  assert.equal(decideSettle('lightning', { restored: 0, quoteState: 'PAID' }), 'retry');
  assert.equal(decideSettle('lightning', { restored: 0, quoteState: 'ISSUED' }), 'conflict');
  assert.equal(decideSettle('lightning', { restored: 0, quoteState: 'UNPAID' }), 'conflict');
  assert.equal(decideSettle('cashu', { restored: 0, inputState: 'UNSPENT' }), 'retry');
  assert.equal(decideSettle('cashu', { restored: 0, inputState: 'PENDING' }), 'wait');
  assert.equal(decideSettle('cashu', { restored: 0, inputState: 'SPENT' }), 'abort');
});

test('notify: params, backoff, due', () => {
  const { o } = newOrder();
  assert.deepEqual(Object.keys(notifyParams(o)).sort(), ['money', 'name', 'out_trade_no', 'pid', 'trade_no', 'trade_status', 'type']);
  assert.equal(notifyParams(o).trade_status, 'TRADE_SUCCESS');
  assert.deepEqual([0, 1, 2, 3].map(notifyBackoffMs), [5000, 10000, 20000, 40000]);
  assert.equal(notifyBackoffMs(20), 600_000);
  assert.equal(dueForNotify(o, NOW), false, 'not before PAID');
  o.state = 'PAID';
  o.notify.nextAt = NOW + 5000;
  assert.equal(dueForNotify(o, NOW), false);
  assert.equal(dueForNotify(o, NOW + 5000), true);
  o.notify.done = true;
  assert.equal(dueForNotify(o, NOW + 5000), false);
});

test('Ledger.save is atomic and private (0600), reload round-trips', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-'));
  const file = path.join(dir, 'ledger.json');
  const l = new Ledger(file);
  newOrder(l.data);
  l.data.proofs.push('secret');
  l.save();
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(file + '.tmp'), false);
  const again = new Ledger(file);
  assert.deepEqual(again.data, l.data);
  assert.ok(again.order(l.data.orders[0].id));
  fs.rmSync(dir, { recursive: true });
});

test('openTopups: unpaid hand-made top-ups of one key only', async () => {
  const { openTopups } = await import('../src/ledger.ts');
  const now = 1_000_000;
  const t = (tokenId: number, state: string, expiresAt: number, auto = false) =>
    ({ kind: 'keytopup', state, expiresAt, topup: { of: 'k', tokenId, keyHint: 'x', ...(auto ? { auto: {} } : {}) } }) as any;
  const data = { orders: [
    t(17, 'PENDING', now + 1), t(17, 'PENDING', now - 1), t(17, 'PAID', now + 1), t(17, 'SETTLING', now + 1),
    t(17, 'PENDING', now + 1, true), t(19, 'PENDING', now + 1), { kind: 'key', state: 'PENDING', expiresAt: now + 1 },
  ] } as any;
  const open = openTopups(data, 17, now);
  assert.equal(open.length, 1);
  assert.equal(open[0], data.orders[0]);
});

test('Ledger.save handles partial writeSync, rejects stalled short writes, and cleans up fd and .tmp on error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-short-'));
  const file = path.join(dir, 'ledger.json');
  const origWriteSync = fs.writeSync;
  try {
    const l = new Ledger(file);
    newOrder(l.data);
    l.save();
    const before = fs.readFileSync(file, 'utf8');

    let chunkedCalls = 0;
    (fs as any).writeSync = (fd: number, buf: Uint8Array, offset: number, length: number) => {
      chunkedCalls++;
      return origWriteSync(fd, buf, offset, Math.min(length, 64));
    };
    l.data.proofs.push('chunked-proof');
    l.save();
    assert.ok(chunkedCalls > 1);
    assert.deepEqual(new Ledger(file).data.proofs, ['chunked-proof']);

    const validAfterChunk = fs.readFileSync(file, 'utf8');
    const fdDir = '/dev/fd';
    const beforeFds = fs.existsSync(fdDir) ? fs.readdirSync(fdDir).length : -1;
    let firstChunk = true;
    (fs as any).writeSync = (fd: number, buf: Uint8Array, offset: number, length: number) => {
      if (firstChunk) {
        firstChunk = false;
        return origWriteSync(fd, buf, offset, Math.min(length, 32));
      }
      return 0;
    };
    l.data.proofs.push('should-not-commit');
    assert.throws(() => l.save(), /short write/);
    assert.equal(fs.existsSync(file + '.tmp'), false);
    assert.equal(fs.readFileSync(file, 'utf8'), validAfterChunk);
    assert.notEqual(before, validAfterChunk);

    (fs as any).writeSync = () => {
      throw new Error('ENOSPC');
    };
    for (let i = 0; i < 3; i++) assert.throws(() => l.save(), /ENOSPC/);
    const afterFds = fs.existsSync(fdDir) ? fs.readdirSync(fdDir).length : -1;
    assert.equal(afterFds - beforeFds, 0);
    assert.equal(fs.existsSync(file + '.tmp'), false);
    assert.deepEqual(
      fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')),
      [],
    );
    assert.equal(fs.readFileSync(file, 'utf8'), validAfterChunk);
  } finally {
    fs.writeSync = origWriteSync;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Ledger.save uses random O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW temp file and resists symlink/pre-existing temp hijack', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-symlink-'));
  const victimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-victim-'));
  const file = path.join(dir, 'ledger.json');
  const victim = path.join(victimDir, 'victim.txt');
  const origOpenSync = fs.openSync;
  try {
    fs.writeFileSync(victim, 'UNTOUCHED-VICTIM', 'utf8');
    // 1. Pre-planted predictable <file>.tmp symlink must NOT be followed or clobber victim
    fs.symlinkSync(victim, `${file}.tmp`);

    const observedOpens: Array<{ p: string; flags: number; mode: number }> = [];
    (fs as any).openSync = (p: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
      const ps = String(p);
      if (ps.startsWith(`${file}.`) && ps.endsWith('.tmp')) {
        observedOpens.push({ p: ps, flags: Number(flags), mode: Number(mode) });
      }
      return origOpenSync(p, flags as any, mode as any);
    };

    const l = new Ledger(file);
    newOrder(l.data);
    l.data.proofs.push('safe-proof-1');
    l.save();
    l.data.proofs.push('safe-proof-2');
    l.save();

    assert.equal(observedOpens.length, 2);
    assert.notEqual(observedOpens[0].p, observedOpens[1].p, 'temp suffix must be unpredictable/random');
    assert.match(path.basename(observedOpens[0].p), /^ledger\.json\.[0-9a-f]{16}\.tmp$/);
    const expectedFlags =
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      fs.constants.O_WRONLY |
      requireNoFollowFlag();
    for (const op of observedOpens) {
      assert.equal(op.flags & expectedFlags, expectedFlags, 'must open with O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW');
      assert.equal(op.mode, 0o600, 'temp file must be created with 0600 permissions');
    }
    assert.equal(fs.readFileSync(victim, 'utf8'), 'UNTOUCHED-VICTIM');
    assert.equal(fs.lstatSync(`${file}.tmp`).isSymbolicLink(), true);
    assert.deepEqual(
      fs.readdirSync(dir).filter((f) => f !== 'ledger.json' && f !== 'ledger.json.tmp'),
      [],
      'no random temp files left behind',
    );
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(new Ledger(file).data.proofs, ['safe-proof-1', 'safe-proof-2']);

    // 2. If an attacker somehow pre-creates the exact temp path as a symlink or regular file,
    //    O_CREAT|O_EXCL|O_NOFOLLOW fails closed without touching victim or deleting pre-existing file
    const preExistingTmp = path.join(dir, 'preexisting-collision.tmp');
    fs.symlinkSync(victim, preExistingTmp);
    (fs as any).openSync = (p: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
      const ps = String(p);
      if (ps.startsWith(`${file}.`) && ps.endsWith('.tmp')) {
        return origOpenSync(preExistingTmp, flags as any, mode as any);
      }
      return origOpenSync(p, flags as any, mode as any);
    };
    assert.throws(() => l.save(), (err: any) => err && (err.code === 'EEXIST' || err.code === 'ELOOP'));
    assert.equal(fs.readFileSync(victim, 'utf8'), 'UNTOUCHED-VICTIM');
    assert.equal(fs.lstatSync(preExistingTmp).isSymbolicLink(), true);

    const preExistingFile = path.join(dir, 'preexisting-regular.tmp');
    fs.writeFileSync(preExistingFile, 'KEEP-ME', 'utf8');
    (fs as any).openSync = (p: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
      const ps = String(p);
      if (ps.startsWith(`${file}.`) && ps.endsWith('.tmp')) {
        return origOpenSync(preExistingFile, flags as any, mode as any);
      }
      return origOpenSync(p, flags as any, mode as any);
    };
    assert.throws(() => l.save(), (err: any) => err && err.code === 'EEXIST');
    assert.equal(fs.readFileSync(preExistingFile, 'utf8'), 'KEEP-ME');
  } finally {
    fs.openSync = origOpenSync;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(victimDir, { recursive: true, force: true });
  }
});

test('Ledger.save fails closed if O_NOFOLLOW is unsupported, retries transient EEXIST up to 3 attempts, and blocks post-open temp/parent swaps', () => {
  // 1. Fail-closed O_NOFOLLOW check (never downgrades to 0)
  assert.throws(() => requireNoFollowFlag({}), /O_NOFOLLOW/);
  assert.throws(() => requireNoFollowFlag({ O_NOFOLLOW: undefined }), /O_NOFOLLOW/);
  assert.throws(() => requireNoFollowFlag({ O_NOFOLLOW: 0 }), /O_NOFOLLOW/);
  assert.equal(requireNoFollowFlag(), fs.constants.O_NOFOLLOW);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-postopen-'));
  const victimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-postopen-victim-'));
  const file = path.join(dir, 'ledger.json');
  const victim = path.join(victimDir, 'victim.txt');
  const origOpenSync = fs.openSync;
  const origFsyncSync = fs.fsyncSync;
  const origRenameSync = fs.renameSync;
  try {
    fs.writeFileSync(victim, 'VICTIM-UNCHANGED', 'utf8');
    const l = new Ledger(file);
    newOrder(l.data);
    l.data.proofs.push('baseline-proof');
    l.save();
    const baseline = fs.readFileSync(file, 'utf8');

    // 2. Transient EEXIST on first 2 attempts retries and succeeds on 3rd attempt
    let openAttempts = 0;
    const collisionErr = Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' });
    (fs as any).openSync = (p: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
      const ps = String(p);
      if (ps.startsWith(`${file}.`) && ps.endsWith('.tmp')) {
        openAttempts++;
        if (openAttempts < 3) throw collisionErr;
      }
      return origOpenSync(p, flags as any, mode as any);
    };
    l.data.proofs.push('retry-success');
    l.save();
    assert.equal(openAttempts, 3, 'should retry EEXIST and succeed on attempt 3');
    assert.deepEqual(new Ledger(file).data.proofs, ['baseline-proof', 'retry-success']);

    // 3. Persistent EEXIST exhausts exactly 3 attempts and throws EEXIST
    let exhaustedAttempts = 0;
    (fs as any).openSync = (p: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
      const ps = String(p);
      if (ps.startsWith(`${file}.`) && ps.endsWith('.tmp')) {
        exhaustedAttempts++;
        throw collisionErr;
      }
      return origOpenSync(p, flags as any, mode as any);
    };
    assert.throws(() => l.save(), (err: any) => err && err.code === 'EEXIST');
    assert.equal(exhaustedAttempts, 3, 'should cap EEXIST retries at 3 attempts');
    fs.openSync = origOpenSync;

    // 4. Post-open temp file swap (symlink planted at tmp path after openSync, before renameSync)
    const savedBeforeSwap = fs.readFileSync(file, 'utf8');
    let capturedTmp = '';
    let renameCalled = false;
    (fs as any).openSync = (p: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
      const ps = String(p);
      if (ps.startsWith(`${file}.`) && ps.endsWith('.tmp')) capturedTmp = ps;
      return origOpenSync(p, flags as any, mode as any);
    };
    (fs as any).fsyncSync = (fd: number) => {
      origFsyncSync(fd);
      if (capturedTmp && fs.existsSync(capturedTmp) && !fs.lstatSync(capturedTmp).isSymbolicLink()) {
        fs.unlinkSync(capturedTmp);
        fs.symlinkSync(victim, capturedTmp);
      }
    };
    (fs as any).renameSync = (oldPath: fs.PathLike, newPath: fs.PathLike) => {
      renameCalled = true;
      return origRenameSync(oldPath, newPath);
    };
    l.data.proofs.push('swapped-symlink-must-not-land');
    assert.throws(() => l.save(), /replaced before rename/);
    assert.equal(renameCalled, false, 'renameSync must not run after post-open symlink swap');
    assert.equal(fs.readFileSync(file, 'utf8'), savedBeforeSwap);
    assert.equal(fs.readFileSync(victim, 'utf8'), 'VICTIM-UNCHANGED');
    assert.equal(fs.lstatSync(capturedTmp).isSymbolicLink(), true, 'cleanup must not unlink attacker symlink');
    fs.unlinkSync(capturedTmp);

    // 5. Post-open temp file swap with a DIFFERENT regular file (different inode)
    capturedTmp = '';
    renameCalled = false;
    (fs as any).fsyncSync = (fd: number) => {
      origFsyncSync(fd);
      if (capturedTmp && fs.existsSync(capturedTmp)) {
        fs.unlinkSync(capturedTmp);
        fs.writeFileSync(capturedTmp, '{"injected":true}', 'utf8');
      }
    };
    assert.throws(() => l.save(), /replaced before rename/);
    assert.equal(renameCalled, false, 'renameSync must not run after post-open regular-file inode swap');
    assert.equal(fs.readFileSync(file, 'utf8'), savedBeforeSwap);
    fs.unlinkSync(capturedTmp);

    // 6. Post-open parent directory swap (dir renamed & replaced with a new directory inode before renameSync)
    const dirBak = `${dir}-bak`;
    let dirSwapped = false;
    capturedTmp = '';
    renameCalled = false;
    (fs as any).fsyncSync = (fd: number) => {
      origFsyncSync(fd);
      if (!dirSwapped && capturedTmp) {
        dirSwapped = true;
        origRenameSync(dir, dirBak);
        fs.mkdirSync(dir);
        fs.linkSync(path.join(dirBak, path.basename(capturedTmp)), capturedTmp);
      }
    };
    try {
      assert.throws(() => l.save(), /parent directory changed before rename/);
      assert.equal(renameCalled, false, 'renameSync must not run after parent directory inode swap');
      assert.equal(dirSwapped, true);
    } finally {
      if (dirSwapped) {
        fs.rmSync(dir, { recursive: true, force: true });
        origRenameSync(dirBak, dir);
      }
    }
    assert.equal(fs.readFileSync(file, 'utf8'), savedBeforeSwap);
    assert.notEqual(baseline, savedBeforeSwap);
  } finally {
    fs.openSync = origOpenSync;
    fs.fsyncSync = origFsyncSync;
    fs.renameSync = origRenameSync;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(victimDir, { recursive: true, force: true });
  }
});
