// Offline integration & fault-injection suite for scripts/launch-gate-10probe.mjs.
// Spins up ephemeral 127.0.0.1:0 HTTP/HTTPS servers (including the real createGatewayServer())
// and proves BOTH all-pass (exit 0) AND that every single probe (#1..#10) catches injected failures (exit 1).
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createGatewayServer } from '../src/gateway-server.ts';
import { Ledger } from '../src/ledger.ts';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'launch-gate-10probe.mjs');
const ADMIN_KEY = 'probe-test-admin-secret-0123456789abcdef';

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
  json?: any;
}

async function runHarness(args: string[], extraEnv: Record<string, string> = {}): Promise<CliResult> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [SCRIPT_PATH, ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...extraEnv },
      timeout: 20_000,
    });
    let json: any;
    try { json = JSON.parse(stdout); } catch {}
    return { code: 0, stdout, stderr, json };
  } catch (err: any) {
    const stdout = String(err?.stdout ?? '');
    const stderr = String(err?.stderr ?? '');
    let json: any;
    try { json = JSON.parse(stdout); } catch {}
    return { code: typeof err?.code === 'number' ? err.code : 1, stdout, stderr, json };
  }
}

interface MockFaults {
  healthzBad?: boolean;
  dropCspOnBuy?: boolean;
  guideZhStatus200?: boolean;
  allowCnyShop?: boolean;
  buyAcceptOversized?: boolean;
  buyNoRateLimit?: boolean;
  buyInvalidLocksPool?: boolean;
  adminAllowQueryParam?: boolean;
  adminRejectValidHeader?: boolean;
  cashuWedgeSettling?: boolean;
  homeInjectCjk?: boolean;
  homeInjectCny?: boolean;
  homeBrokenOgImage?: boolean;
  robots404?: boolean;
  sitemapLeakAdmin?: boolean;
  favicon404?: boolean;
  hstsHeader?: string | null;
}

function createMockTarget(faults: MockFaults = {}, tls?: { key: Buffer; cert: Buffer }) {
  let pendingOrders = 0;
  let settlingOrders = 0;
  let seq = 0;
  const orderStates = new Map<string, string>();
  const openIds: string[] = [];

  const baseHeaders = (route: string): Record<string, string> => {
    const h: Record<string, string> = {
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    };
    if (faults.dropCspOnBuy && route === '/buy') {
      delete h['content-security-policy'];
    }
    if (tls && faults.hstsHeader !== null) {
      h['strict-transport-security'] = faults.hstsHeader ?? 'max-age=31536000; includeSubDomains';
    }
    return h;
  };

  const handler: http.RequestListener = async (req, res) => {
    const u = new URL(req.url ?? '/', tls ? 'https://127.0.0.1' : 'http://127.0.0.1');
    const p = u.pathname;
    const hdrs = baseHeaders(p);

    const readRaw = async (): Promise<{ tooLarge: boolean; text: string }> => {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const c of req) {
        const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
        total += b.length;
        if (!faults.buyAcceptOversized && total > 64 * 1024) return { tooLarge: true, text: '' };
        chunks.push(b);
      }
      return { tooLarge: false, text: Buffer.concat(chunks).toString('utf8') };
    };

    const reply = (code: number, body: unknown, type = 'application/json', extra: Record<string, string> = {}) => {
      const data = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
      res.writeHead(code, { ...hdrs, 'content-type': type, 'content-length': String(data.length), ...extra });
      res.end(data);
    };

    if (p === '/healthz') {
      if (faults.healthzBad) return reply(200, { status: 'down', degraded: true, mintReady: false, stableRails: 0 });
      return reply(200, {
        status: 'ok',
        degraded: false,
        mintReady: true,
        mintError: null,
        stableRails: 4,
        openOrders: { pending: pendingOrders, settling: settlingOrders, paidWithoutDelivery: 0, needsRefund: 0 },
      });
    }

    if (p === '/guide/zh') {
      if (faults.guideZhStatus200) return reply(200, '<html><body>zh guide</body></html>', 'text/html; charset=utf-8');
      res.writeHead(302, { ...hdrs, location: '/guide' });
      res.end();
      return;
    }

    if (p === '/api/shop') {
      const cur = (u.searchParams.get('currency') ?? 'usd').toLowerCase();
      if (cur === 'cny' && !faults.allowCnyShop) return reply(400, { error: 'unsupported currency' });
      return reply(200, { enabled: true, amounts: ['1', '10', '100', '500'], fiat: cur });
    }

    if (p === '/api/buy' && req.method === 'POST') {
      const raw = await readRaw();
      if (raw.tooLarge) {
        if (faults.buyInvalidLocksPool) pendingOrders++;
        return reply(413, { error: 'body too large' });
      }
      let body: any;
      try {
        body = JSON.parse(raw.text || '{}');
      } catch {
        if (faults.buyInvalidLocksPool) pendingOrders++;
        return reply(400, { error: 'bad JSON' });
      }
      if (String(body.currency ?? 'usd').toLowerCase() === 'cny') {
        if (faults.buyInvalidLocksPool) pendingOrders++;
        return reply(400, { error: 'unsupported currency' });
      }
      if (!['1', '10', '100', '500'].includes(String(body.money))) {
        if (faults.buyInvalidLocksPool) pendingOrders++;
        return reply(400, { error: 'invalid amount' });
      }
      if (!faults.buyNoRateLimit && openIds.length >= 3) {
        return reply(429, { error: 'Too many unpaid orders (3).' });
      }
      const id = `CKmock${++seq}`;
      openIds.push(id);
      orderStates.set(id, 'PENDING');
      pendingOrders++;
      return reply(200, { id });
    }

    const tokMatch = p.match(/^\/api\/order\/(\w+)\/token$/);
    if (tokMatch && req.method === 'POST') {
      await readRaw();
      const id = tokMatch[1];
      if (!orderStates.has(id)) return reply(404, { error: 'unknown order' });
      if (faults.cashuWedgeSettling) {
        orderStates.set(id, 'SETTLING');
        settlingOrders++;
      }
      return reply(400, { error: 'not a valid cashu token' });
    }

    const ordMatch = p.match(/^\/api\/order\/(\w+)$/);
    if (ordMatch) {
      const state = orderStates.get(ordMatch[1]);
      if (!state) return reply(404, { error: 'unknown order' });
      return reply(200, { id: ordMatch[1], state });
    }

    if (p === '/admin' || p === '/admin/withdraw') {
      const hasQuery = u.searchParams.has('key');
      const queryKey = u.searchParams.get('key');
      const hdrKey = String(req.headers['x-admin-key'] ?? '');
      if (faults.adminAllowQueryParam && queryKey === ADMIN_KEY) {
        return reply(200, { balance: 0, orders: [] });
      }
      if (hasQuery) return reply(403, 'forbidden', 'text/plain');
      if (faults.adminRejectValidHeader) return reply(403, 'forbidden', 'text/plain');
      if (hdrKey !== ADMIN_KEY) return reply(403, 'forbidden', 'text/plain');
      if (p === '/admin/withdraw') return reply(400, { error: 'balance is 0' });
      const orders = openIds.map((id) => ({ id, state: orderStates.get(id) ?? 'PENDING' }));
      return reply(200, { balance: 0, orders });
    }

    if (p === '/' || p === '/buy') {
      const extra = faults.homeInjectCjk ? ' 测试' : faults.homeInjectCny ? ' priced in CNY ¥10' : '';
      const ogImg = faults.homeBrokenOgImage ? 'https://sats4tokens.com/missing-og.png' : 'https://sats4tokens.com/og-card.png';
      const html = `<!doctype html><html lang="en"><head>
        <meta charset="utf-8">
        <title>Sats4Tokens — pay in USDC or sats</title>
        <meta name="description" content="No-KYC prepaid AI API keys from $1.">
        <meta property="og:type" content="website">
        <meta property="og:title" content="Sats4Tokens">
        <meta property="og:description" content="Pay from $1 in USDC, Lightning, or Cashu.">
        <meta property="og:url" content="https://sats4tokens.com/">
        <meta property="og:image" content="${ogImg}">
        <meta name="twitter:card" content="summary_large_image">
      </head><body><h1>Sats4Tokens${extra}</h1></body></html>`;
      return reply(200, html, 'text/html; charset=utf-8');
    }

    if (p === '/robots.txt') {
      if (faults.robots404) return reply(404, 'not found', 'text/plain');
      return reply(200, 'User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /pay/\nSitemap: https://sats4tokens.com/sitemap.xml\n', 'text/plain; charset=utf-8');
    }

    if (p === '/sitemap.xml') {
      const adminEntry = faults.sitemapLeakAdmin ? '<url><loc>https://sats4tokens.com/admin</loc></url>' : '';
      const xml = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://sats4tokens.com/</loc></url><url><loc>https://sats4tokens.com/buy</loc></url>${adminEntry}</urlset>`;
      return reply(200, xml, 'application/xml; charset=utf-8');
    }

    if (p === '/og-card.png') return reply(200, Buffer.alloc(256, 0x89), 'image/png');
    if (p === '/favicon.svg') {
      if (faults.favicon404) return reply(404, 'not found', 'text/plain');
      return reply(200, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'image/svg+xml; charset=utf-8');
    }
    if (p === '/mark.svg') return reply(200, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'image/svg+xml; charset=utf-8');
    if (p === '/style.css' || p === '/chat.css') return reply(200, 'body{margin:0}', 'text/css; charset=utf-8');

    return reply(404, 'not found', 'text/plain');
  };

  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  return {
    async start(): Promise<{ url: string; close: () => Promise<void> }> {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      return {
        url: `${tls ? 'https' : 'http'}://127.0.0.1:${port}`,
        close: () => new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        }),
      };
    },
  };
}

function generateLocalhostCert(): { dir: string; key: Buffer; cert: Buffer; certPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-10probe-tls-'));
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath,
    '-days', '1', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ], { stdio: 'ignore' });
  return { dir, key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath), certPath };
}

test('CLI usage: --help exits 0 and missing/invalid --base-url exits 2', async () => {
  const help = await runHarness(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /--base-url/);

  const missing = await runHarness([]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /--base-url/);

  const badScheme = await runHarness(['--base-url', 'ftp://127.0.0.1:8090']);
  assert.equal(badScheme.code, 2);
});

test('10-probe harness passes Probes #1-#9 (exit 0) against the REAL createGatewayServer()', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-10probe-real-'));
  try {
    const ledger = new Ledger(path.join(dir, 'ledger.json'));
    const app = await createGatewayServer({
      env: {
        EPAY_KEY: 'epay-synthetic-key-0123456789abcdef',
        ADMIN_KEY,
        FIAT: 'eur',
        DATA_DIR: dir,
        MAX_OPEN_NEW_KEYS: '3',
      },
      ledger,
      gateway: {
        mintUrl: 'https://mint.local.test',
        mintReady: true,
        balance: () => 0,
        watch: () => {},
        serial: (fn) => fn(),
        ensureQuote: async () => { throw new Error('unused'); },
        payWithToken: async () => { throw new Error('not a valid cashu token'); },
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
        freeToken: async () => ({ id: 1, key: 'sk-free' }),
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
      const res = await runHarness(['--base-url', url, '--admin-key', ADMIN_KEY, '--json']);
      assert.equal(res.code, 0, `expected exit 0, got ${res.code}:\n${res.stdout}\n${res.stderr}`);
      assert.equal(res.json?.ok, true);
      assert.equal(res.json?.passed, 9);
      assert.equal(res.json?.failed, 0);
      assert.equal(res.json?.skipped, 1);
      assert.equal(res.stdout.includes(ADMIN_KEY), false, 'admin key must never be printed in output');
      assert.equal(res.stderr.includes(ADMIN_KEY), false, 'admin key must never be printed in stderr');
    } finally {
      await app.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('10-probe harness passes all 9 HTTP probes (text + JSON) and all 10 HTTPS --strict-live probes', async () => {
  const httpSrv = await createMockTarget().start();
  try {
    const textRes = await runHarness(['--base-url', httpSrv.url, '--admin-key', ADMIN_KEY]);
    assert.equal(textRes.code, 0, textRes.stdout + textRes.stderr);
    assert.match(textRes.stdout, /LAUNCH_GATE_PASS/);
    assert.equal(textRes.stdout.includes(ADMIN_KEY), false);

    const jsonRes = await runHarness(['--base-url', httpSrv.url, '--admin-key', ADMIN_KEY, '--json']);
    assert.equal(jsonRes.code, 0);
    assert.equal(jsonRes.json?.passed, 9);
    assert.equal(jsonRes.json?.skipped, 1);
    assert.equal(jsonRes.json?.failed, 0);
  } finally {
    await httpSrv.close();
  }

  const tls = generateLocalhostCert();
  const httpsSrv = await createMockTarget({}, { key: tls.key, cert: tls.cert }).start();
  try {
    const strictRes = await runHarness(
      ['--base-url', httpsSrv.url, '--admin-key', ADMIN_KEY, '--strict-live', '--json'],
      { NODE_EXTRA_CA_CERTS: tls.certPath },
    );
    assert.equal(strictRes.code, 0, strictRes.stdout + strictRes.stderr);
    assert.equal(strictRes.json?.ok, true);
    assert.equal(strictRes.json?.passed, 10);
    assert.equal(strictRes.json?.failed, 0);
    assert.equal(strictRes.json?.skipped, 0);
  } finally {
    await httpsSrv.close();
    fs.rmSync(tls.dir, { recursive: true, force: true });
  }
});

test('every single probe (#1..#10) catches its deliberate injected failure and exits non-zero', async () => {
  const httpCases: Array<{ probeId: number; label: string; faults: MockFaults; extraArgs?: string[] }> = [
    { probeId: 1, label: 'healthz non-ok status', faults: { healthzBad: true } },
    { probeId: 2, label: 'missing CSP header on /buy', faults: { dropCspOnBuy: true } },
    { probeId: 3, label: '/guide/zh returns 200 instead of 302', faults: { guideZhStatus200: true } },
    { probeId: 4, label: '/api/shop?currency=cny returns 200', faults: { allowCnyShop: true } },
    { probeId: 5, label: '/api/buy accepts oversized payload', faults: { buyAcceptOversized: true } },
    { probeId: 5, label: '/api/buy never enforces 429 burst cap', faults: { buyNoRateLimit: true } },
    { probeId: 5, label: 'rejected /api/buy locks pending pool', faults: { buyInvalidLocksPool: true } },
    { probeId: 6, label: '/admin accepts ?key= query param', faults: { adminAllowQueryParam: true } },
    { probeId: 6, label: '/admin rejects valid x-admin-key header', faults: { adminRejectValidHeader: true } },
    { probeId: 7, label: 'malformed Cashu proof wedges SETTLING', faults: { cashuWedgeSettling: true } },
    { probeId: 8, label: 'homepage contains CJK characters', faults: { homeInjectCjk: true } },
    { probeId: 8, label: 'homepage contains CNY / yen symbol', faults: { homeInjectCny: true } },
    { probeId: 8, label: 'homepage og:image returns 404', faults: { homeBrokenOgImage: true } },
    { probeId: 9, label: '/robots.txt returns 404', faults: { robots404: true } },
    { probeId: 9, label: '/sitemap.xml leaks /admin', faults: { sitemapLeakAdmin: true } },
    { probeId: 9, label: '/favicon.svg returns 404', faults: { favicon404: true } },
    { probeId: 10, label: '--strict-live rejects plain http://', faults: {}, extraArgs: ['--strict-live'] },
  ];

  for (const c of httpCases) {
    const srv = await createMockTarget(c.faults).start();
    try {
      const res = await runHarness([
        '--base-url', srv.url, '--admin-key', ADMIN_KEY, '--json', ...(c.extraArgs ?? []),
      ]);
      assert.equal(res.code, 1, `expected exit 1 for [${c.label}], got ${res.code}`);
      assert.equal(res.json?.ok, false, `expected ok=false for [${c.label}]`);
      const probe = res.json?.probes?.find((p: any) => p.id === c.probeId);
      assert.equal(probe?.status, 'fail', `expected probe #${c.probeId} fail for [${c.label}], got ${JSON.stringify(probe)}`);
    } finally {
      await srv.close();
    }
  }

  // Probe 10 TLS/HSTS faults over HTTPS: missing HSTS and weak max-age HSTS.
  const tls = generateLocalhostCert();
  try {
    for (const [label, hstsHeader] of [
      ['missing HSTS header', null],
      ['weak HSTS max-age=60', 'max-age=60'],
    ] as Array<[string, string | null]>) {
      const srv = await createMockTarget({ hstsHeader }, { key: tls.key, cert: tls.cert }).start();
      try {
        const res = await runHarness(
          ['--base-url', srv.url, '--admin-key', ADMIN_KEY, '--strict-live', '--json'],
          { NODE_EXTRA_CA_CERTS: tls.certPath },
        );
        assert.equal(res.code, 1, `expected exit 1 for [${label}]`);
        const p10 = res.json?.probes?.find((p: any) => p.id === 10);
        assert.equal(p10?.status, 'fail', `expected probe #10 fail for [${label}]`);
      } finally {
        await srv.close();
      }
    }
  } finally {
    fs.rmSync(tls.dir, { recursive: true, force: true });
  }
});
