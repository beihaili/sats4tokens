// Unit, HTTP integration, and homepage showcase contract tests for live presence (/api/presence)
// and the interactive Sats-to-Tokens hero showcase (web/arcade.js, web/index.html).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  PresenceStore,
  PRESENCE_TTL_MS,
  sanitizeVisitorId,
  sanitizeStation,
  peerKeyForId,
  isAllowedPresenceOrigin,
} from '../src/presence.ts';
import { createGatewayServer } from '../src/gateway-server.ts';
import { DISABLED_INTERVALS, stubGateway, stubShop } from './helpers.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

test('sanitizeVisitorId and sanitizeStation validate inputs strictly', () => {
  assert.equal(sanitizeVisitorId('s4t_abcdef123456'), 's4t_abcdef123456');
  assert.equal(sanitizeVisitorId('  valid-id_01  '), 'valid-id_01');
  assert.equal(sanitizeVisitorId('short'), null);
  assert.equal(sanitizeVisitorId('a'.repeat(41)), null);
  assert.equal(sanitizeVisitorId('bad id with space'), null);
  assert.equal(sanitizeVisitorId('bad<script>id'), null);
  assert.equal(sanitizeVisitorId(12345678), null);

  assert.equal(sanitizeStation(0), 0);
  assert.equal(sanitizeStation('3'), 3);
  assert.equal(sanitizeStation('claude'), 0);
  assert.equal(sanitizeStation('Anthropic'), 0);
  assert.equal(sanitizeStation('openai'), 1);
  assert.equal(sanitizeStation('GPT'), 1);
  assert.equal(sanitizeStation('gemini'), 2);
  assert.equal(sanitizeStation('Google'), 2);
  assert.equal(sanitizeStation('deepseek'), 3);
  assert.equal(sanitizeStation(-1), -1);
  assert.equal(sanitizeStation(4), -1);
  assert.equal(sanitizeStation('unknown'), -1);
  assert.equal(sanitizeStation(null), -1);
});

test('PresenceStore tracks real visitors without fake counts, expires after TTL, and bounds maxEntries', () => {
  const store = new PresenceStore({ ttlMs: PRESENCE_TTL_MS, maxEntries: 3, maxVisiblePeers: 2 });
  const t0 = 1_700_000_000_000;

  assert.deepEqual(store.snapshot(null, t0), { onlineCount: 0, visitors: [], ttlMs: PRESENCE_TTL_MS });

  const s1 = store.touch({ id: 'visitor_alpha_001', station: 'claude', now: t0 });
  assert.equal(s1.onlineCount, 1);
  assert.equal(s1.visitors.length, 1);
  assert.equal(s1.visitors[0].self, true);
  assert.equal(s1.visitors[0].key, 'self');
  assert.equal(s1.visitors[0].station, 0);

  const s2 = store.touch({ id: 'visitor_beta_0002', station: 'openai', now: t0 + 1_000 });
  assert.equal(s2.onlineCount, 2);
  assert.equal(s2.visitors.length, 2);
  const peer = s2.visitors.find((v) => !v.self)!;
  assert.equal(peer.key, peerKeyForId('visitor_alpha_001'));
  assert.ok(peer.key.startsWith('p_'));
  assert.equal(JSON.stringify(s2).includes('visitor_alpha_001'), false);
  assert.equal(JSON.stringify(s2).includes('visitor_beta_0002'), false);

  store.touch({ id: 'visitor_gamma_003', station: 'gemini', now: t0 + 2_000 });
  const s4 = store.touch({ id: 'visitor_delta_004', station: 'deepseek', now: t0 + 3_000 });
  // maxEntries = 3 evicted oldest (alpha); maxVisiblePeers = 2 keeps self + 2 peers
  assert.equal(s4.onlineCount, 3);
  assert.equal(s4.visitors.length, 3);
  assert.equal(store.size(t0 + 3_000), 3);

  // leaving removes the visitor immediately
  const left = store.touch({ id: 'visitor_delta_004', leaving: true, now: t0 + 4_000 });
  assert.equal(left.onlineCount, 2);

  // TTL expiry drops inactive visitors cleanly
  assert.equal(store.size(t0 + 1_000 + PRESENCE_TTL_MS), 1); // beta expired, gamma still alive
  assert.equal(store.size(t0 + 2_000 + PRESENCE_TTL_MS), 0); // all expired
});

test('isAllowedPresenceOrigin enforces strict same-origin and rejects cross-site requests', () => {
  assert.equal(isAllowedPresenceOrigin({ host: 'sats4tokens.example', origin: 'https://sats4tokens.example' }), true);
  assert.equal(
    isAllowedPresenceOrigin({
      host: '127.0.0.1:8090',
      'x-forwarded-host': 'sats4tokens.example',
      origin: 'https://sats4tokens.example',
    }),
    true,
  );
  assert.equal(isAllowedPresenceOrigin({ host: 'sats4tokens.example', origin: 'https://evil.example' }), false);
  assert.equal(isAllowedPresenceOrigin({ host: 'sats4tokens.example', 'sec-fetch-site': 'cross-site' }), false);
  assert.equal(isAllowedPresenceOrigin({ host: 'sats4tokens.example', origin: 'not-a-url' }), false);
  assert.equal(isAllowedPresenceOrigin({ host: 'sats4tokens.example', referer: 'https://evil.example/page' }), false);
  assert.equal(isAllowedPresenceOrigin({ host: '127.0.0.1:8090' }), true);
});

test('GET/POST /api/presence serves live multi-tab presence with strict origin, bounds, and zero PII', async () => {
  const dir = mkdtempSync(joinPath(tmpdir(), 's4t-presence-'));
  const app = await createGatewayServer({
    env: { EPAY_KEY: 'synthetic', DATA_DIR: dir, FIAT: 'eur', BTC_PRICE: '100000' },
    gateway: stubGateway(),
    shop: stubShop(),
    intervals: DISABLED_INTERVALS,
  });
  const { url: base } = await app.listen(0, '127.0.0.1');

  try {
    const empty = await fetch(base + '/api/presence');
    assert.equal(empty.status, 200);
    assert.equal(empty.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await empty.json(), { ok: true, onlineCount: 0, visitors: [], ttlMs: PRESENCE_TTL_MS });

    const tab1 = await fetch(base + '/api/presence', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ id: 'tab_one_session_01', station: 0 }),
    });
    assert.equal(tab1.status, 200);
    const body1 = (await tab1.json()) as { ok: boolean; onlineCount: number; visitors: Array<{ key: string; self: boolean; station: number }> };
    assert.equal(body1.ok, true);
    assert.equal(body1.onlineCount, 1);
    assert.equal(body1.visitors[0].self, true);
    assert.equal(body1.visitors[0].key, 'self');

    const tab2 = await fetch(base + '/api/presence', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ id: 'tab_two_session_02', station: 'deepseek' }),
    });
    assert.equal(tab2.status, 200);
    const raw2 = await tab2.text();
    assert.equal(raw2.includes('tab_one_session_01'), false, 'peer raw visitor id must never leak');
    assert.equal(raw2.includes('tab_two_session_02'), false, 'self raw visitor id must never leak');
    const body2 = JSON.parse(raw2) as { ok: boolean; onlineCount: number; visitors: Array<{ key: string; self: boolean; station: number }> };
    assert.equal(body2.onlineCount, 2);
    assert.equal(body2.visitors.length, 2);
    assert.equal(body2.visitors[0].station, 3);

    const leave2 = await fetch(base + '/api/presence', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ id: 'tab_two_session_02', leaving: true }),
    });
    assert.equal(leave2.status, 200);
    assert.equal(((await leave2.json()) as { onlineCount: number }).onlineCount, 1);

    const crossOrigin = await fetch(base + '/api/presence', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ id: 'tab_evil_session_3', station: 1 }),
    });
    assert.equal(crossOrigin.status, 403);

    const crossSite = await fetch(base + '/api/presence', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
      body: JSON.stringify({ id: 'tab_evil_session_4', station: 1 }),
    });
    assert.equal(crossSite.status, 403);

    for (const badBody of ['{broken', 'null', '[]', JSON.stringify({ id: 'bad' })]) {
      const bad = await fetch(base + '/api/presence', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: base },
        body: badBody,
      });
      assert.equal(bad.status, 400, `expected 400 for ${badBody}`);
    }

    const tooBig = await fetch(base + '/api/presence', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ id: 'tab_big_session_05', pad: 'x'.repeat(600) }),
    });
    assert.equal(tooBig.status, 413);

    const wrongMethod = await fetch(base + '/api/presence', { method: 'DELETE' });
    assert.equal(wrongMethod.status, 405);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('homepage showcase JS syntax, DOM contract, English-only copy, and brand/secret isolation', () => {
  for (const file of ['web/arcade.js', 'web/home.js']) {
    const check = spawnSync(process.execPath, ['--check', path.join(REPO_ROOT, file)], { encoding: 'utf8' });
    assert.equal(check.status, 0, `${file} failed syntax check: ${check.stderr}`);
  }

  const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'web', 'index.html'), 'utf8');
  const arcadeJs = fs.readFileSync(path.join(REPO_ROOT, 'web', 'arcade.js'), 'utf8');
  const presenceTs = fs.readFileSync(path.join(REPO_ROOT, 'src', 'presence.ts'), 'utf8');

  // Every #id queried in web/arcade.js exists in web/index.html
  const htmlIds = new Set([...indexHtml.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  for (const m of arcadeJs.matchAll(/\$\(\s*['"]#([a-zA-Z0-9_-]+)['"]\s*\)/g)) {
    assert.ok(htmlIds.has(m[1]), `web/index.html missing #${m[1]} referenced by web/arcade.js`);
  }
  for (const m of arcadeJs.matchAll(/set\(\s*['"]#([a-zA-Z0-9_-]+)['"]/g)) {
    assert.ok(htmlIds.has(m[1]), `web/index.html missing #${m[1]} referenced by web/arcade.js`);
  }

  // Zero Chinese characters in new/upgraded modules and showcase markup
  assert.equal(/[\u4e00-\u9fff]/.test(arcadeJs), false, 'web/arcade.js must be 100% English');
  assert.equal(/[\u4e00-\u9fff]/.test(presenceTs), false, 'src/presence.ts must be 100% English');
  const showcaseMatch = indexHtml.match(/<div class="s4t-showcase"[\s\S]*?<nav class="flow"/);
  assert.ok(showcaseMatch, 's4t-showcase section missing from web/index.html');
  assert.equal(/[\u4e00-\u9fff]/.test(showcaseMatch[0]), false, 's4t-showcase markup must contain zero Chinese characters');

  // Strict brand, secret, IP, tunnel, and prototype/meta copy isolation via generic patterns (no real IPs/domains in repo)
  const nonLoopbackIpv4 = /\b(?!127\.0\.0\.1\b|0\.0\.0\.0\b)\d{1,3}(?:\.\d{1,3}){3}\b/;
  const foreignSubdomain = /\b(?!sats4tokens\.|btc\.)[a-z0-9-]+\.bhbtc\.xyz\b/i;

  for (const [label, text] of [
    ['web/arcade.js', arcadeJs],
    ['web/index.html', indexHtml],
    ['src/presence.ts', presenceTs],
  ] as const) {
    assert.equal(nonLoopbackIpv4.test(text), false, `${label} must not contain non-loopback IPv4 addresses`);
    assert.equal(foreignSubdomain.test(text), false, `${label} must not contain unrelated sister subdomains`);
    assert.equal(/\bepay\b/i.test(text), false, `${label} must not mention EPay in public code/copy`);
    assert.equal(/trycloudflare\.com/i.test(text), false, `${label} must not contain tunnel URLs`);
  }

  for (const word of ['Canvas 2D', 'mock', 'demo']) {
    assert.equal(showcaseMatch[0].toLowerCase().includes(word.toLowerCase()), false, `showcase HTML must not contain ${word}`);
    assert.equal(presenceTs.toLowerCase().includes(word.toLowerCase()), false, `src/presence.ts must not contain ${word}`);
  }
});

function joinPath(...parts: string[]): string {
  return path.join(...parts);
}
