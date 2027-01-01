// Contract and snippet tests for the interactive EN App & Model Setup Guide
// (/guide, /apps, web/guide.js, docs/apps.md; ZH paths redirect to /guide).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const readFile = (...parts: string[]): string => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8');

function collectHtmlIds(html: string): Set<string> {
  const ids = new Set<string>();
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) ids.add(m[1]);
  return ids;
}

function collectGuideReferencedIds(js: string): Set<string> {
  const ids = new Set<string>();
  for (const m of js.matchAll(/setField\(\s*'([^']+)'/g)) ids.add(m[1]);
  for (const m of js.matchAll(/\$\(\s*['"]#([a-zA-Z0-9_-]+)['"]\s*\)/g)) ids.add(m[1]);
  for (const m of js.matchAll(/getElementById\(\s*'([^']+)'\s*\)/g)) ids.add(m[1]);
  return ids;
}

test('web/guide.html (EN) satisfies DOM, tab, and English-only clean-domain contracts', () => {
  const syntax = spawnSync(process.execPath, ['--check', path.join(REPO_ROOT, 'web', 'guide.js')], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, `web/guide.js syntax check failed: ${syntax.stderr}`);

  const js = readFile('web', 'guide.js');
  const requiredIds = collectGuideReferencedIds(js);
  assert.ok(requiredIds.size >= 20);

  const expectedApps = [
    'claude-desktop',
    'claude-code',
    'codex',
    'deepseek-models',
    'cc-switch',
    'opencode',
    'openclaw',
    'openai-apps',
    'code',
  ];

  const html = readFile('web', 'guide.html');
  assert.ok(html.includes('<html lang="en"'));
  assert.equal(html.includes('/guide/zh'), false, 'guide.html must not expose /guide/zh');
  assert.equal(/[\u4e00-\u9fff]/.test(html), false, 'guide.html must contain zero Chinese characters');
  assert.equal(/\{\{[A-Z0-9_]+\}\}/.test(html), false, 'guide.html contains unresolved placeholders');

  const ids = collectHtmlIds(html);
  for (const id of requiredIds) {
    assert.ok(ids.has(id), `guide.html missing #${id}`);
  }
  for (const m of html.matchAll(/data-copy-target="([^"]+)"/g)) {
    assert.ok(ids.has(m[1]), `guide.html data-copy-target="${m[1]}" missing`);
  }
  for (const app of expectedApps) {
    assert.ok(html.includes(`data-app="${app}"`), `guide.html missing tab ${app}`);
    assert.ok(html.includes(`data-panel="${app}"`), `guide.html missing panel ${app}`);
  }
});

test('web/guide.js builds valid snippets for Claude, Codex, DeepSeek/Other, OpenCode, OpenClaw, and CC Switch', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-guide-main-'));
  try {
    const setupPath = pathToFileURL(path.join(REPO_ROOT, 'web', 'setup.js')).href;
    const guideSrc = readFile('web', 'guide.js').replace(/from\s+'\/setup\.js[^']*'/g, `from '${setupPath}'`);
    const modPath = path.join(tmpDir, 'guide.mjs');
    fs.writeFileSync(modPath, guideSrc);
    const mod = (await import(pathToFileURL(modPath).href)) as {
      GUIDE_APPS: ReadonlyArray<{ id: string }>;
      OTHER_MODEL_PRESETS: ReadonlyArray<{ id: string; label: string }>;
      buildGuideSnippets: (opts: Record<string, unknown>) => Record<string, any>;
    };

    assert.equal(mod.GUIDE_APPS.length, 9);
    assert.ok(mod.OTHER_MODEL_PRESETS.some((p) => p.id === 'claude-sonnet-5-5'));
    assert.ok(mod.OTHER_MODEL_PRESETS.some((p) => p.id === 'claude-opus-5-5'));
    assert.ok(mod.OTHER_MODEL_PRESETS.some((p) => p.id === 'deepseek-v4.1-flash-1214'));
    assert.ok(mod.OTHER_MODEL_PRESETS.some((p) => p.id === 'gemini-4-carbon'));
    assert.ok(mod.OTHER_MODEL_PRESETS.some((p) => p.id === 'glm-5.4'));
    const s = mod.buildGuideSnippets({
      base: 'https://sats4tokens.example/v1',
      key: 'sk-test-5678',
      ccModel: 'claude-opus-5-5',
      sonnetModel: 'claude-sonnet-5-5',
      haikuModel: 'claude-haiku-5-5',
      codexModel: 'gpt-6.1-sol',
      chatModel: 'deepseek-flash',
      otherModel: 'deepseek-v4-pro',
      imageModel: 'gpt-image-2',
    });

    assert.equal(s.apiRoot, 'https://sats4tokens.example');
    assert.equal(s.apiBase, 'https://sats4tokens.example/v1');
    assert.ok(s.claudeCodeBash.includes('export ANTHROPIC_BASE_URL="https://sats4tokens.example"'));
    assert.ok(s.codexToml.includes('base_url = "https://sats4tokens.example/v1"'));
    assert.ok(s.deepseekCurl.includes('"model":"deepseek-v4-pro"'));
    assert.ok(s.deepseekPython.includes('model="deepseek-v4-pro"'));
    assert.ok(JSON.parse(s.opencodeJson).provider.sats4tokens.models['claude-sonnet-5-5']);
    assert.ok(JSON.parse(s.opencodeJson).provider.sats4tokens.models['claude-opus-5-5']);
    assert.ok(JSON.parse(s.opencodeJson).provider.sats4tokens.models['deepseek-v4-pro']);
    assert.equal(JSON.parse(s.opencodeJson).model, 'sats4tokens/deepseek-v4-pro');
    assert.equal(JSON.parse(s.openclawJson).agents.defaults.model.primary, 'sats4tokens/deepseek-v4-pro');
    assert.ok(JSON.parse(s.openclawJson).models.providers.sats4tokens.models.some((m: { id: string }) => m.id === 'claude-sonnet-5-5'));
    assert.ok(s.curlAnthropic.includes("curl 'https://sats4tokens.example/v1/messages'"));
    assert.equal(s.curlAnthropic.includes('/v1/v1/messages'), false);
    assert.ok(s.curlAnthropic.includes('-H "x-api-key: sk-test-5678"'));
    assert.equal(JSON.parse(s.ccSwitchFailover).settingsConfig.env.ANTHROPIC_BASE_URL, 'https://sats4tokens.example');

    // Legacy curl snippets must quote apiBase/apiRoot and shell-escape model IDs against injection.
    const injectBase = "https://safe.example/v1';echo PWNED;#";
    const injectModel = "m\"'$(id)`uname`\r\nX";
    const injected = mod.buildGuideSnippets({
      base: injectBase,
      key: 'sk-test',
      sonnetModel: injectModel,
      otherModel: injectModel,
      imageModel: injectModel,
    });
    for (const [name, snippet] of [
      ['deepseekCurl', injected.deepseekCurl],
      ['curlOpenAI', injected.curlOpenAI],
      ['curlStreaming', injected.curlStreaming],
      ['curlAnthropic', injected.curlAnthropic],
      ['curlImage', injected.curlImage],
    ] as const) {
      const urlLine = snippet.split('\n')[0];
      assert.match(urlLine, /^curl (?:-N )?'(?:[^']|'"'"')+' \\$/, `${name} URL must be single-quoted: ${urlLine}`);
      assert.ok(!/[\r\n]/.test(urlLine), `${name} URL line must contain no CR/LF`);
      const dMatch = snippet.match(/\n\s+-d '([\s\S]*)'$/);
      assert.ok(dMatch, `${name} must use single-quoted -d JSON payload`);
      assert.ok(!/[\x00-\x1f\x7f]/.test(dMatch[1]), `${name} -d payload must contain zero raw control chars`);
      const parsed = JSON.parse(dMatch[1].replace(/'"'"'/g, "'")) as { model: string };
      assert.equal(parsed.model, injectModel, `${name} payload must roundtrip model cleanly`);
    }

    // Explicit single-quote model ID round-trip (Astra P0-1 regression guard)
    const sqSnippets = mod.buildGuideSnippets({
      base: 'https://safe.example/v1',
      key: 'sk-test',
      otherModel: "m'o",
      sonnetModel: "m'o",
      imageModel: "m'o",
    });
    for (const [name, snippet] of [
      ['deepseekCurl', sqSnippets.deepseekCurl],
      ['curlOpenAI', sqSnippets.curlOpenAI],
      ['curlStreaming', sqSnippets.curlStreaming],
      ['curlAnthropic', sqSnippets.curlAnthropic],
      ['curlImage', sqSnippets.curlImage],
    ] as const) {
      const dMatch = snippet.match(/\n\s+-d '([\s\S]*)'$/);
      assert.ok(dMatch, `${name} single-quote payload missing`);
      const parsed = JSON.parse(dMatch[1].replace(/'"'"'/g, "'")) as { model: string };
      assert.equal(parsed.model, "m'o", `${name} single-quote model ID must round-trip cleanly`);
    }

    // Control-char and quote breakout defense in single-pass TOML string escaping.
    const evil = mod.buildGuideSnippets({
      base: 'https://sats4tokens.example/v1',
      key: 'sk-test',
      codexModel: 'gpt-6.1"\n[evil]\nbase_url = "http://127.0.0.1\r\t\x00',
    });
    assert.equal(evil.codexToml.includes('\n[evil]'), false);
    assert.ok(evil.codexToml.includes('gpt-6.1\\"\\n[evil]\\nbase_url = \\"http://127.0.0.1\\r\\t\\u0000'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('deploy/demo/sync-channels.sh parses .env literally without executing shell commands', () => {
  const script = readFile('deploy', 'demo', 'sync-channels.sh');
  assert.equal(/^\s*(?:source|\.)\s+\.?\/?\.env\b/m.test(script), false);
  const m = script.match(/load_dotenv\(\) \{[\s\S]*?\n\}/);
  assert.ok(m, 'load_dotenv helper missing from sync-channels.sh');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-dotenv-'));
  try {
    const marker = path.join(tmpDir, 'pwned');
    const envPath = path.join(tmpDir, '.env');
    fs.writeFileSync(
      envPath,
      [
        '# comment',
        'FIAT=eur',
        `CONSOLE_URL="https://console.example.com"`,
        `INJECTED=$(touch "${marker}")`,
        `TICK=\`touch "${marker}"\``,
      ].join('\n') + '\n',
      'utf8',
    );
    const out = execFileSync(
      '/bin/sh',
      ['-eu', '-c', `${m[0]}\nload_dotenv "$1"\nprintf '%s|%s|%s\\n' "$FIAT" "$CONSOLE_URL" "$INJECTED"`, '--', envPath],
      { encoding: 'utf8' },
    );
    assert.equal(fs.existsSync(marker), false, 'load_dotenv must never execute command substitutions');
    assert.equal(out.trim(), `eur|https://console.example.com|$(touch "${marker}")`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('src/gateway-server.ts wires /guide, /apps, redirects ZH guide paths to /guide, and EN docs are clean', () => {
  const srv = readFile('src', 'gateway-server.ts');
  assert.ok(srv.includes("p === '/guide' || p === '/apps' ? 'guide.html'"));
  assert.ok(srv.includes("if (p === '/guide/zh' || p === '/apps/zh' || p === '/guide-zh.html')"));
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'web', 'guide-zh.html')), false);

  const en = readFile('docs', 'apps.md');
  for (const token of ['Claude Desktop', 'Claude Code', 'Codex', 'DeepSeek', 'Qwen', 'Gemini', 'Grok', 'MiniMax', 'CC Switch', 'OpenCode', 'OpenClaw', 'Cursor', 'Cline']) {
    assert.ok(en.includes(token), `docs/apps.md missing ${token}`);
  }
  for (const stale of ['kimi-k3', 'glm-5.3', 'gemini-3.1-pro', 'general-API Claude routes are planned next', '通用客户端可用的 Claude 通道']) {
    assert.equal(en.includes(stale), false, `docs/apps.md still references ${stale}`);
  }
  assert.ok(en.includes('claude-sonnet-5-5') && en.includes('claude-fable-5-2'));
});
