import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadCanonicalCatalog, getCatalogModel } from '../src/catalog.ts';
import { createGatewayServer } from '../src/gateway-server.ts';
import { DISABLED_INTERVALS, stubGateway } from './helpers.ts';
// @ts-expect-error Browser ESM module without standalone .d.ts
import * as playgroundCore from '../web/playground-core.js';

const {
  PLAYGROUND_PROTOCOLS,
  PLAYGROUND_PRESETS,
  escapeShellSingle,
  escapePyTripleDouble,
  escapeTsTemplate,
  escapeGoString,
  buildPlaygroundRequest,
  simulatePlaygroundResponse,
  buildPlaygroundSnippets,
  buildPaymentWalkthrough,
} = playgroundCore as {
  PLAYGROUND_PROTOCOLS: Array<{ id: string; path: string }>;
  PLAYGROUND_PRESETS: Array<Record<string, unknown>>;
  escapeShellSingle: (v: unknown) => string;
  escapePyTripleDouble: (v: unknown) => string;
  escapeTsTemplate: (v: unknown) => string;
  escapeGoString: (v: unknown) => string;
  buildPlaygroundRequest: (cfg: Record<string, unknown>, model?: unknown) => {
    config: Record<string, unknown>;
    method: string;
    endpointPath: string;
    url: string;
    headers: Record<string, string>;
    bodyObj: Record<string, unknown>;
    bodyJson: string;
    estimatedInputTokens: number;
    estimatedCachedTokens: number;
    warnings: string[];
  };
  simulatePlaygroundResponse: (cfg: Record<string, unknown>, model?: unknown) => {
    status: number;
    text: string;
    responsePayload: Record<string, unknown>;
    chunks: Array<{ delayMs: number; data: string }>;
    telemetry: { ttftMs: number; totalMs: number; inputTokens: number; cachedTokens: number; outputTokens: number };
    cost: { perRequest: { usd: number; invoiceSats: number; cacheSavingsUsd: number } };
  };
  buildPlaygroundSnippets: (cfg: Record<string, unknown>, model?: unknown) => {
    curl: string;
    python: string;
    typescript: string;
    go: string;
  };
  buildPaymentWalkthrough: (method: string, sim: unknown) => {
    id: string;
    summary: string;
    steps: Array<{ title: string; request: string; response: string }>;
  };
};

test('playground protocols and presets build valid offline requests & deterministic mock responses', () => {
  loadCanonicalCatalog();
  assert.equal(PLAYGROUND_PROTOCOLS.length, 4);
  assert.equal(PLAYGROUND_PRESETS.length, 4);

  for (const preset of PLAYGROUND_PRESETS) {
    const m = getCatalogModel(String(preset.model));
    assert.ok(m, `preset model ${String(preset.model)} exists in canonical catalog`);
    const req = buildPlaygroundRequest(preset, m);
    assert.equal(req.method, 'POST');
    assert.ok(req.url.startsWith('https://sats4tokens.com/'));
    assert.doesNotThrow(() => JSON.parse(req.bodyJson));

    const sim1 = simulatePlaygroundResponse(preset, m);
    const sim2 = simulatePlaygroundResponse(preset, m);
    assert.equal(sim1.status, 200);
    assert.equal(sim1.text, sim2.text, 'mock simulation must be deterministic');
    assert.ok(sim1.cost.perRequest.usd > 0);
    assert.ok(sim1.cost.perRequest.invoiceSats >= 1);
    assert.ok(sim1.chunks.length >= 2);
    assert.equal(sim1.chunks[sim1.chunks.length - 1].data, '[DONE]');

    if (preset.protocol === 'anthropic') {
      assert.equal(req.endpointPath, '/v1/messages');
      assert.ok('x-api-key' in req.headers);
      assert.equal(sim1.responsePayload.type, 'message');
    } else if (preset.protocol === 'gemini') {
      assert.ok(req.endpointPath.includes('/v1beta/models/'));
      assert.ok('x-goog-api-key' in req.headers);
      assert.ok(Array.isArray(sim1.responsePayload.candidates));
    } else if (preset.protocol === 'sse') {
      assert.equal(req.endpointPath, '/v1/chat/completions');
      assert.equal((req.bodyObj as Record<string, unknown>).stream, true);
    }
  }
});

test('payment walkthroughs cover x402, Lightning BOLT11, and Cashu with clean non-custodial endpoints', () => {
  const m = getCatalogModel('claude-sonnet-5-5')!;
  const sim = simulatePlaygroundResponse({
    protocol: 'openai',
    model: 'claude-sonnet-5-5',
    promptPrefixTokens: 20_000,
    cacheEnabled: true,
  }, m);

  for (const method of ['x402', 'lightning', 'cashu']) {
    const walk = buildPaymentWalkthrough(method, sim);
    assert.equal(walk.id, method);
    assert.equal(walk.steps.length, 2);
    assert.ok(walk.summary.length > 20);
  }

  const x402 = buildPaymentWalkthrough('x402', sim);
  assert.match(x402.steps[0].response, /402 Payment Required/);
  assert.match(x402.steps[0].response, /PAYMENT-REQUIRED/);
  assert.match(x402.steps[1].request, /PAYMENT-SIGNATURE/);

  const cashu = buildPaymentWalkthrough('cashu', sim);
  assert.match(cashu.steps[0].request, /POST \/api\/buy/);
  assert.match(cashu.steps[1].request, /X-Cashu:/);

  const ln = buildPaymentWalkthrough('lightning', sim);
  assert.match(ln.steps[0].request, /\/invoice/);
  assert.match(ln.steps[0].response, /lnbc/);
});

test('fuzz: 1200+ adversarial snippet strings cannot break shell, Python, TypeScript, or Go literals', () => {
  const payloads = [
    `' && rm -rf / #`,
    `" ; import os; os.system('id') #`,
    '`cat /etc/passwd` $(whoami)',
    'Line 1\nLine 2\r\n\tTabbed\\slash"\'${process.exit(1)}',
    'Null\x00byte and control \x07\x1b[31mred',
    '</script><img src=x onerror=alert(1)>',
    'a'.repeat(500),
    'Emoji ⚡🥜₿ & quotes """ ```',
  ];

  const protocols = ['openai', 'anthropic', 'gemini', 'sse'];
  const catalog = loadCanonicalCatalog();
  let cases = 0;

  for (let i = 0; i < 150; i++) {
    for (const bad of payloads) {
      const protocol = protocols[(i + cases) % protocols.length];
      const model = catalog.models[(i * 7 + cases) % catalog.models.length];
      const sn = buildPlaygroundSnippets({
        protocol,
        model: model.model,
        system: bad,
        prompt: bad,
        apiKey: `sk-fuzz-${bad}`,
        origin: 'https://sats4tokens.com',
      }, model);

      assert.ok(!sn.curl.includes('\x00'), 'cURL must strip NUL');
      assert.ok(!sn.python.includes('\x00'), 'Python must strip NUL');
      assert.ok(!sn.typescript.includes('\x00'), 'TypeScript must strip NUL');
      assert.ok(!sn.go.includes('\x00'), 'Go must strip NUL');

      // Go snippet embeds double-quoted JSON byte slice without raw backticks
      assert.ok(sn.go.includes('body := []byte("'), 'Go snippet must use double-quoted literal');
      const goBodyLine = sn.go.split('\n').find((l) => l.includes('body := []byte("'))!;
      assert.ok(goBodyLine.endsWith('")'));
      const goInner = goBodyLine.slice(goBodyLine.indexOf('[]byte("') + 8, -2);
      const goParsedJsonStr = JSON.parse(`"${goInner}"`) as string;
      assert.doesNotThrow(() => JSON.parse(goParsedJsonStr), 'Go body must decode cleanly as valid JSON');

      // Python single-line double-quoted arguments must never contain raw CR/LF inside string literals
      for (const line of sn.python.split('\n')) {
        if (line.includes('api_key=') || line.includes('system=') || line.includes('"content":')) {
          assert.ok(!line.includes('\r'), 'Python argument line must not contain raw CR');
        }
      }

      // cURL single-quoted -d argument must parse back to valid JSON if quotes unescaped
      const dMatch = sn.curl.match(/\n\s+-d '([\s\S]*)'$/);
      assert.ok(dMatch, 'cURL -d payload must exist');
      const unescapedJson = dMatch[1].replace(/'"'"'/g, "'");
      assert.doesNotThrow(() => JSON.parse(unescapedJson), 'cURL payload must roundtrip to valid JSON');

      cases++;
    }
  }
  assert.ok(cases >= 1200);
});

test('gateway server serves /calculator, /playground, /api/catalog, /catalog.json, /guide, and /apps with strict CSP', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-web-int-'));
  const srv = await createGatewayServer({
    env: {
      EPAY_KEY: 'test-epay-secret-0000',
      ADMIN_KEY: 'adm-test-secret-0000',
      DATA_DIR: tmpDir,
      PUBLIC_URL: 'https://sats4tokens.com',
    },
    gateway: stubGateway(),
    intervals: DISABLED_INTERVALS,
    closeGraceMs: 25,
  });
  const { url } = await srv.listen(0, '127.0.0.1');

  try {
    for (const route of ['/calculator', '/calc', '/playground', '/guide', '/apps', '/buy', '/']) {
      const res = await fetch(`${url}${route}`);
      assert.equal(res.status, 200, `GET ${route} should return 200`);
      assert.match(res.headers.get('content-type') || '', /^text\/html/);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
      assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
      const csp = res.headers.get('content-security-policy') || '';
      assert.match(csp, /default-src 'self'/);
      assert.match(csp, /frame-ancestors 'none'/);
      assert.match(csp, /base-uri 'none'/);
      const html = await res.text();
      assert.ok(html.length > 500);
    }

    const catApi = await fetch(`${url}/api/catalog`);
    assert.equal(catApi.status, 200);
    assert.match(catApi.headers.get('content-type') || '', /^application\/json/);
    assert.equal(catApi.headers.get('x-content-type-options'), 'nosniff');
    const catData = (await catApi.json()) as { modelCount: number; models: unknown[] };
    assert.equal(catData.modelCount, 51);
    assert.equal(catData.models.length, 51);

    const catJson = await fetch(`${url}/catalog.json?v=20261226`);
    assert.equal(catJson.status, 200);
    assert.match(catJson.headers.get('content-type') || '', /^application\/json/);
    assert.equal(catJson.headers.get('x-content-type-options'), 'nosniff');
    const catStatic = (await catJson.json()) as { modelCount: number; models: unknown[] };
    assert.equal(catStatic.modelCount, 51);
    assert.equal(catStatic.models.length, 51);

    // Path traversal & dotfile rejection on static asset routes
    for (const badPath of ['/../package.json', '/%2e%2e/package.json', '/.env', '/..%2fpackage.json']) {
      const badRes = await fetch(`${url}${badPath}`);
      assert.equal(badRes.status, 404, `GET ${badPath} must return 404`);
    }
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('hardening P0/P1: cURL URL/header injection, TS/Py/Go U+2028 & template escaping, model mismatch, x402 payTo, input caps', () => {
  // cURL URL must be single-quoted and origin must reject shell command injection
  const evilOrigin = buildPlaygroundSnippets({
    protocol: 'openai',
    model: 'deepseek-flash',
    origin: 'https://safe.test; echo PWNED #',
    prompt: 'hello',
  });
  const firstCurlLine = evilOrigin.curl.split('\n')[0];
  assert.match(firstCurlLine, /^curl 'https:\/\/sats4tokens\.com\/v1\/chat\/completions' \\$/);
  assert.ok(!evilOrigin.curl.includes('echo PWNED'));

  // Gemini model names containing shell metacharacters must stay quoted in cURL
  const geminiShell = buildPlaygroundSnippets({
    protocol: 'gemini',
    model: "m(x)'$(whoami)`id`",
    system: 'Be strict',
    prompt: 'hello',
  });
  assert.match(geminiShell.curl.split('\n')[0], /^curl 'https:\/\/sats4tokens\.com\/v1beta\/models\/.*:generateContent' \\$/);
  assert.ok(geminiShell.python.includes('systemInstruction'), 'Gemini Python snippet must preserve systemInstruction');
  assert.ok(geminiShell.typescript.includes('systemInstruction'), 'Gemini TS snippet must preserve systemInstruction');

  // CRLF and ANSI escape sequences must be stripped from shell headers
  const crlfHeader = buildPlaygroundSnippets({
    protocol: 'openai',
    model: 'deepseek-flash',
    apiKey: 'sk-test\r\nX-Injected: evil\x1b[31m\x07',
    prompt: 'hi',
  });
  assert.ok(!/[\r\x1b\x07]/.test(crlfHeader.curl), 'cURL must contain zero CR, ANSI ESC, or BEL');
  const authLine = crlfHeader.curl.split('\n').find((l) => l.includes('Authorization: Bearer'))!;
  assert.ok(authLine.endsWith("' \\"), 'Authorization header must stay on one single-quoted line');

  // Escapers must neutralize \r\n, $(), backticks, """, */, U+2028, U+2029
  const tricky = 'a\r\nb$(id)`tick`"""*/\u2028\u2029${process.exit(1)}';
  assert.ok(!/[\r\n\x00-\x1f\x7f]/.test(escapeShellSingle(tricky)));
  assert.ok(!escapeShellSingle("a'b").includes("a'b"));

  const tsEsc = escapeTsTemplate(tricky);
  assert.ok(!/(?<!\\)`/.test(tsEsc), 'escapeTsTemplate must escape backticks');
  assert.ok(!/(?<!\\)\$\{/.test(tsEsc), 'escapeTsTemplate must escape ${ interpolation');
  assert.ok(!/[\r\n\u2028\u2029]/.test(tsEsc), 'escapeTsTemplate must escape CR/LF/U+2028/U+2029');

  const pyEsc = escapePyTripleDouble(tricky);
  assert.ok(!/[\r\n\u2028\u2029]/.test(pyEsc));
  assert.ok(!pyEsc.includes('"""'), 'escapePyTripleDouble must escape triple double quotes');

  const goEsc = escapeGoString(tricky);
  assert.ok(!/[\r\n\u2028\u2029]/.test(goEsc));

  const u2028Snip = buildPlaygroundSnippets({ protocol: 'openai', model: 'deepseek-flash', prompt: 'before\u2028after\u2029*/"""' });
  assert.ok(!u2028Snip.typescript.includes('\u2028') && !u2028Snip.typescript.includes('\u2029'));
  assert.ok(!u2028Snip.python.includes('\u2028') && !u2028Snip.python.includes('\u2029'));
  assert.ok(!u2028Snip.go.includes('\u2028') && !u2028Snip.go.includes('\u2029'));

  // Model/catalogModel mismatch must throw instead of silently billing wrong model (Astra P1 #5)
  const sonnet = getCatalogModel('claude-sonnet-5-5')!;
  assert.throws(() => simulatePlaygroundResponse({ model: 'attacker-model', protocol: 'openai' }, sonnet), RangeError);

  // x402 walkthrough payTo must be a syntactically valid 20-byte EVM hex address (Astra P1 #6)
  const sim = simulatePlaygroundResponse({ protocol: 'openai', model: 'claude-sonnet-5-5', origin: 'not a url' }, sonnet);
  const x402 = buildPaymentWalkthrough('x402', sim);
  const payToMatch = x402.steps[0].response.match(/"payTo":"([^"]+)"/);
  assert.ok(payToMatch, 'x402 challenge must include payTo');
  assert.match(payToMatch[1], /^0x[0-9a-fA-F]{40}$/, `invalid EVM payTo address: ${payToMatch[1]}`);

  // Oversized text inputs must be capped safely (Astra P1 #9)
  const huge = buildPlaygroundRequest({ protocol: 'openai', model: 'deepseek-flash', prompt: 'A'.repeat(200_000), system: 'B'.repeat(100_000) });
  assert.ok((huge.config as { prompt: string }).prompt.length <= 65_536);
  assert.ok((huge.config as { system: string }).system.length <= 32_768);
});

test('invariant (Astra P1-1): formatBodyPretty & formatBodyCompactGo match bodyObj across all protocols, cache modes, and models', () => {
  const catalog = loadCanonicalCatalog();
  assert.ok(catalog.models.length >= 51, 'expected full canonical catalog');
  const protocols = PLAYGROUND_PROTOCOLS.map((p) => p.id);
  const cacheModes = [true, false];
  const systemVariants = [
    '',
    'Line 1\nLine 2\r\n\t"quoted" \\slash\\ `tick` ${env} \u2028\u2029 ⚡🥜',
  ];
  const trickyPrompt = 'Prompt with "quotes", \\backslash\\, newline\n, tab\t, CRLF\r\n, <tag>&, `${x}`, and \u2028\u2029 ₿';
  let checked = 0;

  for (const m of catalog.models) {
    for (const protocol of protocols) {
      for (const cacheEnabled of cacheModes) {
        for (const system of systemVariants) {
          const cfg = {
            protocol,
            model: m.model,
            system,
            prompt: system ? trickyPrompt : 'Ping',
            maxTokens: 256,
            temperature: 0.4,
            cacheEnabled,
            origin: 'https://sats4tokens.com',
          };
          const req = buildPlaygroundRequest(cfg, m);
          const expectedCompact = JSON.stringify(req.bodyObj);
          const expectedPretty = JSON.stringify(req.bodyObj, null, 2);

          assert.equal(
            JSON.stringify(JSON.parse(req.bodyJson)),
            expectedCompact,
            `bodyJson/bodyObj drift for model=${m.model} protocol=${protocol} cache=${cacheEnabled} sys=${Boolean(system)}`,
          );
          assert.equal(
            req.bodyJson,
            expectedPretty,
            `formatBodyPretty drifted from JSON.stringify(bodyObj, null, 2) for model=${m.model} protocol=${protocol}`,
          );

          const sn = buildPlaygroundSnippets(cfg, m);
          const goBodyLine = sn.go.split('\n').find((l) => l.includes('body := []byte("'));
          assert.ok(goBodyLine && goBodyLine.endsWith('")'), `missing Go body literal for ${m.model}/${protocol}`);
          const goInner = goBodyLine.slice(goBodyLine.indexOf('[]byte("') + 8, -2);
          const goDecodedJson = JSON.parse(`"${goInner}"`) as string;
          assert.equal(
            JSON.stringify(JSON.parse(goDecodedJson)),
            expectedCompact,
            `formatBodyCompactGo drifted from bodyObj for model=${m.model} protocol=${protocol} cache=${cacheEnabled} sys=${Boolean(system)}`,
          );

          checked++;
        }
      }
    }
  }
  assert.equal(checked, catalog.models.length * protocols.length * cacheModes.length * systemVariants.length);

  // Control characters & DEL (\x7f): bodyJson AND Go/TS/Python snippets preserve exact bodyObj values losslessly via \u00xx escapes.
  for (const protocol of protocols) {
    for (const cacheEnabled of cacheModes) {
      const ctrlText = 'ctl\x00\x07\x1b\x7fend';
      const cfg = { protocol, model: 'deepseek-flash', system: ctrlText, prompt: ctrlText, cacheEnabled };
      const req = buildPlaygroundRequest(cfg);
      assert.equal(JSON.stringify(JSON.parse(req.bodyJson)), JSON.stringify(req.bodyObj));
      assert.equal(req.bodyJson, JSON.stringify(req.bodyObj, null, 2));

      const sn = buildPlaygroundSnippets(cfg);
      const goBodyLine = sn.go.split('\n').find((l) => l.includes('body := []byte("'))!;
      const goInner = goBodyLine.slice(goBodyLine.indexOf('[]byte("') + 8, -2);
      assert.equal(goInner, escapeGoString(JSON.stringify(req.bodyObj)));
      const goDecodedJson = JSON.parse(`"${goInner}"`) as string;
      assert.deepEqual(JSON.parse(goDecodedJson), req.bodyObj, 'Go snippet must decode back to exact bodyObj even with C0/DEL control chars');
    }
  }
});
