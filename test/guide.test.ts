// Contract and snippet tests for the interactive EN/ZH App & Model Setup Guide
// (/guide, /guide/zh, /apps, /apps/zh, web/guide.js, docs/apps.md, docs/apps.zh.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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

test('web/guide.html (EN) and web/guide-zh.html (ZH) satisfy DOM, tab, and i18n contracts', () => {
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

  for (const [file, lang, altHref] of [
    ['guide.html', 'en', '/guide/zh'],
    ['guide-zh.html', 'zh-CN', '/guide'],
  ] as const) {
    const html = readFile('web', file);
    assert.ok(html.includes(`<html lang="${lang}"`));
    assert.ok(html.includes(`href="${altHref}"`));
    assert.equal(/\{\{[A-Z0-9_]+\}\}/.test(html), false, `${file} contains unresolved placeholders`);

    const ids = collectHtmlIds(html);
    for (const id of requiredIds) {
      assert.ok(ids.has(id), `${file} missing #${id}`);
    }
    for (const m of html.matchAll(/data-copy-target="([^"]+)"/g)) {
      assert.ok(ids.has(m[1]), `${file} data-copy-target="${m[1]}" missing`);
    }
    for (const app of expectedApps) {
      assert.ok(html.includes(`data-app="${app}"`), `${file} missing tab ${app}`);
      assert.ok(html.includes(`data-panel="${app}"`), `${file} missing panel ${app}`);
    }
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
    assert.ok(s.curlAnthropic.includes('curl https://sats4tokens.example/v1/messages'));
    assert.equal(s.curlAnthropic.includes('/v1/v1/messages'), false);
    assert.ok(s.curlAnthropic.includes('-H "x-api-key: sk-test-5678"'));
    assert.equal(JSON.parse(s.ccSwitchFailover).settingsConfig.env.ANTHROPIC_BASE_URL, 'https://sats4tokens.example');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('src/gateway-server.ts wires /guide, /guide/zh, /apps, /apps/zh and EN/ZH docs exist with cross-links', () => {
  const srv = readFile('src', 'gateway-server.ts');
  assert.ok(srv.includes("p === '/guide' || p === '/apps' ? 'guide.html'"));
  assert.ok(srv.includes("p === '/guide/zh' || p === '/apps/zh' ? 'guide-zh.html'"));

  const en = readFile('docs', 'apps.md');
  const zh = readFile('docs', 'apps.zh.md');
  for (const token of ['Claude Desktop', 'Claude Code', 'Codex', 'DeepSeek', 'Qwen', 'Gemini', 'Grok', 'MiniMax', 'CC Switch', 'OpenCode', 'OpenClaw', 'Cursor', 'Cline']) {
    assert.ok(en.includes(token), `docs/apps.md missing ${token}`);
    assert.ok(zh.includes(token), `docs/apps.zh.md missing ${token}`);
  }
  for (const stale of ['kimi-k3', 'glm-5.3', 'gemini-3.1-pro', 'general-API Claude routes are planned next', '通用客户端可用的 Claude 通道']) {
    assert.equal(en.includes(stale), false, `docs/apps.md still references ${stale}`);
    assert.equal(zh.includes(stale), false, `docs/apps.zh.md still references ${stale}`);
  }
  assert.ok(en.includes('claude-sonnet-5-5') && en.includes('claude-fable-5-2'));
  assert.ok(zh.includes('claude-sonnet-5-5') && zh.includes('claude-fable-5-2'));
  assert.ok(en.includes('apps.zh.md'));
  assert.ok(zh.includes('apps.md'));
});
