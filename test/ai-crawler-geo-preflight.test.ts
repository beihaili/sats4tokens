import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type CanonicalCatalog, type CatalogModel } from '../src/catalog.ts';
import { createGatewayServer } from '../src/gateway-server.ts';
import {
  buildPricingDatasetFromCatalog,
  renderBuyCompareFallback,
  renderPricingFallbackFragment,
  renderPricingPageHtml,
  renderWorkedExampleRows,
} from '../src/pricing-geo.ts';
import { DISABLED_INTERVALS, stubGateway } from './helpers.ts';

const PUBLIC_ORIGIN = 'https://sats4tokens.com';
const CANONICAL_HEAD_LIMIT_BYTES = 65_536;
const MIN_VISIBLE_WORDS = 80;
const MAX_LLMS_TXT_BYTES = 100 * 1024;

const REQUIRED_AI_CRAWLERS = [
  'OAI-SearchBot',
  'PerplexityBot',
  'Claude-SearchBot',
  'Googlebot',
  'GPTBot',
] as const;

const CRAWLER_USER_AGENTS: ReadonlyArray<{ token: string; ua: string }> = [
  { token: 'OAI-SearchBot', ua: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot' },
  { token: 'PerplexityBot', ua: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)' },
  { token: 'Claude-SearchBot', ua: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-SearchBot/1.0; +https://www.anthropic.com)' },
  { token: 'Googlebot', ua: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' },
  { token: 'GPTBot', ua: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.2; +https://openai.com/gptbot' },
];

interface RobotsRule {
  allow: boolean;
  pattern: string;
}

interface RobotsGroup {
  agents: string[];
  rules: RobotsRule[];
}

interface ParsedRobots {
  groups: RobotsGroup[];
  sitemaps: string[];
}

/** Parse robots.txt per RFC 9309 (user-agent groups, Allow/Disallow rules, Sitemap directives). */
function parseRobotsTxt(raw: string): ParsedRobots {
  const groups: RobotsGroup[] = [];
  const sitemaps: string[] = [];
  let current: RobotsGroup | null = null;
  let seenRuleInCurrent = false;

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (field === 'user-agent') {
      if (!current || seenRuleInCurrent) {
        current = { agents: [], rules: [] };
        groups.push(current);
        seenRuleInCurrent = false;
      }
      if (value) current.agents.push(value.toLowerCase());
    } else if (field === 'allow' || field === 'disallow') {
      if (!current) continue;
      seenRuleInCurrent = true;
      current.rules.push({ allow: field === 'allow', pattern: value });
    } else if (field === 'sitemap') {
      if (value) sitemaps.push(value);
    }
  }
  return { groups, sitemaps };
}

function robotsPatternMatches(pattern: string, targetPath: string): boolean {
  if (pattern === '') return false;
  const anchoredEnd = pattern.endsWith('$');
  const body = anchoredEnd ? pattern.slice(0, -1) : pattern;
  const regexBody = body
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  const re = new RegExp(`^${regexBody}${anchoredEnd ? '$' : ''}`);
  return re.test(targetPath);
}

/** Evaluate RFC 9309 longest-match allow/disallow for a product token and URL path. */
function isAllowedByRobots(parsed: ParsedRobots, userAgent: string, targetPath: string): {
  allowed: boolean;
  matchedExplicitAgent: boolean;
  winningRule: RobotsRule | null;
} {
  const token = userAgent.toLowerCase();
  const specificRules: RobotsRule[] = [];
  const wildcardRules: RobotsRule[] = [];

  for (const g of parsed.groups) {
    if (g.agents.includes(token)) specificRules.push(...g.rules);
    if (g.agents.includes('*')) wildcardRules.push(...g.rules);
  }

  const matchedExplicitAgent = specificRules.length > 0;
  const activeRules = matchedExplicitAgent ? specificRules : wildcardRules;

  let best: RobotsRule | null = null;
  let bestLen = -1;
  for (const rule of activeRules) {
    if (!robotsPatternMatches(rule.pattern, targetPath)) continue;
    // RFC 9309 §2.2.2: longest match wins; on equal length, Allow takes precedence over Disallow.
    const len = rule.pattern.length;
    if (len > bestLen || (len === bestLen && rule.allow && best && !best.allow)) {
      best = rule;
      bestLen = len;
    }
  }
  return {
    allowed: best ? best.allow : true,
    matchedExplicitAgent,
    winningRule: best,
  };
}

function stripToVisibleWords(html: string): string[] {
  const text = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(?:amp|lt|gt|quot|#39|nbsp|mdash|ndash|middot);/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text ? text.split(' ').filter((w) => /[A-Za-z0-9]/.test(w)) : [];
}

function extractCanonicalHrefs(html: string): string[] {
  const hrefs: string[] = [];
  for (const m of html.matchAll(/<link\b([^>]+)>/gi)) {
    const attrs = m[1];
    const kv: Record<string, string> = {};
    for (const a of attrs.matchAll(/([a-zA-Z0-9:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)) {
      kv[a[1].toLowerCase()] = a[2] ?? a[3] ?? a[4] ?? '';
    }
    const relTokens = (kv.rel ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    if (relTokens.includes('canonical') && kv.href !== undefined) {
      hrefs.push(kv.href.trim());
    }
  }
  return hrefs;
}

function hasMetaNoindex(html: string): boolean {
  for (const m of html.matchAll(/<meta\b([^>]+)>/gi)) {
    const attrs = m[1];
    const kv: Record<string, string> = {};
    for (const a of attrs.matchAll(/([a-zA-Z0-9:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)) {
      kv[a[1].toLowerCase()] = a[2] ?? a[3] ?? a[4] ?? '';
    }
    const name = (kv.name ?? '').toLowerCase();
    if (
      (name === 'robots' || name === 'googlebot' || name === 'oai-searchbot' || name === 'perplexitybot')
      && /\bnoindex\b/i.test(kv.content ?? '')
    ) {
      return true;
    }
  }
  return false;
}

function parseCsvRow(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  assert.equal(inQuotes, false, 'CSV row must not contain an unclosed quote');
  out.push(cur);
  return out;
}

async function withLiveServer(fn: (baseUrl: string) => Promise<void>): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-ai-geo-preflight-'));
  const srv = await createGatewayServer({
    env: {
      EPAY_KEY: 'test-epay-secret-0000',
      ADMIN_KEY: 'adm-test-secret-0000',
      DATA_DIR: tmpDir,
      PUBLIC_URL: PUBLIC_ORIGIN,
    },
    gateway: stubGateway(),
    intervals: DISABLED_INTERVALS,
    closeGraceMs: 25,
  });
  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    await fn(url);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('RFC 9309 parser self-check: longest-match, Allow tie-breaker, and specific-agent isolation', () => {
  const sample = [
    'User-agent: OAI-SearchBot',
    'Allow: /',
    'Allow: /api/catalog',
    'Disallow: /api/',
    'Disallow: /admin',
    '',
    'User-agent: *',
    'Disallow: /',
  ].join('\n');
  const parsed = parseRobotsTxt(sample);

  assert.equal(isAllowedByRobots(parsed, 'OAI-SearchBot', '/').allowed, true);
  assert.equal(isAllowedByRobots(parsed, 'OAI-SearchBot', '/pricing').allowed, true);
  assert.equal(isAllowedByRobots(parsed, 'OAI-SearchBot', '/api/catalog').allowed, true);
  assert.equal(isAllowedByRobots(parsed, 'OAI-SearchBot', '/api/buy').allowed, false);
  assert.equal(isAllowedByRobots(parsed, 'OAI-SearchBot', '/admin').allowed, false);
  assert.equal(isAllowedByRobots(parsed, 'OtherBot', '/').allowed, false);

  // Equal-length Allow vs Disallow: Allow wins per RFC 9309 §2.2.2
  const tie = parseRobotsTxt('User-agent: *\nDisallow: /pricing\nAllow: /pricing\n');
  assert.equal(isAllowedByRobots(tie, 'GPTBot', '/pricing').allowed, true);
});

test('Dec-2026 GEO Check 1: /robots.txt explicitly allows AI search & training crawlers via RFC 9309 longest-match while shielding private routes', async () => {
  await withLiveServer(async (baseUrl) => {
    const res = await fetch(`${baseUrl}/robots.txt`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^text\/plain/i);
    const body = await res.text();
    assert.equal(/^\s*<!doctype|^\s*<html/i.test(body), false, '/robots.txt must never serve soft-200 HTML');

    const headRes = await fetch(`${baseUrl}/robots.txt`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(Number(headRes.headers.get('content-length')), Buffer.byteLength(body, 'utf8'));

    const parsed = parseRobotsTxt(body);
    assert.ok(parsed.sitemaps.includes(`${PUBLIC_ORIGIN}/sitemap.xml`), '/robots.txt must declare canonical sitemap.xml');

    const publicPaths = ['/', '/pricing', '/rates', '/buy', '/calculator', '/llms.txt', '/pricing.json', '/pricing.csv', '/datapackage.json', '/api/catalog'];
    const privatePaths = ['/admin', '/admin.html', '/pay/ord123', '/api/buy', '/api/order/ord123', '/api/catalogue', '/api/catalog/extra'];

    for (const bot of REQUIRED_AI_CRAWLERS) {
      for (const p of publicPaths) {
        const evalRes = isAllowedByRobots(parsed, bot, p);
        assert.equal(
          evalRes.matchedExplicitAgent,
          true,
          `/robots.txt must include an explicit User-agent stanza for ${bot} (not accidental wildcard-only)`,
        );
        assert.equal(evalRes.allowed, true, `/robots.txt must allow ${bot} on ${p}`);
      }
      for (const p of privatePaths) {
        const evalRes = isAllowedByRobots(parsed, bot, p);
        assert.equal(evalRes.allowed, false, `/robots.txt must still disallow ${bot} on private path ${p}`);
      }
    }

    // Wildcard fallback must also allow public routes and disallow private routes
    for (const p of publicPaths) {
      assert.equal(isAllowedByRobots(parsed, 'GenericCrawler', p).allowed, true, `User-agent: * must allow ${p}`);
    }
    for (const p of privatePaths) {
      assert.equal(isAllowedByRobots(parsed, 'GenericCrawler', p).allowed, false, `User-agent: * must disallow ${p}`);
    }
  });
});

test('Dec-2026 GEO Checks 2-5: key HTML pages & all sitemap HTML routes serve >=80 words, raw tables, unique canonical inside first 64KB, zero noindex, and 200 to crawler UAs', async () => {
  await withLiveServer(async (baseUrl) => {
    const routeExpectations: Array<{ route: string; expectedCanonical: string; requireRawTable: boolean; isIntentionalAlias?: boolean }> = [
      { route: '/', expectedCanonical: `${PUBLIC_ORIGIN}/`, requireRawTable: true },
      { route: '/pricing', expectedCanonical: `${PUBLIC_ORIGIN}/pricing`, requireRawTable: true },
      { route: '/rates', expectedCanonical: `${PUBLIC_ORIGIN}/pricing`, requireRawTable: true, isIntentionalAlias: true },
      { route: '/buy', expectedCanonical: `${PUBLIC_ORIGIN}/buy`, requireRawTable: true },
      { route: '/calculator', expectedCanonical: `${PUBLIC_ORIGIN}/calculator`, requireRawTable: true },
      { route: '/playground', expectedCanonical: `${PUBLIC_ORIGIN}/playground`, requireRawTable: false },
      { route: '/guide', expectedCanonical: `${PUBLIC_ORIGIN}/guide`, requireRawTable: false },
      { route: '/claude-code-bitcoin', expectedCanonical: `${PUBLIC_ORIGIN}/claude-code-bitcoin`, requireRawTable: false },
      { route: '/network', expectedCanonical: `${PUBLIC_ORIGIN}/network`, requireRawTable: false },
      { route: '/claim', expectedCanonical: `${PUBLIC_ORIGIN}/claim`, requireRawTable: false },
    ];

    const seenNonAliasCanonicals = new Map<string, string>();

    for (const spec of routeExpectations) {
      const res = await fetch(`${baseUrl}${spec.route}`);
      assert.equal(res.status, 200, `GET ${spec.route} must return HTTP 200`);
      assert.match(res.headers.get('content-type') ?? '', /^text\/html; charset=utf-8/i);
      const xRobotsTag = res.headers.get('x-robots-tag') ?? '';
      assert.equal(/\bnoindex\b/i.test(xRobotsTag), false, `${spec.route} must not send X-Robots-Tag: noindex`);

      const html = await res.text();
      assert.equal(hasMetaNoindex(html), false, `${spec.route} must not contain <meta name="robots" content="...noindex...">`);

      // Verify HEAD parity on every HTML route
      const headRes = await fetch(`${baseUrl}${spec.route}`, { method: 'HEAD' });
      assert.equal(headRes.status, 200, `HEAD ${spec.route} must return HTTP 200`);
      assert.equal(
        Number(headRes.headers.get('content-length')),
        Buffer.byteLength(html, 'utf8'),
        `HEAD ${spec.route} Content-Length must equal GET byte length`,
      );

      // First-byte non-JS facts: >= 80 visible non-script/style words, no empty SPA mount shell
      const words = stripToVisibleWords(html);
      assert.ok(
        words.length >= MIN_VISIBLE_WORDS,
        `${spec.route} must expose >=${MIN_VISIBLE_WORDS} visible non-script/style words in first-byte HTML (got ${words.length})`,
      );
      assert.equal(/<div\s+id=["'](?:root|app)["']\s*>\s*<\/div>/i.test(html), false, `${spec.route} must not ship an empty SPA mount shell`);

      if (spec.requireRawTable) {
        assert.match(html, /<table\b[^>]*>[\s\S]*?<thead\b[^>]*>[\s\S]*?<th\b/i, `${spec.route} must include raw first-byte <table><thead><th>`);
      }

      // Single canonical inside the first 65,536 bytes and zero duplicates anywhere in document
      const first64k = Buffer.from(html, 'utf8').subarray(0, CANONICAL_HEAD_LIMIT_BYTES).toString('utf8');
      const canonicalsIn64k = extractCanonicalHrefs(first64k);
      const canonicalsTotal = extractCanonicalHrefs(html);
      assert.equal(
        canonicalsIn64k.length,
        1,
        `${spec.route} must have EXACTLY ONE <link rel="canonical"> inside the first 65,536 bytes (found ${canonicalsIn64k.length})`,
      );
      assert.equal(
        canonicalsTotal.length,
        1,
        `${spec.route} must have EXACTLY ONE <link rel="canonical"> in total (found ${canonicalsTotal.length})`,
      );
      const canonical = canonicalsIn64k[0];
      assert.ok(
        canonical.startsWith(`${PUBLIC_ORIGIN}/`),
        `${spec.route} canonical must point at ${PUBLIC_ORIGIN}/... (got ${canonical})`,
      );
      assert.equal(/github\.io|pages\.dev/i.test(canonical), false, `${spec.route} canonical must never use preview/github.io host`);
      assert.equal(canonical, spec.expectedCanonical, `${spec.route} canonical mismatch`);

      if (!spec.isIntentionalAlias) {
        assert.equal(
          seenNonAliasCanonicals.has(canonical),
          false,
          `Unintended canonical collapse: ${spec.route} collided with ${seenNonAliasCanonicals.get(canonical)} on ${canonical}`,
        );
        seenNonAliasCanonicals.set(canonical, spec.route);
      }
    }

    // Verify real AI crawler user-agents receive HTTP 200 (never 403/429/interstitial) on core pages
    for (const crawler of CRAWLER_USER_AGENTS) {
      for (const route of ['/', '/pricing', '/rates', '/buy', '/calculator']) {
        const r = await fetch(`${baseUrl}${route}`, { headers: { 'user-agent': crawler.ua } });
        assert.equal(r.status, 200, `${crawler.token} on ${route} must receive HTTP 200`);
        assert.equal(r.headers.get('cf-mitigated'), null);
        const body = await r.text();
        assert.match(body, /<table\b/i, `${crawler.token} on ${route} must receive raw SSR table`);
      }
    }
  });
});

test('Dec-2026 GEO Check 6: /llms.txt is plain/markdown, starts with "# ", <100KB, and every linked URL returns 200 & passes robots.txt', async () => {
  await withLiveServer(async (baseUrl) => {
    const robots = parseRobotsTxt(await (await fetch(`${baseUrl}/robots.txt`)).text());

    const res = await fetch(`${baseUrl}/llms.txt`);
    assert.equal(res.status, 200);
    const ct = res.headers.get('content-type') ?? '';
    assert.match(ct, /^text\/(?:plain|markdown)\b/i, `/llms.txt must return text/plain or text/markdown (got ${ct})`);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');

    const text = await res.text();
    const bytes = Buffer.byteLength(text, 'utf8');
    assert.ok(text.startsWith('# '), '/llms.txt must start with "# " Markdown H1');
    assert.equal(/^\s*<!doctype|^\s*<html/i.test(text), false, '/llms.txt must never be soft-200 HTML');
    assert.ok(bytes > 0 && bytes < MAX_LLMS_TXT_BYTES, `/llms.txt must be <100KB (got ${bytes} bytes)`);

    const headRes = await fetch(`${baseUrl}/llms.txt`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(Number(headRes.headers.get('content-length')), bytes);

    const linkedTargets = [...text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)].map((m) => m[1].trim());
    assert.ok(linkedTargets.length >= 10, `expected >=10 markdown links in /llms.txt (got ${linkedTargets.length})`);

    for (const target of linkedTargets) {
      const targetPath = target.startsWith('http://') || target.startsWith('https://')
        ? new URL(target).pathname
        : target;
      const linkedRes = await fetch(`${baseUrl}${targetPath}`);
      assert.equal(linkedRes.status, 200, `/llms.txt linked URL ${target} must return HTTP 200 (got ${linkedRes.status})`);
      for (const bot of REQUIRED_AI_CRAWLERS) {
        assert.equal(
          isAllowedByRobots(robots, bot, targetPath).allowed,
          true,
          `/llms.txt linked URL ${targetPath} must be allowed in robots.txt for ${bot}`,
        );
      }
      const linkedCt = linkedRes.headers.get('content-type') ?? '';
      if (/^text\/html/i.test(linkedCt)) {
        const html = await linkedRes.text();
        const canonicals = extractCanonicalHrefs(html);
        assert.equal(canonicals.length, 1, `/llms.txt linked HTML page ${targetPath} must declare 1 canonical`);
        const expectedCanonical = targetPath === '/rates' ? `${PUBLIC_ORIGIN}/pricing` : `${PUBLIC_ORIGIN}${targetPath}`;
        assert.equal(canonicals[0], expectedCanonical, `/llms.txt linked HTML page ${targetPath} canonical mismatch`);
      }
    }
  });
});

test('Dec-2026 GEO Check 7 & Astra W3-48 #1: /datapackage.json, /pricing.json, /pricing.csv return exact JSON/CSV with CORS *, byte/SHA-256 parity, and zero drift across clock tick', async () => {
  await withLiveServer(async (baseUrl) => {
    const fetchDatasets = async () => {
      const [dpRes, jsonRes, csvRes] = await Promise.all([
        fetch(`${baseUrl}/datapackage.json`),
        fetch(`${baseUrl}/pricing.json`),
        fetch(`${baseUrl}/pricing.csv`),
      ]);
      for (const [label, r, expectedType] of [
        ['/datapackage.json', dpRes, /^application\/json\b/i],
        ['/pricing.json', jsonRes, /^application\/json\b/i],
        ['/pricing.csv', csvRes, /^text\/csv\b/i],
      ] as const) {
        assert.equal(r.status, 200, `${label} must return 200`);
        assert.match(r.headers.get('content-type') ?? '', expectedType, `${label} content-type mismatch`);
        assert.equal(r.headers.get('access-control-allow-origin'), '*', `${label} must send CORS *`);
      }
      const [dpText, jsonText, csvText] = await Promise.all([dpRes.text(), jsonRes.text(), csvRes.text()]);
      for (const [label, body] of [
        ['/datapackage.json', dpText],
        ['/pricing.json', jsonText],
        ['/pricing.csv', csvText],
      ] as const) {
        assert.equal(/^\s*<!doctype|^\s*<html/i.test(body), false, `${label} must NEVER return soft-200 HTML`);
      }
      return { dpText, jsonText, csvText };
    };

    const snap1 = await fetchDatasets();
    // Wait across a real wall-clock second boundary (>1050ms) to verify zero timestamp/SHA-256 drift (Astra W3-48 #1)
    await new Promise((resolve) => setTimeout(resolve, 1_050));
    const snap2 = await fetchDatasets();

    assert.equal(snap2.dpText, snap1.dpText, '/datapackage.json must not drift across clock ticks');
    assert.equal(snap2.jsonText, snap1.jsonText, '/pricing.json must not drift across clock ticks');
    assert.equal(snap2.csvText, snap1.csvText, '/pricing.csv must not drift across clock ticks');

    const dp = JSON.parse(snap1.dpText) as {
      resources: Array<{
        path: string;
        mediatype: string;
        bytes: number;
        hash: string;
        sha256: string;
        row_count: number;
        schema?: { fields: Array<{ name: string }> };
      }>;
    };
    const pricing = JSON.parse(snap1.jsonText) as { modelCount: number; rows: Array<Record<string, unknown>> };
    const csvLines = snap1.csvText.trimEnd().split('\n');
    const csvHeader = parseCsvRow(csvLines[0]);

    assert.equal(pricing.modelCount, 51);
    assert.equal(pricing.rows.length, 51);
    assert.equal(csvLines.length, 52);
    for (let i = 1; i < csvLines.length; i++) {
      assert.equal(parseCsvRow(csvLines[i]).length, csvHeader.length, `CSV row ${i} column count mismatch`);
    }

    const jsonEntry = dp.resources.find((r) => r.path === '/pricing.json');
    const csvEntry = dp.resources.find((r) => r.path === '/pricing.csv');
    assert.ok(jsonEntry && csvEntry, '/datapackage.json must list /pricing.json and /pricing.csv');

    const jsonBytes = Buffer.byteLength(snap1.jsonText, 'utf8');
    const jsonSha = crypto.createHash('sha256').update(snap1.jsonText, 'utf8').digest('hex');
    const csvBytes = Buffer.byteLength(snap1.csvText, 'utf8');
    const csvSha = crypto.createHash('sha256').update(snap1.csvText, 'utf8').digest('hex');

    assert.equal(jsonEntry.mediatype, 'application/json');
    assert.equal(jsonEntry.bytes, jsonBytes);
    assert.equal(jsonEntry.sha256, jsonSha);
    assert.equal(jsonEntry.hash, `sha256:${jsonSha}`);
    assert.equal(jsonEntry.row_count, pricing.rows.length);

    assert.equal(csvEntry.mediatype, 'text/csv');
    assert.equal(csvEntry.bytes, csvBytes);
    assert.equal(csvEntry.sha256, csvSha);
    assert.equal(csvEntry.hash, `sha256:${csvSha}`);
    assert.equal(csvEntry.row_count, csvLines.length - 1);
    assert.deepEqual(csvEntry.schema?.fields.map((f) => f.name), csvHeader);

    // Verify CORS OPTIONS 204 & method-guard POST 405
    for (const ep of ['/datapackage.json', '/pricing.json', '/pricing.csv']) {
      const opt = await fetch(`${baseUrl}${ep}`, { method: 'OPTIONS' });
      assert.equal(opt.status, 204, `OPTIONS ${ep} must return 204`);
      assert.equal(opt.headers.get('access-control-allow-origin'), '*');
      const post = await fetch(`${baseUrl}${ep}`, { method: 'POST' });
      assert.equal(post.status, 405, `POST ${ep} must return 405`);
    }
  });
});

test('Dec-2026 GEO Check 8: /sitemap.xml is valid XML listing only 200 URLs, and unknown routes return real HTTP 404 (not soft-200 SPA HTML)', async () => {
  await withLiveServer(async (baseUrl) => {
    const res = await fetch(`${baseUrl}/sitemap.xml`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^(?:application|text)\/xml\b/i);
    const xml = await res.text();

    const headRes = await fetch(`${baseUrl}/sitemap.xml`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(Number(headRes.headers.get('content-length')), Buffer.byteLength(xml, 'utf8'));

    assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    assert.match(xml, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">[\s\S]*<\/urlset>\s*$/);
    assert.equal((xml.match(/<url>/g) ?? []).length, (xml.match(/<\/url>/g) ?? []).length);
    assert.equal((xml.match(/<loc>/g) ?? []).length, (xml.match(/<\/loc>/g) ?? []).length);

    const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim());
    assert.ok(locs.length >= 5, `expected >=5 <loc> entries in /sitemap.xml (got ${locs.length})`);
    assert.equal(new Set(locs).size, locs.length, '/sitemap.xml must not contain duplicate <loc> entries');

    const robots = parseRobotsTxt(await (await fetch(`${baseUrl}/robots.txt`)).text());
    for (const loc of locs) {
      const parsedUrl = new URL(loc);
      assert.equal(parsedUrl.origin, PUBLIC_ORIGIN, `/sitemap.xml <loc> must use ${PUBLIC_ORIGIN} (got ${loc})`);
      assert.equal(/\/admin|\/pay\/|\/api\//.test(parsedUrl.pathname), false, `/sitemap.xml must not expose private path ${loc}`);

      const r = await fetch(`${baseUrl}${parsedUrl.pathname}`, { redirect: 'manual' });
      assert.equal(r.status, 200, `/sitemap.xml entry ${loc} must return HTTP 200 (got ${r.status})`);
      for (const bot of REQUIRED_AI_CRAWLERS) {
        assert.equal(isAllowedByRobots(robots, bot, parsedUrl.pathname).allowed, true, `/sitemap.xml ${loc} must be allowed for ${bot}`);
      }
    }

    // Unknown routes MUST return real HTTP 404 — NEVER soft-200 SPA HTML
    const missingPaths = [
      '/nonexistent-crawler-probe-404',
      '/nonexistent-crawler-probe-404.html',
      '/nonexistent-crawler-probe-404.json',
      '/nonexistent-crawler-probe-404.csv',
      '/api/nonexistent-crawler-probe-404',
    ];
    for (const bad of missingPaths) {
      const r = await fetch(`${baseUrl}${bad}`);
      assert.equal(r.status, 404, `GET ${bad} must return real HTTP 404 (got ${r.status})`);
      const ct = r.headers.get('content-type') ?? '';
      assert.equal(/^text\/html/i.test(ct), false, `GET ${bad} must not return text/html`);
      const body = await r.text();
      assert.equal(/<!doctype|<html/i.test(body), false, `GET ${bad} must not return SPA HTML body`);
    }
  });
});

test('Astra W3-48 #2: resolveWorkedExamples & SSR fragments handle non-Sonnet catalogs and non-token workedExample.model gracefully', () => {
  const synthModel = (overrides: Partial<CatalogModel>): CatalogModel => ({
    model: 'alpha-pro',
    label: 'Alpha Pro',
    vendor: 'Alpha',
    category: 'coding',
    endpoints: ['openai'],
    codexOnly: false,
    claudeCodeOnly: false,
    fastTier: false,
    longContextThreshold: null,
    inputUnitsPer1M: 1,
    outputUnitsPer1M: 5,
    cacheReadUnitsPer1M: 0.1,
    cacheWrite5mUnitsPer1M: null,
    perCallUnits: null,
    inputEur: 1,
    outputEur: 5,
    cacheReadEur: 0.1,
    perCallEur: null,
    listUsd: [2, 10],
    ...overrides,
  });
  const noSonnetCatalog: CanonicalCatalog = {
    version: 1,
    checked: '2026-12-26',
    modelCount: 2,
    eurPerUnit: 1,
    defaultUsdPerEur: 1,
    defaultBtcUsd: 100_000,
    tiers: ['1', '10', '100', '500'],
    bonuses: { '1': 0, '10': 5, '100': 10, '500': 10 },
    models: [
      synthModel({ model: 'alpha-pro', label: 'Alpha Pro', inputUnitsPer1M: 1, outputUnitsPer1M: 5, listUsd: [2, 10] }),
      synthModel({ model: 'beta-fast', label: 'Beta Fast', inputUnitsPer1M: 0.5, outputUnitsPer1M: 2, listUsd: [1, 4] }),
    ],
  };

  const ds = buildPricingDatasetFromCatalog(noSonnetCatalog);
  assert.equal(ds.workedExample.model, 'alpha-pro');
  assert.equal(ds.workedExample.s4tUsd, 2);
  assert.equal(ds.workedExample.s4tSats, 2_000);

  const page = renderPricingPageHtml(ds);
  const frag = renderPricingFallbackFragment(ds);
  const buy = renderBuyCompareFallback(ds);
  const worked = renderWorkedExampleRows(ds);

  for (const [name, html] of [
    ['renderPricingPageHtml', page],
    ['renderPricingFallbackFragment', frag],
    ['renderBuyCompareFallback', buy.noteHtml],
  ] as const) {
    assert.ok(html.includes('<code>alpha-pro</code>'), `${name} must fall back to alpha-pro when claude-sonnet-5-5 is absent`);
    assert.ok(html.includes('$2.0000 (2,000 sat)'), `${name} must render fallback worked example USD & sats`);
    assert.equal(html.includes('undefined'), false, `${name} must never emit "undefined"`);
    assert.equal(html.includes('NaN'), false, `${name} must never emit "NaN"`);
  }
  assert.ok(page.includes('<code>beta-fast</code>'), 'renderPricingPageHtml must fall back to beta-fast as secondary worked example');
  assert.ok(worked.includes('<code>alpha-pro</code> (80% cached)'), 'renderWorkedExampleRows must render 80% cached fallback row');

  // Edge case: dataset.workedExample.model points to an image row (null example1mIn200kOutUsd) while a valid token row exists
  const mixedCatalog: CanonicalCatalog = {
    ...noSonnetCatalog,
    models: [
      synthModel({
        model: 'img-gen-1',
        category: 'image',
        inputUnitsPer1M: null,
        outputUnitsPer1M: null,
        cacheReadUnitsPer1M: null,
        perCallUnits: 0.05,
        listUsd: null,
      }),
      synthModel({ model: 'gamma-code', inputUnitsPer1M: 2, outputUnitsPer1M: 10, listUsd: [4, 20] }),
    ],
  };
  const mixedDs = buildPricingDatasetFromCatalog(mixedCatalog);
  const skewedDs = {
    ...mixedDs,
    workedExample: {
      ...mixedDs.workedExample,
      model: 'img-gen-1',
      s4tUsd: 0,
      s4tSats: 0,
    },
  };
  const skewedFrag = renderPricingFallbackFragment(skewedDs);
  const skewedHeader = skewedFrag.split('<div class="scroll">')[0];
  assert.ok(skewedHeader.includes('<code>gamma-code</code>'), 'resolveWorkedExamples must skip non-token workedExample.model and select valid token row');
  assert.ok(skewedHeader.includes('$4.0000 (4,000 sat)'), 'resolveWorkedExamples must compute exact worked cost from fallback token row');
  assert.equal(skewedHeader.includes('<code>img-gen-1</code>'), false, 'worked-example summary must not select per-call image model');
});
