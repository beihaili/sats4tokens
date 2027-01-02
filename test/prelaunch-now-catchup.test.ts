import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { CHECKED, compare } from '../src/compare.ts';
import { Funnel } from '../src/funnel.ts';
import { createGatewayServer } from '../src/gateway-server.ts';
import { loadCanonicalCatalog } from '../src/catalog.ts';
import { DISABLED_INTERVALS, stubGateway, stubShop } from './helpers.ts';
import * as errorDoctor from '../web/error-doctor.js';

const { redactSecrets, diagnoseError } = errorDoctor;

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const readRepo = (...parts: string[]) => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8');

function extractJsonLdBlocks(html: string): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  for (const m of html.matchAll(/<script\s+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    blocks.push(JSON.parse(m[1]) as Record<string, unknown>);
  }
  return blocks;
}

function makeMemoryStorage(): {
  getItem: (k: string) => string | null;
  setItem: (k: string, v: string) => void;
  removeItem: (k: string) => void;
  dump: () => Record<string, string>;
} {
  const map = new Map<string, string>();
  return {
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    dump: () => Object.fromEntries(map.entries()),
  };
}

function runRefScript(opts: {
  pathname: string;
  search?: string;
  localStorage: ReturnType<typeof makeMemoryStorage>;
  sessionStorage: ReturnType<typeof makeMemoryStorage>;
  hits: Array<Record<string, unknown>>;
}) {
  const src = readRepo('web', 'ref.js');
  const win: Record<string, unknown> = {};
  const ctx = {
    window: win,
    location: { pathname: opts.pathname, search: opts.search ?? '' },
    URLSearchParams,
    localStorage: opts.localStorage,
    sessionStorage: opts.sessionStorage,
    fetch: (url: string, init?: { body?: string }) => {
      if (url === '/api/hit' && init?.body) {
        opts.hits.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return Promise.resolve({ ok: true, status: 204 });
    },
  };
  vm.runInNewContext(src, ctx);
  return win as { s4tRef: () => string; s4tTrackSetupCopy: () => boolean };
}

test('compare.ts freshness: CHECKED is 2027-01-01 (<=7 days old) and canonical EU models yield minOff >= 50%', () => {
  assert.equal(CHECKED, '2027-01-01');
  const checkedMs = Date.parse(`${CHECKED}T00:00:00Z`);
  const refNowMs = Date.parse('2027-01-01T12:00:00Z');
  assert.ok(Number.isFinite(checkedMs));
  const ageDays = (refNowMs - checkedMs) / 86_400_000;
  assert.ok(ageDays >= 0 && ageDays <= 7, `expected CHECKED age <= 7 days, got ${ageDays}`);

  const catalog = loadCanonicalCatalog();
  const sampleModels = catalog.models
    .filter((m) => ['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5', 'gpt-6.1-sol'].includes(m.model))
    .map((m) => ({
      model: m.model,
      vendor: m.vendor,
      input: (m.inputUnitsPer1M ?? 0) * catalog.eurPerUnit,
      output: (m.outputUnitsPer1M ?? 0) * catalog.eurPerUnit,
      fastTier: m.fastTier,
      endpoints: [...m.endpoints],
    }));
  const cmp = compare(sampleModels, catalog.defaultUsdPerEur);
  assert.equal(cmp.checked, '2027-01-01');
  assert.equal(cmp.rows.length, 4);
  assert.ok(cmp.minOff >= 50, `expected minOff >= 50%, got ${cmp.minOff}%`);
});

test('Funnel + HTTP POST /api/hit: setup_copied increments setupCopies without inflating views/visitors and loads legacy funnel.json', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-catchup-funnel-'));
  const funnelPath = path.join(dir, 'funnel.json');
  const DAY = Date.parse('2027-01-01T10:00:00Z');

  try {
    fs.writeFileSync(
      funnelPath,
      JSON.stringify({ days: { '2027-01-01': { hn: { views: 12, visitors: 9 } } } }),
      'utf8',
    );
    const f = new Funnel(funnelPath);
    const before = f.report([], 7, DAY);
    assert.deepEqual(before, [
      { day: '2027-01-01', ref: 'hn', views: 12, visitors: 9, setupCopies: 0, orders: 0, paid: 0, money: 0 },
    ]);

    f.setupCopy('HN', DAY);
    f.setupCopy('hn', DAY);
    f.setupCopy('__proto__', DAY);
    f.flush(DAY);

    const reloaded = new Funnel(funnelPath).report([], 7, DAY);
    const hnRow = reloaded.find((r) => r.ref === 'hn')!;
    const otherRow = reloaded.find((r) => r.ref === 'other')!;
    assert.equal(hnRow.views, 12);
    assert.equal(hnRow.visitors, 9);
    assert.equal(hnRow.setupCopies, 2);
    assert.equal(otherRow.views, 0);
    assert.equal(otherRow.visitors, 0);
    assert.equal(otherRow.setupCopies, 1);

    const adminKey = 'adm-catchup-test-0123456789abcdef';
    const srvDir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-catchup-srv-'));
    const srv = await createGatewayServer({
      env: { EPAY_KEY: 'epay-catchup-test-0123456789', ADMIN_KEY: adminKey, DATA_DIR: srvDir, FIAT: 'eur', BTC_PRICE: '100000' },
      gateway: stubGateway(),
      shop: stubShop(),
      intervals: DISABLED_INTERVALS,
      closeGraceMs: 25,
    });
    const { url } = await srv.listen(0, '127.0.0.1');
    try {
      const r1 = await fetch(`${url}/api/hit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0' },
        body: JSON.stringify({ ref: 'showhn', first: true, event: 'view' }),
      });
      assert.equal(r1.status, 204);

      const r2 = await fetch(`${url}/api/hit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0' },
        body: JSON.stringify({ ref: 'showhn', event: 'setup_copied' }),
      });
      assert.equal(r2.status, 204);

      const r3 = await fetch(`${url}/api/hit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0' },
        body: JSON.stringify({ ref: 'showhn', page: 'claim', event: 'setup_copied' }),
      });
      assert.equal(r3.status, 204);

      const botHit = await fetch(`${url}/api/hit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'Googlebot/2.1' },
        body: JSON.stringify({ ref: 'showhn', event: 'setup_copied' }),
      });
      assert.equal(botHit.status, 204);

      const adminRes = await fetch(`${url}/admin`, { headers: { 'x-admin-key': adminKey } });
      assert.equal(adminRes.status, 200);
      const adminJson = (await adminRes.json()) as {
        funnel: Array<{ ref: string; views: number; visitors: number; setupCopies: number }>;
      };
      const showhn = adminJson.funnel.find((r) => r.ref === 'showhn');
      const proofShowhn = adminJson.funnel.find((r) => r.ref === 'proof-showhn');
      assert.ok(showhn, 'expected showhn row in /admin funnel');
      assert.equal(showhn.views, 1);
      assert.equal(showhn.visitors, 1);
      assert.equal(showhn.setupCopies, 1);
      assert.ok(proofShowhn, 'expected proof-showhn row in /admin funnel');
      assert.equal(proofShowhn.views, 0);
      assert.equal(proofShowhn.setupCopies, 1);
    } finally {
      await srv.close();
      fs.rmSync(srvDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('All 9 public routes + /ref.js + /error-doctor.js serve HTTP 200 and ref.js deduplicates cross-page views', async () => {
  const srvDir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-catchup-routes-'));
  const srv = await createGatewayServer({
    env: { EPAY_KEY: 'epay-routes-test-0123456789', ADMIN_KEY: 'adm-routes-0123456789', DATA_DIR: srvDir, PUBLIC_URL: 'https://sats4tokens.com' },
    gateway: stubGateway(),
    shop: stubShop(),
    intervals: DISABLED_INTERVALS,
    closeGraceMs: 25,
  });
  const { url } = await srv.listen(0, '127.0.0.1');

  try {
    const publicRoutes = [
      '/',
      '/buy',
      '/claim',
      '/claude-code-bitcoin',
      '/pricing',
      '/calculator',
      '/playground',
      '/guide',
      '/network',
    ];
    for (const route of publicRoutes) {
      const res = await fetch(`${url}${route}`);
      assert.equal(res.status, 200, `GET ${route} expected 200`);
      const html = await res.text();
      assert.match(html, /<script\s+src="\/ref\.js\?v=20270101"\s+defer><\/script>/, `${route} must include deferred /ref.js`);
    }

    for (const jsAsset of ['/ref.js?v=20270101', '/error-doctor.js?v=20270101']) {
      const res = await fetch(`${url}${jsAsset}`);
      assert.equal(res.status, 200, `GET ${jsAsset} expected 200`);
      assert.match(res.headers.get('content-type') || '', /^text\/javascript/i);
    }

    const ls = makeMemoryStorage();
    const ss = makeMemoryStorage();
    const hits: Array<Record<string, unknown>> = [];

    const firstPage = runRefScript({ pathname: '/guide', search: '?ref=Reddit_CC', localStorage: ls, sessionStorage: ss, hits });
    assert.equal(firstPage.s4tRef(), 'reddit_cc');
    assert.equal(ls.getItem('s4t-ref'), 'reddit_cc');
    assert.equal(hits.length, 1);
    assert.deepEqual(hits[0], { ref: 'reddit_cc', first: true, event: 'view' });

    const secondPage = runRefScript({ pathname: '/buy', search: '', localStorage: ls, sessionStorage: ss, hits });
    assert.equal(secondPage.s4tRef(), 'reddit_cc');
    assert.equal(hits.length, 1, 'internal navigation to /buy must not emit duplicate view hit');

    assert.equal(secondPage.s4tTrackSetupCopy(), true);
    assert.equal(secondPage.s4tTrackSetupCopy(), false);
    assert.equal(hits.length, 2);
    assert.deepEqual(hits[1], { ref: 'reddit_cc', event: 'setup_copied' });

    const claimPage = runRefScript({ pathname: '/claim', search: '', localStorage: ls, sessionStorage: ss, hits });
    assert.equal(claimPage.s4tRef(), 'reddit_cc');
    assert.equal(hits.length, 3);
    assert.deepEqual(hits[2], { ref: 'reddit_cc', first: true, event: 'view', page: 'claim' });

    const payPage = runRefScript({ pathname: '/pay/CKord1234', search: '', localStorage: ls, sessionStorage: ss, hits });
    assert.equal(hits.length, 3, '/pay/ must not inflate funnel views');
    assert.equal(payPage.s4tTrackSetupCopy(), true);
    assert.equal(hits.length, 4);
    assert.deepEqual(hits[3], { ref: 'reddit_cc', event: 'setup_copied' });

    const lsBad = makeMemoryStorage();
    const ssBad = makeMemoryStorage();
    const badHits: Array<Record<string, unknown>> = [];
    const badWin = runRefScript({ pathname: '/buy', search: '?ref=__proto__', localStorage: lsBad, sessionStorage: ssBad, hits: badHits });
    assert.equal(badWin.s4tRef(), 'other');
    assert.equal(lsBad.getItem('s4t-ref'), 'other');

    const lsLong = makeMemoryStorage();
    const ssLong = makeMemoryStorage();
    const longWin = runRefScript({ pathname: '/buy', search: '?ref=' + 'a'.repeat(25), localStorage: lsLong, sessionStorage: ssLong, hits: [] });
    assert.equal(longWin.s4tRef(), 'other');
  } finally {
    await srv.close();
    fs.rmSync(srvDir, { recursive: true, force: true });
  }
});

test('error-doctor.js diagnoses 16 real/synthetic fixtures across all 8 signatures + unknown with 100% secret redaction and 0 network calls', () => {
  let networkCalls = 0;
  const origFetch = globalThis.fetch;
  const origXhr = (globalThis as Record<string, unknown>).XMLHttpRequest;
  const origNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  globalThis.fetch = (() => {
    networkCalls++;
    throw new Error('error-doctor must never call fetch');
  }) as typeof fetch;
  (globalThis as Record<string, unknown>).XMLHttpRequest = function () {
    networkCalls++;
    throw new Error('error-doctor must never construct XMLHttpRequest');
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      sendBeacon: () => {
        networkCalls++;
        throw new Error('error-doctor must never call sendBeacon');
      },
    },
  });

  try {
    const secrets = [
      'sk-secretKeyAlpha987654321',
      'sk-ant-api03-verySecretTokenXYZ',
      'eyJhbGciOiJIUzI1NiJ9.secretPayload.sig123',
      'cashuAeyJ0b2tlbiI6W3sicHJvb2ZzIjpbXX1dfQ',
      'cashuBo2F0b2tlbl9zZWNyZXRfcHJvb2Y',
      'nostr+walletconnect://0123456789abcdef?relay=wss://relay.example&secret=topsecret99',
      '/pay/CKorderSecret9988',
      'CKorderSecret9988',
      'CKbare9981',
    ];

    const fixtures: Array<{ name: string; input: string; expectedId: string; expectedRedactions: number }> = [
      {
        name: '401 double /v1/v1 path with sk key',
        input: `POST https://sats4tokens.com/v1/v1/messages 401 Unauthorized (x-api-key: ${secrets[0]})`,
        expectedId: 'auth-double-v1',
        expectedRedactions: 1,
      },
      {
        name: '401 invalid_api_key with Bearer token',
        input: `Error 401: {"error":{"type":"authentication_error","message":"invalid_api_key"}} Authorization: Bearer ${secrets[2]}`,
        expectedId: 'auth-double-v1',
        expectedRedactions: 1,
      },
      {
        name: '403 max_output_tokens reservation exceeded',
        input: `HTTP 403 Forbidden: max_output_tokens=64000 exceeds remaining key quota for ${secrets[1]}`,
        expectedId: 'max-output-tokens',
        expectedRedactions: 1,
      },
      {
        name: '403 insufficient_user_quota pre-consume',
        input: `403 {"error":{"code":"insufficient_user_quota","message":"user quota is not enough to pre-consume"}} receipt https://sats4tokens.com${secrets[6]}`,
        expectedId: 'max-output-tokens',
        expectedRedactions: 1,
      },
      {
        name: '403 gpt-6-astra Codex CLI only',
        input: `HTTP 403: model gpt-6-astra only accepts official Codex CLI client (key ${secrets[0]})`,
        expectedId: 'codex-only-model',
        expectedRedactions: 1,
      },
      {
        name: '403 Claude Code only client_not_allowed',
        input: `403 client_not_allowed: claude-opus-4-8 is Claude Code only`,
        expectedId: 'codex-only-model',
        expectedRedactions: 0,
      },
      {
        name: '404 /responses missing /v1',
        input: `404 Not Found: POST https://sats4tokens.com/responses (order ${secrets[8]})`,
        expectedId: 'responses-endpoint-404',
        expectedRedactions: 1,
      },
      {
        name: 'Codex stream closed before response.completed',
        input: `Codex error: stream closed before response.completed while using ${secrets[5]}`,
        expectedId: 'responses-endpoint-404',
        expectedRedactions: 1,
      },
      {
        name: '413 Request Entity Too Large > 32 MB',
        input: `HTTP 413 Request Entity Too Large: body exceeds 32 MB limit after pasting screenshots`,
        expectedId: 'payload-too-large-413',
        expectedRedactions: 0,
      },
      {
        name: 'context_length_exceeded prompt too long',
        input: `400 {"error":{"code":"context_length_exceeded","message":"prompt is too long: 245000 tokens > 200000 maximum"}}`,
        expectedId: 'payload-too-large-413',
        expectedRedactions: 0,
      },
      {
        name: '429 Too Many Requests rate_limit_exceeded',
        input: `HTTP 429 Too Many Requests: rate_limit_exceeded on upstream channel (token ${secrets[3]})`,
        expectedId: 'rate-limit-or-quota-429',
        expectedRedactions: 1,
      },
      {
        name: 'insufficient_quota balance exhausted',
        input: `{"error":{"type":"insufficient_quota","message":"key balance is exhausted"}} cashu=${secrets[4]}`,
        expectedId: 'rate-limit-or-quota-429',
        expectedRedactions: 1,
      },
      {
        name: '524 Cloudflare timeout on reasoning turn',
        input: `HTTP 524 Gateway Timeout: upstream request timed out after 100s`,
        expectedId: 'upstream-timeout-5xx',
        expectedRedactions: 0,
      },
      {
        name: '502 Bad Gateway / stream interrupted',
        input: `502 Bad Gateway: ECONNRESET stream interrupted mid-response`,
        expectedId: 'upstream-timeout-5xx',
        expectedRedactions: 0,
      },
      {
        name: 'image_url unsupported on text-only model',
        input: `400 Bad Request: image_url content blocks are not supported by model deepseek-flash`,
        expectedId: 'vision-unsupported',
        expectedRedactions: 0,
      },
      {
        name: 'multimodal vision does not support image input',
        input: `Error: selected model does not support vision or image inputs`,
        expectedId: 'vision-unsupported',
        expectedRedactions: 0,
      },
    ];

    assert.equal(fixtures.length, 16);

    for (const fx of fixtures) {
      const res = diagnoseError(fx.input);
      assert.equal(res.matched, true, `fixture "${fx.name}" should match`);
      assert.equal(res.id, fx.expectedId, `fixture "${fx.name}" matched ${res.id} instead of ${fx.expectedId}`);
      assert.ok(res.steps.length >= 2, `fixture "${fx.name}" must give actionable fix steps`);
      assert.ok(res.redactedCount >= fx.expectedRedactions, `fixture "${fx.name}" expected >=${fx.expectedRedactions} redactions`);

      const combinedOutput = JSON.stringify(res);
      for (const secret of secrets) {
        assert.equal(combinedOutput.includes(secret), false, `fixture "${fx.name}" leaked secret ${secret}`);
      }
    }

    const unknownInput = `MysteryError: weird flux capacitor fault with ${secrets.join(' ')}`;
    const unknownRes = diagnoseError(unknownInput);
    assert.equal(unknownRes.matched, false);
    assert.equal(unknownRes.id, 'unknown');
    assert.ok(unknownRes.redactedCount >= 7);
    for (const secret of secrets) {
      assert.equal(unknownRes.sanitized.includes(secret), false, `redactSecrets leaked ${secret}`);
      assert.equal(redactSecrets(unknownInput).includes(secret), false, `direct redactSecrets leaked ${secret}`);
    }

    assert.equal(networkCalls, 0, 'error-doctor must perform zero network requests');
  } finally {
    globalThis.fetch = origFetch;
    if (origXhr === undefined) delete (globalThis as Record<string, unknown>).XMLHttpRequest;
    else (globalThis as Record<string, unknown>).XMLHttpRequest = origXhr;
    if (origNavigator) Object.defineProperty(globalThis, 'navigator', origNavigator);
  }
});

test('Copy hygiene, JSON-LD, prompt-cache trust strip, key drawer, arcade placement, presence hiding, and interview banners', async () => {
  const srvDir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-catchup-copy-'));
  const srv = await createGatewayServer({
    env: { EPAY_KEY: 'epay-copy-test-0123456789', ADMIN_KEY: 'adm-copy-0123456789', DATA_DIR: srvDir, PUBLIC_URL: 'https://sats4tokens.com' },
    gateway: stubGateway(),
    shop: stubShop(),
    intervals: DISABLED_INTERVALS,
    closeGraceMs: 25,
  });
  const { url } = await srv.listen(0, '127.0.0.1');

  try {
    const webDir = path.join(REPO_ROOT, 'web');
    for (const ent of fs.readdirSync(webDir)) {
      if (!/\.(?:html|js|css|txt)$/.test(ent)) continue;
      const body = fs.readFileSync(path.join(webDir, ent), 'utf8');
      assert.equal(/minimax[\s-]*m3/i.test(body), false, `web/${ent} must not reference absent MiniMax M3`);
      assert.equal(body.includes('PingFang SC'), false, `web/${ent} must not reference PingFang SC`);
    }

    const [chatHtml, buyHtml, guideHtml, pricingHtml, checkoutHtml, claimHtml, playgroundHtml] = await Promise.all([
      fetch(`${url}/`).then((r) => r.text()),
      fetch(`${url}/buy`).then((r) => r.text()),
      fetch(`${url}/guide`).then((r) => r.text()),
      fetch(`${url}/pricing`).then((r) => r.text()),
      fetch(`${url}/pay/CKdemo0001`).then((r) => r.text()),
      fetch(`${url}/claim`).then((r) => r.text()),
      fetch(`${url}/playground`).then((r) => r.text()),
    ]);

    assert.match(chatHtml, /Coding Agents \(Claude Code &amp; Codex\)/);
    assert.match(chatHtml, /href="\/buy"/);
    assert.match(chatHtml, /href="\/buy#verify-cache"/);

    const s4Idx = buyHtml.indexOf('id="s4"');
    const arcadeIdx = buyHtml.indexOf('id="arcade-drawer"');
    assert.ok(s4Idx > 0 && arcadeIdx > s4Idx, '/buy must place #arcade-drawer below Step 4 (#s4)');
    assert.match(buyHtml, /id="hero-presence-wrap"[^>]*\bhidden\b/);
    assert.match(buyHtml, /id="s4t-presence-pill"[^>]*\bhidden\b/);
    const arcadeJs = readRepo('web', 'arcade.js');
    assert.match(arcadeJs, /const\s+MIN_VISIBLE_PRESENCE\s*=\s*3\b/, 'arcade.js must define MIN_VISIBLE_PRESENCE = 3');
    assert.match(arcadeJs, /presenceCount\s*>=\s*MIN_VISIBLE_PRESENCE\b/, 'arcade.js must hide presence when onlineCount < MIN_VISIBLE_PRESENCE');

    const auditCmd = 'npx prompt-cache-audit@0.3.0 --probe --strict';
    assert.ok(buyHtml.includes(auditCmd), '/buy must include prompt-cache-audit trust strip');
    assert.ok(guideHtml.includes(auditCmd), '/guide must include prompt-cache-audit trust strip');

    for (const [label, html] of [['/buy', buyHtml], ['/pricing', pricingHtml]] as const) {
      const blocks = extractJsonLdBlocks(html);
      assert.ok(blocks.length >= 1, `${label} must include application/ld+json`);
      const graph = blocks.flatMap((b) => (Array.isArray(b['@graph']) ? (b['@graph'] as Array<Record<string, unknown>>) : [b]));
      const types = new Set(graph.map((n) => n['@type']));
      assert.ok(types.has('SoftwareApplication'), `${label} JSON-LD must include SoftwareApplication`);
      assert.ok(types.has('FAQPage'), `${label} JSON-LD must include FAQPage`);
    }

    assert.equal(/x402/i.test(playgroundHtml), false, '/playground must not claim unshipped x402');
    assert.match(guideHtml, /x402[\s\S]{0,120}planned/i, '/guide must state x402 is planned / not yet live');
    const clientsMd = readRepo('docs', 'clients.md');
    assert.match(clientsMd, /x402[\s\S]{0,160}planned/i, 'docs/clients.md must state x402 is planned / not yet live');

    assert.ok(buyHtml.includes('id="existing-key-drawer"'), '/buy must include #existing-key-drawer');
    assert.ok(guideHtml.includes('id="existing-key-drawer"'), '/guide must include #existing-key-drawer');
    assert.ok(guideHtml.includes('id="error-doctor-root"'), '/guide must include #error-doctor-root');
    assert.ok(checkoutHtml.includes('id="checkout-error-doctor-root"'), '/pay/:id must include #checkout-error-doctor-root');

    for (const [label, html] of [['/pay/:id', checkoutHtml], ['/claim', claimHtml]] as const) {
      assert.match(html, /\$2/, `${label} must mention $2 feedback credit`);
      assert.match(html, /@sats4tokens/, `${label} must link @sats4tokens`);
      assert.match(html, /Never share your\s*<code>\/pay\/<\/code>\s*URL or API key/i, `${label} must warn never to share /pay/ URL or API key`);
    }

    const pkg = JSON.parse(readRepo('package.json')) as { dependencies?: Record<string, string> };
    assert.equal(Object.keys(pkg.dependencies ?? {}).length, 5, 'runtime npm dependencies must remain 5');
  } finally {
    await srv.close();
    fs.rmSync(srvDir, { recursive: true, force: true });
  }
});
