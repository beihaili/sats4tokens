import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

// Dynamically assembled denylist strings so this test file itself never triggers substring self-hits.
const BANNED_DOMAINS = [
  ['bh', 'btc', '.xyz'].join(''),
  ['api.', 'bh', 'btc', '.xyz'].join(''),
  ['ka.', 'bh', 'btc', '.xyz'].join(''),
  ['new.', 'bh', 'btc', '.xyz'].join(''),
];
const BANNED_BRANDS = [
  ['bh', 'btc'].join(''),
  ['beihai', 'li'].join(''),
  ['relay', 'ups'].join(''),
  ['ki', 'ro'].join(''),
];
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/;
const CURRENCY_LEAK_RE = /(?:\bCNY\b|\bRMB\b|¥)/;
const PERSONAL_EMAIL_RE = /[a-z0-9._%+-]+@(?:gmail|qq|163|126|hotmail|outlook|foxmail|icloud|sina|aliyun|yeah|yahoo|live|protonmail)\.com|[a-z0-9._%+-]+@(?:yeah\.net|139\.com|189\.cn|proton\.me)/i;
const WECHAT_ID_RE = /(?:wxid_[a-z0-9_-]+|\b(?:wechat|weixin)\s*(?:id|account|handle|[:：])\s*[a-z0-9_@.-]+)/i;
const DOMESTIC_PAY_MENTION_RE = /\b(?:wechat|weixin|alipay)\b/i;
const PRIVATE_IP_RE = /(?<![:.])\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})\b/;
const TAILNET_HOST_RE = /\b[a-z0-9-]+\.ts\.net\b/i;
const HOME_PATH_RE = new RegExp(['/(?:Us', 'ers|ho', 'me)/[a-zA-Z0-9._-]+'].join(''));
const EXTERNAL_CDN_RE = /https?:\/\/(?:fonts\.googleapis|fonts\.gstatic|cdn\.jsdelivr|unpkg\.com|cdnjs\.cloudflare|cdn\.tailwindcss)/i;

function walkFiles(dir: string, exts: Set<string>): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === 'data') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (exts.has(path.extname(ent.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

test('clean-domain gate: zero banned domains, brands, home paths, or personal contacts across repo', () => {
  const allCode = [
    ...walkFiles(path.join(root, 'web'), new Set(['.html', '.js', '.css', '.json', '.xml', '.txt', '.svg'])),
    ...walkFiles(path.join(root, 'docs'), new Set(['.md'])),
    ...walkFiles(path.join(root, 'src'), new Set(['.ts'])),
    ...walkFiles(path.join(root, 'scripts'), new Set(['.mjs', '.ts', '.sh'])),
    path.join(root, 'README.md'),
  ].filter((p) => fs.existsSync(p));

  for (const file of allCode) {
    const rel = path.relative(root, file);
    const body = fs.readFileSync(file, 'utf8');
    const lower = body.toLowerCase();

    for (const dom of BANNED_DOMAINS) {
      assert.ok(!lower.includes(dom), `${rel} leaked forbidden domain ${dom}`);
    }
    assert.ok(!HOME_PATH_RE.test(body), `${rel} leaked local home/user filesystem path`);
    assert.ok(!PERSONAL_EMAIL_RE.test(body), `${rel} leaked personal email address`);
    assert.ok(!WECHAT_ID_RE.test(body), `${rel} leaked personal WeChat ID`);
    assert.ok(!PRIVATE_IP_RE.test(body), `${rel} leaked private/tailnet IP address`);
    assert.ok(!TAILNET_HOST_RE.test(body), `${rel} leaked Tailscale .ts.net hostname`);
  }
});

test('public web/ and docs/ are strictly English with zero CJK, zero CNY/RMB, zero external CDNs, and unified assets', () => {
  const publicFiles = [
    ...walkFiles(path.join(root, 'web'), new Set(['.html', '.js', '.css', '.json', '.xml', '.txt', '.svg'])),
    ...walkFiles(path.join(root, 'docs'), new Set(['.md'])),
    path.join(root, 'README.md'),
  ];

  for (const file of publicFiles) {
    const rel = path.relative(root, file);
    const body = fs.readFileSync(file, 'utf8');
    const lower = body.toLowerCase();

    for (const brand of BANNED_BRANDS) {
      assert.ok(!lower.includes(brand), `${rel} leaked internal brand/codename ${brand}`);
    }
    if (rel !== 'README.md') {
      assert.ok(!DOMESTIC_PAY_MENTION_RE.test(body), `${rel} leaked domestic payment brand`);
    }
    assert.ok(!CJK_RE.test(body), `${rel} contains unexpected CJK text`);
    const currencyCheckedBody = rel === 'web/models.js'
      ? body.replace("const SYMBOLS = { usd: '$', eur: '€', cny: '¥', gbp: '£' };", '')
      : body;
    assert.ok(!CURRENCY_LEAK_RE.test(currencyCheckedBody), `${rel} contains unexpected CNY/RMB/¥ pricing`);
    assert.ok(!lower.includes('sats4tokens.example'), `${rel} contains placeholder sats4tokens.example domain`);
    assert.ok(!EXTERNAL_CDN_RE.test(body), `${rel} references external third-party CDN`);

    if (rel.startsWith('web/') && (rel.endsWith('.html') || rel.endsWith('.js'))) {
      for (const m of body.matchAll(/\?v=(\d{8})/g)) {
        assert.equal(m[1], '20270101', `${rel} has stale cache-bust ?v=${m[1]}`);
      }
    }
  }
});

test('navigation, sitemap, and 7-client English integration docs cover all required routes and clients', () => {
  const navPages = [
    'web/index.html',
    'web/calculator.html',
    'web/playground.html',
    'web/guide.html',
    'web/claim.html',
    'web/network.html',
    'web/claude-code-bitcoin.html',
    'web/chat.html',
  ];
  for (const page of navPages) {
    const html = fs.readFileSync(path.join(root, page), 'utf8');
    assert.match(html, /href="\/pricing"/, `${page} must link to /pricing`);
    assert.match(html, /href="\/calculator"/, `${page} must link to /calculator`);
    assert.match(html, /href="\/playground"/, `${page} must link to /playground`);
  }

  const sitemap = fs.readFileSync(path.join(root, 'web/sitemap.xml'), 'utf8');
  assert.match(sitemap, /https:\/\/sats4tokens\.com\/pricing/);
  assert.match(sitemap, /https:\/\/sats4tokens\.com\/rates/);
  assert.match(sitemap, /https:\/\/sats4tokens\.com\/calculator/);
  assert.match(sitemap, /https:\/\/sats4tokens\.com\/playground/);

  const guideHtml = fs.readFileSync(path.join(root, 'web/guide.html'), 'utf8');
  const clientsMd = fs.readFileSync(path.join(root, 'docs/clients.md'), 'utf8');
  for (const client of [
    'Claude Code',
    'Codex CLI',
    'Cursor',
    'OpenAI SDK',
    'Anthropic SDK',
    'OpenClaw',
    'Cline',
    'cURL',
    'x402',
  ]) {
    assert.ok(guideHtml.includes(client), `web/guide.html must cover ${client}`);
    assert.ok(clientsMd.includes(client), `docs/clients.md must cover ${client}`);
  }
});

const CREDENTIAL_RE = /(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9]{48}|sk-(?:ant|proj|live)-[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{35}|ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,}|AKIA[0-9A-Z]{16}|nsec1[0-9a-z]{58}|xox[baprs]-[A-Za-z0-9-]{20,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)(?![A-Za-z0-9])/;

function safeCodePoint(cp: number): string {
  return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
}

function decodePercentUtf8(raw: string): string {
  return raw.replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => {
    try {
      return decodeURIComponent(seq);
    } catch {
      return seq.replace(/%([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
    }
  });
}

function decodeMultiLayer(raw: string): string {
  let text = raw;
  // Decode up to 3 UTF-8 URL-percent passes
  for (let i = 0; i < 3; i++) {
    const next = decodePercentUtf8(text);
    if (next === text) break;
    text = next;
  }
  // Decode numeric/hex HTML entities and JS/JSON/CSS unicode/hex escapes
  text = text
    .replace(/&#(\d+);/g, (_, d) => safeCodePoint(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => safeCodePoint(parseInt(h, 16)))
    .replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (_, h) => safeCodePoint(parseInt(h, 16)))
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => safeCodePoint(parseInt(h, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .normalize('NFKC');
  return text;
}

function scanObfuscatedText(
  body: string,
  opts: { extraBanned?: string[]; checkPublicText?: boolean; allowDomesticPay?: boolean } = {},
): string | null {
  const extraBanned = opts.extraBanned ?? [];
  const checkPublicText = opts.checkPublicText ?? true;
  const decoded = decodeMultiLayer(body);
  const lower = decoded.toLowerCase();

  for (const needle of [...BANNED_DOMAINS, ...BANNED_BRANDS, ...extraBanned]) {
    if (lower.includes(needle)) return `obfuscated reference ${needle}`;
  }
  if (HOME_PATH_RE.test(decoded)) return 'obfuscated local home path';
  if (PERSONAL_EMAIL_RE.test(decoded)) return 'obfuscated personal email';
  if (WECHAT_ID_RE.test(decoded)) return 'obfuscated WeChat ID';
  if (TAILNET_HOST_RE.test(decoded)) return 'obfuscated tailnet hostname';
  if (CREDENTIAL_RE.test(decoded)) return 'obfuscated credential';

  if (checkPublicText) {
    if (CJK_RE.test(decoded)) return 'obfuscated CJK text';
    if (CURRENCY_LEAK_RE.test(decoded)) return 'obfuscated CNY/RMB/¥ leak';
    if (!opts.allowDomesticPay && DOMESTIC_PAY_MENTION_RE.test(decoded)) return 'obfuscated domestic payment leak';
  }

  // Check standard Base64 and Base64url blobs >= 8 chars (catches short domains like 9-char domains -> 12-char Base64)
  const b64Needles = [...BANNED_DOMAINS, ...BANNED_BRANDS, ...extraBanned];
  for (const m of body.matchAll(/(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{8,}={0,2}(?![A-Za-z0-9+/_-])/g)) {
    const token = m[0];
    if (token.length > 1024 * 1024) return 'oversized base64 candidate';
    if (token.length % 4 === 1) continue;
    try {
      const normalized = token.replace(/-/g, '+').replace(/_/g, '/');
      const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
      const b = Buffer.from(padded, 'base64').toString('utf8').normalize('NFKC').toLowerCase();
      for (const needle of b64Needles) {
        if (b.includes(needle)) return `base64-encoded leak ${needle}`;
      }
      if (checkPublicText && !opts.allowDomesticPay && DOMESTIC_PAY_MENTION_RE.test(b)) {
        return 'base64-encoded domestic payment leak';
      }
    } catch {
      // ignore non-UTF8 binary noise
    }
  }
  return null;
}

test('AST/sink safety, zero credentials, and multi-layer obfuscation leak scanner (incl. V10 Base64 & 0-FN proofs)', () => {
  const newJsFiles = [
    'web/calc-core.js',
    'web/calculator.js',
    'web/playground-core.js',
    'web/playground.js',
    'web/guide.js',
    'web/ref.js',
    'web/error-doctor.js',
  ];
  for (const rel of newJsFiles) {
    const code = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.ok(!/\.(?:innerHTML|outerHTML)\s*=/.test(code), `${rel} must use safe DOM APIs instead of innerHTML/outerHTML`);
    assert.ok(!/\.insertAdjacentHTML\s*\(/.test(code), `${rel} must not use insertAdjacentHTML()`);
    assert.ok(!/dangerouslySetInnerHTML/.test(code), `${rel} must not use dangerouslySetInnerHTML`);
    assert.ok(!/\beval\s*\(/.test(code), `${rel} must not use eval()`);
    assert.ok(!/\bnew\s+Function\s*\(/.test(code), `${rel} must not use new Function()`);
    assert.ok(!/document\.write\s*\(/.test(code), `${rel} must not use document.write()`);
  }

  for (const htmlRel of ['web/calculator.html', 'web/playground.html']) {
    const html = fs.readFileSync(path.join(root, htmlRel), 'utf8');
    assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), `${htmlRel} must not contain inline <script> blocks`);
    assert.ok(!/\son[a-z]+\s*=/i.test(html), `${htmlRel} must not contain inline on*= event handlers`);
  }

  const publicFiles = [
    ...walkFiles(path.join(root, 'web'), new Set(['.html', '.js', '.css', '.json', '.xml', '.txt', '.svg'])),
    ...walkFiles(path.join(root, 'docs'), new Set(['.md'])),
  ];
  for (const file of publicFiles) {
    const rel = path.relative(root, file);
    const body = fs.readFileSync(file, 'utf8');
    const currencySafeBody = rel === 'web/models.js'
      ? body.replace("const SYMBOLS = { usd: '$', eur: '€', cny: '¥', gbp: '£' };", '')
      : body;
    assert.ok(!CREDENTIAL_RE.test(body), `${rel} contains credential-shaped token`);
    const obfHit = scanObfuscatedText(currencySafeBody, { checkPublicText: true });
    assert.equal(obfHit, null, `${rel} triggered obfuscation scanner: ${obfHit}`);
  }

  // Also scan server/script code for credentials and obfuscated banned domain/brand/PII leaks
  const backendFiles = [
    ...walkFiles(path.join(root, 'src'), new Set(['.ts'])),
    ...walkFiles(path.join(root, 'scripts'), new Set(['.mjs', '.ts', '.sh'])),
  ];
  for (const file of backendFiles) {
    const rel = path.relative(root, file);
    const body = fs.readFileSync(file, 'utf8');
    assert.ok(!CREDENTIAL_RE.test(body), `${rel} contains credential-shaped token`);
    // scripts/launch-gate-10probe.mjs intentionally matches legacy placeholder regex literal
    const cleaned = rel === 'scripts/launch-gate-10probe.mjs'
      ? body.replace(/\\brelayups\\b/g, '')
      : body;
    const obfHit = scanObfuscatedText(cleaned, { checkPublicText: false });
    assert.equal(obfHit, null, `${rel} triggered backend leak scanner: ${obfHit}`);
  }

  // Zero-false-negative self-tests across all obfuscation layers (incl. Astra V10)
  const v10Hit = scanObfuscatedText('const d = "ZXZpbC5leGFtcGxl";', { extraBanned: [['e', 'vil.example'].join('')] });
  assert.match(v10Hit || '', /base64-encoded leak/);

  // Short 12-char Base64 & Base64url banned domain/brand leaks
  const shortB64 = Buffer.from(BANNED_DOMAINS[0]).toString('base64');
  assert.match(scanObfuscatedText(`const x = "${shortB64}";`) || '', /base64-encoded leak/);
  const b64UrlBrand = Buffer.from(BANNED_BRANDS[1]).toString('base64url');
  assert.match(scanObfuscatedText(`const y = "${b64UrlBrand}";`) || '', /base64-encoded leak/);

  // HTML-entity encoded CJK, yen, and domestic payment leaks
  assert.match(scanObfuscatedText('<p>&#20013;&#25991;</p>') || '', /obfuscated CJK/);
  assert.match(scanObfuscatedText('<p>&#165;100</p>') || '', /obfuscated CNY\/RMB/);
  assert.match(scanObfuscatedText('<p>&#97;&#108;&#105;&#112;&#97;&#121;</p>') || '', /domestic payment/);

  // JS/JSON unicode-escaped & URL-encoded banned domain leaks
  const jsEscaped = BANNED_DOMAINS[0].replace(/^./, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
  assert.match(scanObfuscatedText(`const h = "${jsEscaped}";`) || '', /obfuscated reference/);
  const pctEncoded = encodeURIComponent(BANNED_DOMAINS[0]);
  assert.match(scanObfuscatedText(`href="${pctEncoded}"`) || '', /obfuscated reference/);
});
