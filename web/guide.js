// Interactive App Setup Guide (/guide): live model defaults, optional local-only key preview,
// OS switcher, DeepSeek & multi-model picker, and ready-to-copy configs for Claude Desktop, Claude Code,
// Codex CLI, DeepSeek/Qwen/Gemini/Grok/MiniMax, CC Switch, OpenCode, OpenClaw, Cursor/Cline/Chatbox/Open WebUI,
// SDKs, curl, and Image Generation.
import {
  CC_DEFAULT, CC_SMALL, CODEX_DEFAULT, CHAT_DEFAULT,
  pickDefaultModel, pickSmallClaude, copyWithFeedback,
} from '/setup.js?v=20270101';

function readBrandDataset(override) {
  const ds = override ?? (typeof document !== "undefined" ? document.documentElement?.dataset : undefined);
  const name = String(ds?.brandName || "Sats4Tokens").trim() || "Sats4Tokens";
  const tomlName = name.replace(/["\\]/g, "").trim() || "Sats4Tokens";
  const slug = String(ds?.brandSlug || "sats4tokens").replace(/[^a-z0-9_-]/gi, "").toLowerCase() || "sats4tokens";
  const envKey = String(ds?.brandEnvKey || "SATS4TOKENS_API_KEY").replace(/[^A-Z0-9_]/gi, "") || "SATS4TOKENS_API_KEY";
  return { name, tomlName, slug, envKey };
}

function resolveApiBase(base) {
  const origin = typeof location !== "undefined" && location?.origin && location.origin !== "null"
    ? String(location.origin).replace(/\/+$/, "")
    : "";
  const raw = String(base || "").trim();
  if (!raw) return origin ? `${origin}/v1` : "https://sats4tokens.com/v1";
  return raw.replace(/\/+$/, "");
}

function failoverSnippetFor(_toolId, { base, key, model, smallModel, brand } = {}) {
  const b = readBrandDataset(brand);
  const root = resolveApiBase(base).replace(/\/v1\/?$/, "");
  const cfg = {
    name: `${b.name} Backup`,
    category: "claude",
    priority: 2,
    role: "failover",
    failoverOn: [429, 500, 502, 503, 529],
    settingsConfig: {
      env: {
        ANTHROPIC_BASE_URL: root,
        ANTHROPIC_AUTH_TOKEN: String(key || "sk-your-key"),
        ANTHROPIC_MODEL: model || CC_DEFAULT,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: smallModel || CC_SMALL,
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: "4096",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
    },
  };
  return { text: JSON.stringify(cfg, null, 2) };
}

export const GUIDE_APPS = [
  { id: 'claude-code', name: 'Claude Code', tag: 'CLI & IDE Extension (Claude)', protocol: 'anthropic' },
  { id: 'codex', name: 'Codex CLI & App', tag: 'Official CLI (GPT)', protocol: 'openai' },
  { id: 'deepseek-models', name: 'DeepSeek & More', tag: 'All Apps & SDKs', protocol: 'openai' },
  { id: 'cc-switch', name: 'CC Switch', tag: 'Multi-App / Failover', protocol: 'both' },
  { id: 'claude-desktop', name: 'Claude Desktop', tag: 'GUI App (Ready)', protocol: 'anthropic' },
  { id: 'opencode', name: 'OpenCode', tag: 'Claude 5.5 / DeepSeek / Grok', protocol: 'openai' },
  { id: 'openclaw', name: 'OpenClaw', tag: 'Agent Gateway', protocol: 'openai' },
  { id: 'openai-apps', name: 'Cursor, Cline & Chat Apps', tag: 'Claude 5.5 / DeepSeek / Gemini', protocol: 'openai' },
  { id: 'code', name: 'SDKs, curl & Images', tag: 'Anthropic / OpenAI / HTTP', protocol: 'openai' },
];

const APP_IDS = new Set(GUIDE_APPS.map((a) => a.id));

const CLAUDE_SONNET_PREF = ['claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6'];
const DEEPSEEK_PREF = ['deepseek-v4.1-flash-1214', 'deepseek-flash', 'deepseek-v4-pro', 'deepseek-v4.1-flash-uncensored', 'gemini-4-carbon', 'glm-5.4', 'qwen3.8-max'];
const IMAGE_PREF = ['gpt-image-2', 'grok-imagine-image', 'grok-imagine-image-quality'];

export const OTHER_MODEL_PRESETS = [
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
  { id: 'deepseek-v4.1-flash-1214', label: 'DeepSeek V4.1 Flash' },
  { id: 'deepseek-flash', label: 'DeepSeek Flash' },
  { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
  { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon' },
  { id: 'glm-5.4', label: 'GLM 5.4' },
  { id: 'qwen3.8-max', label: 'Qwen 3.8 Max' },
  { id: 'grok-4.7', label: 'Grok 4.7' },
];

export function pickSonnetClaude(list = []) {
  const names = new Set((list || []).map((m) => (typeof m === 'string' ? m : m?.model)).filter(Boolean));
  for (const id of CLAUDE_SONNET_PREF) if (names.has(id)) return id;
  return 'claude-sonnet-5-5';
}

export function pickDeepSeekModel(list = []) {
  const names = new Set((list || []).map((m) => (typeof m === 'string' ? m : m?.model)).filter(Boolean));
  for (const id of DEEPSEEK_PREF) if (names.has(id)) return id;
  if (Array.isArray(list)) {
    const hit = list.find((m) => m?.perCall === undefined && !/^(claude-|gpt-)/i.test(m?.model || ''));
    if (hit?.model) return hit.model;
  }
  return 'deepseek-flash';
}

export function pickImageModel(list = []) {
  const names = new Set((list || []).map((m) => (typeof m === 'string' ? m : m?.model)).filter(Boolean));
  for (const id of IMAGE_PREF) if (names.has(id)) return id;
  if (Array.isArray(list)) {
    const hit = list.find((m) => typeof m?.perCall === 'number' && /image/i.test(m?.model || ''));
    if (hit?.model) return hit.model;
  }
  return 'gpt-image-2';
}

function codeDoubleQuote(v) {
  return String(v ?? '')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function shellDoubleQuote(v) {
  return String(v ?? '').replace(/[\x00-\x1f\x7f\\"$`]/g, (ch) =>
    ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f ? ' ' : `\\${ch}`,
  );
}

function escapeShellSingle(v) {
  return String(v ?? '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/'/g, `'"'"'`);
}

function psSingleQuote(v) {
  return String(v ?? '').replace(/[\x00-\x1f\x7f']/g, (ch) => (ch === "'" ? "''" : ' '));
}

const TOML_ESC = {
  '\\': '\\\\',
  '"': '\\"',
  '\b': '\\b',
  '\t': '\\t',
  '\n': '\\n',
  '\f': '\\f',
  '\r': '\\r',
};

function tomlString(v) {
  return String(v ?? '').replace(/[\\"\x00-\x1f\x7f]/g, (ch) =>
    TOML_ESC[ch] ?? `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/**
 * Pure snippet builder shared by the /guide UI and automated contract tests.
 * Never embeds hardcoded operator domains — derives everything from `base` and `brand`.
 */
export function buildGuideSnippets({
  base,
  key,
  ccModel,
  sonnetModel,
  haikuModel,
  codexModel,
  chatModel,
  otherModel,
  imageModel,
  rail = 'eco',
  brand,
} = {}) {
  const b = readBrandDataset(brand);
  const apiBase = resolveApiBase(base);
  const apiRoot = apiBase.replace(/\/v1\/?$/, '');
  const apiKey = String(key || '').trim() || 'sk-your-key';
  const cc = String(ccModel || '').trim() || CC_DEFAULT;
  const sonnet = String(sonnetModel || '').trim() || 'claude-sonnet-5-5';
  const haiku = String(haikuModel || '').trim() || CC_SMALL;
  const codex = String(codexModel || '').trim() || CODEX_DEFAULT;
  const chat = String(chatModel || '').trim() || CHAT_DEFAULT;
  const other = String(otherModel || '').trim() || chat || 'deepseek-flash';
  const fallbackOther = other === 'deepseek-flash' ? 'qwen3.8-max' : 'deepseek-flash';
  const img = String(imageModel || '').trim() || 'gpt-image-2';

  const claudeCodeBash = [
    `export ANTHROPIC_BASE_URL="${shellDoubleQuote(apiRoot)}"`,
    `export ANTHROPIC_AUTH_TOKEN="${shellDoubleQuote(apiKey)}"`,
    `export ANTHROPIC_MODEL="${shellDoubleQuote(cc)}"`,
    `export ANTHROPIC_DEFAULT_SONNET_MODEL="${shellDoubleQuote(sonnet)}"`,
    `export ANTHROPIC_DEFAULT_HAIKU_MODEL="${shellDoubleQuote(haiku)}"`,
    'export CLAUDE_CODE_MAX_OUTPUT_TOKENS=4096',
    'export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1',
    'claude',
  ].join('\n');

  const claudeCodePowerShell = [
    `$env:ANTHROPIC_BASE_URL = '${psSingleQuote(apiRoot)}'`,
    `$env:ANTHROPIC_AUTH_TOKEN = '${psSingleQuote(apiKey)}'`,
    `$env:ANTHROPIC_MODEL = '${psSingleQuote(cc)}'`,
    `$env:ANTHROPIC_DEFAULT_SONNET_MODEL = '${psSingleQuote(sonnet)}'`,
    `$env:ANTHROPIC_DEFAULT_HAIKU_MODEL = '${psSingleQuote(haiku)}'`,
    "$env:CLAUDE_CODE_MAX_OUTPUT_TOKENS = '4096'",
    "$env:CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'",
    'claude',
  ].join('\n');

  const claudeCodeSettingsJson = JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: apiRoot,
      ANTHROPIC_AUTH_TOKEN: apiKey,
      ANTHROPIC_MODEL: cc,
      ANTHROPIC_DEFAULT_SONNET_MODEL: sonnet,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: haiku,
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: '4096',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    },
  }, null, 2);

  const codexToml = [
    `model_provider = "${tomlString(b.slug)}"`,
    `model = "${tomlString(codex)}"`,
    `review_model = "${tomlString(codex)}"`,
    'model_reasoning_effort = "high"',
    'disable_response_storage = true',
    '',
    `[model_providers.${b.slug}]`,
    `name = "${tomlString(b.tomlName)}"`,
    `base_url = "${tomlString(apiBase)}"`,
    `env_key = "${tomlString(b.envKey)}"`,
    'wire_api = "responses"',
  ].join('\n');

  const codexBash = [
    `mkdir -p ~/.codex && grep -qs '^\\[model_providers\\.${b.slug}\\]' ~/.codex/config.toml || cat >> ~/.codex/config.toml <<'EOF'`,
    '',
    `[model_providers.${b.slug}]`,
    `name = "${b.tomlName}"`,
    `base_url = "${apiBase}"`,
    `env_key = "${b.envKey}"`,
    'wire_api = "responses"',
    'EOF',
    `export ${b.envKey}="${shellDoubleQuote(apiKey)}"`,
    `codex -c model_provider=${b.slug} -m ${codex}`,
  ].join('\n');

  const codexPowerShell = [
    `$codexDir = Join-Path $HOME '.codex'`,
    `New-Item -ItemType Directory -Force -Path $codexDir | Out-Null`,
    `$cfg = Join-Path $codexDir 'config.toml'`,
    `$block = @"`,
    `[model_providers.${b.slug}]`,
    `name = "${b.tomlName}"`,
    `base_url = "${apiBase}"`,
    `env_key = "${b.envKey}"`,
    `wire_api = "responses"`,
    `"@`,
    `if (-not (Test-Path $cfg) -or -not (Select-String -Path $cfg -SimpleMatch '[model_providers.${b.slug}]' -Quiet)) {`,
    `  Add-Content -Path $cfg -Value ("\`n" + $block)`,
    `}`,
    `$env:${b.envKey} = '${psSingleQuote(apiKey)}'`,
    `codex -c model_provider=${b.slug} -m ${codex}`,
  ].join('\n');

  const ccSwitchFailover = failoverSnippetFor('cc-switch', {
    base: apiBase,
    key: apiKey,
    model: cc,
    smallModel: haiku,
    codexModel: codex,
    rail,
    brand,
  }).text;

  // OpenCode supports all-client Claude 5.5 + DeepSeek / Gemini / GLM / Qwen / Grok / MiniMax via OpenAI-compatible API.
  const opencodeModels = {
    [sonnet]: { name: sonnet },
    [cc]: { name: cc },
    [haiku]: { name: haiku },
    [other]: { name: other },
    [fallbackOther]: { name: fallbackOther },
    'gemini-4-carbon': { name: 'gemini-4-carbon' },
    'glm-5.4': { name: 'glm-5.4' },
    'grok-4.7': { name: 'grok-4.7' },
  };
  const opencodeJson = JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    model: `${b.slug}/${other}`,
    provider: {
      [b.slug]: {
        npm: '@ai-sdk/openai-compatible',
        name: b.name,
        options: {
          baseURL: apiBase,
          apiKey: `{env:${b.envKey}}`,
        },
        models: opencodeModels,
      },
    },
  }, null, 2);

  // OpenClaw supports all-client Claude 5.5 + DeepSeek / Gemini / GLM / Qwen / Grok / MiniMax under openai-completions.
  const openclawRaw = [
    { id: sonnet, name: sonnet, input: ['text', 'image'], contextWindow: 200000 },
    { id: cc, name: cc, input: ['text', 'image'], contextWindow: 200000 },
    { id: other, name: other, input: ['text'], contextWindow: 128000 },
    { id: fallbackOther, name: fallbackOther, input: ['text'], contextWindow: 128000 },
    { id: 'gemini-4-carbon', name: 'gemini-4-carbon', input: ['text', 'image'], contextWindow: 200000 },
    { id: 'glm-5.4', name: 'glm-5.4', input: ['text'], contextWindow: 128000 },
    { id: 'grok-4.7', name: 'grok-4.7', input: ['text'], contextWindow: 128000 },
  ];
  const openclawSeen = new Set();
  const openclawModels = openclawRaw.filter((m) => !openclawSeen.has(m.id) && openclawSeen.add(m.id));
  const openclawFallbacks = [...new Set([sonnet, fallbackOther, 'gemini-4-carbon'].filter((id) => id !== other))]
    .slice(0, 2)
    .map((id) => `${b.slug}/${id}`);
  const openclawJson = JSON.stringify({
    agents: {
      defaults: {
        model: {
          primary: `${b.slug}/${other}`,
          fallbacks: openclawFallbacks,
        },
      },
    },
    models: {
      mode: 'merge',
      providers: {
        [b.slug]: {
          baseUrl: apiBase,
          apiKey: `\${${b.envKey}}`,
          api: 'openai-completions',
          models: openclawModels,
        },
      },
    },
  }, null, 2);

  const deepseekFields = [
    'Provider Type: OpenAI Compatible',
    `Base URL:      ${apiBase}`,
    `API Key:       ${apiKey}`,
    `Model:         ${other}`,
  ].join('\n');

  const deepseekCurl = [
    `curl '${escapeShellSingle(apiBase)}/chat/completions' \\`,
    `  -H "Authorization: Bearer ${shellDoubleQuote(apiKey)}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '${escapeShellSingle(JSON.stringify({ model: other, messages: [{ role: 'user', content: 'Reply OK only' }], max_tokens: 32 }))}'`,
  ].join('\n');

  const deepseekPython = [
    'from openai import OpenAI',
    '',
    'client = OpenAI(',
    `    base_url="${apiBase}",`,
    `    api_key="${apiKey}",`,
    '    timeout=120.0,',
    ')',
    '',
    'res = client.chat.completions.create(',
    `    model="${other}",`,
    '    messages=[{"role": "user", "content": "Explain Bitcoin ecash in 2 sentences."}],',
    ')',
    'print(res.choices[0].message.content)',
  ].join('\n');

  const deepseekNode = [
    'import OpenAI from "openai";',
    '',
    'const client = new OpenAI({',
    `  baseURL: "${apiBase}",`,
    `  apiKey: "${apiKey}",`,
    '  timeout: 120_000,',
    '});',
    '',
    'const res = await client.chat.completions.create({',
    `  model: "${other}",`,
    '  messages: [{ role: "user", content: "Reply OK only" }],',
    '});',
    'console.log(res.choices[0].message.content);',
  ].join('\n');

  const openaiAppsFields = [
    `Base URL:  ${apiBase}`,
    `API Key:   ${apiKey}`,
    `Model:     ${other}`,
  ].join('\n');

  const clineJson = JSON.stringify({
    apiProvider: 'openai',
    openAiBaseUrl: apiBase,
    openAiApiKey: apiKey,
    openAiModelId: other,
    anthropicBaseUrl: apiRoot,
    apiKey,
    apiModelId: sonnet,
  }, null, 2);

  const pythonAnthropic = [
    'import anthropic',
    '',
    'client = anthropic.Anthropic(',
    `    base_url="${codeDoubleQuote(apiRoot)}",  # NO /v1`,
    `    api_key="${codeDoubleQuote(apiKey)}",`,
    '    timeout=120.0,',
    ')',
    '',
    'msg = client.messages.create(',
    `    model="${codeDoubleQuote(sonnet)}",`,
    '    max_tokens=1024,',
    '    system=[{"type": "text", "text": "Be concise.", "cache_control": {"type": "ephemeral"}}],',
    '    messages=[{"role": "user", "content": "Reply OK only"}],',
    ')',
    'print(msg.content[0].text)',
  ].join('\n');

  const tsAnthropic = [
    'import Anthropic from "@anthropic-ai/sdk";',
    '',
    'const client = new Anthropic({',
    `  baseURL: "${codeDoubleQuote(apiRoot)}", // NO /v1`,
    `  apiKey: "${codeDoubleQuote(apiKey)}",`,
    '});',
    '',
    'const msg = await client.messages.create({',
    `  model: "${codeDoubleQuote(sonnet)}",`,
    '  max_tokens: 1024,',
    '  system: [{ type: "text", text: "Be concise.", cache_control: { type: "ephemeral" } }],',
    '  messages: [{ role: "user", content: "Reply OK only" }],',
    '});',
    'console.log(msg.content[0]);',
  ].join('\n');

  const curlX402 = [
    '# 1) Create a $1 prepaid key order (Lightning, Cashu, or USDC/USDT)',
    `ORDER=$(curl -s -X POST "${shellDoubleQuote(apiRoot)}/api/buy" \\`,
    '  -H "Content-Type: application/json" \\',
    `  -d '{"money":"1","currency":"usd"}')`,
    '',
    '# 2a) Mint Lightning BOLT11 invoice or 2b) swap Cashu token directly:',
    `# curl -s -X POST "${shellDoubleQuote(apiRoot)}/api/order/<ID>/invoice"`,
    `# curl -s -X POST "${shellDoubleQuote(apiRoot)}/api/order/<ID>/token" -H "Content-Type: application/json" -d '{"token":"cashuB..."}'`,
    '',
    '# 3) Poll order until apiKey appears, then call any supported model:',
    `curl -s "${shellDoubleQuote(apiBase)}/chat/completions" \\`,
    `  -H "Authorization: Bearer ${shellDoubleQuote(apiKey)}" \\`,
    '  -H "Content-Type: application/json" \\',
    `  -d '${JSON.stringify({ model: other, messages: [{ role: 'user', content: 'Reply OK only' }] }).replace(/'/g, `'"'"'`)}'`,
  ].join('\n');

  const curlOpenAI = [
    `curl '${escapeShellSingle(apiBase)}/chat/completions' \\`,
    `  -H "Authorization: Bearer ${shellDoubleQuote(apiKey)}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '${escapeShellSingle(JSON.stringify({ model: other, messages: [{ role: 'user', content: 'Reply OK only' }], max_tokens: 32 }))}'`,
  ].join('\n');

  const curlStreaming = [
    `curl -N '${escapeShellSingle(apiBase)}/chat/completions' \\`,
    `  -H "Authorization: Bearer ${shellDoubleQuote(apiKey)}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '${escapeShellSingle(JSON.stringify({ model: other, stream: true, messages: [{ role: 'user', content: 'Count 1 to 5' }] }))}'`,
  ].join('\n');

  const pythonOpenAI = [
    'from openai import OpenAI',
    '',
    'client = OpenAI(',
    `    base_url="${apiBase}",`,
    `    api_key="${apiKey}",`,
    '    timeout=120.0,',
    ')',
    '',
    'r = client.chat.completions.create(',
    `    model="${other}",`,
    '    messages=[{"role": "user", "content": "Reply OK only"}],',
    ')',
    'print(r.choices[0].message.content)',
  ].join('\n');

  const nodeOpenAI = [
    'import OpenAI from "openai";',
    '',
    'const client = new OpenAI({',
    `  baseURL: "${apiBase}",`,
    `  apiKey: "${apiKey}",`,
    '  timeout: 120_000,',
    '});',
    '',
    'const res = await client.chat.completions.create({',
    `  model: "${other}",`,
    '  messages: [{ role: "user", content: "Reply OK only" }],',
    '});',
    'console.log(res.choices[0].message.content);',
  ].join('\n');

  const curlAnthropic = [
    `curl '${escapeShellSingle(apiRoot)}/v1/messages' \\`,
    `  -H "x-api-key: ${shellDoubleQuote(apiKey)}" \\`,
    '  -H "anthropic-version: 2023-06-01" \\',
    '  -H "Content-Type: application/json" \\',
    `  -d '${escapeShellSingle(JSON.stringify({ model: sonnet, max_tokens: 64, messages: [{ role: 'user', content: 'Reply OK only' }] }))}'`,
  ].join('\n');

  const curlImage = [
    `curl '${escapeShellSingle(apiBase)}/images/generations' \\`,
    `  -H "Authorization: Bearer ${shellDoubleQuote(apiKey)}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '${escapeShellSingle(JSON.stringify({ model: img, prompt: 'A minimalist orange bitcoin icon on a dark background', size: '1024x1024', quality: 'low', n: 1 }))}'`,
  ].join('\n');

  return {
    brand: b,
    apiBase,
    apiRoot,
    apiKey,
    models: { cc, sonnet, haiku, codex, chat, other, image: img },
    claudeCodeBash,
    claudeCodePowerShell,
    claudeCodeSettingsJson,
    codexToml,
    codexBash,
    codexPowerShell,
    ccSwitchFailover,
    opencodeJson,
    openclawJson,
    deepseekFields,
    deepseekCurl,
    deepseekPython,
    deepseekNode,
    openaiAppsFields,
    clineJson,
    pythonAnthropic,
    tsAnthropic,
    curlAnthropic,
    curlOpenAI,
    curlStreaming,
    pythonOpenAI,
    nodeOpenAI,
    curlX402,
    curlImage,
  };
}

function resolveInitialApp() {
  if (typeof location === 'undefined') return 'claude-code';
  const param = new URLSearchParams(location.search).get('app')?.trim().toLowerCase();
  if (param && APP_IDS.has(param)) return param;
  const hash = location.hash.replace(/^#/, '').trim().toLowerCase();
  if (hash && APP_IDS.has(hash)) return hash;
  return 'claude-code';
}

function readSavedChatKey() {
  try {
    const raw = localStorage.getItem('s4t-chat-key');
    if (!raw) return '';
    const parsed = JSON.parse(raw);
    return typeof parsed === 'string' && parsed.trim() ? parsed.trim() : '';
  } catch {
    return '';
  }
}

export function mountGuide() {
  if (typeof document === 'undefined') return;
  const rootEl = document.querySelector('#guide-root');
  if (!rootEl) return;

  const $ = (s) => document.querySelector(s);
  const apiBase = document.documentElement.dataset.apiBaseUrlExplicit === '1' && document.documentElement.dataset.apiBaseUrl
    ? document.documentElement.dataset.apiBaseUrl
    : `${location.origin}/v1`;

  const state = {
    app: resolveInitialApp(),
    os: /win/i.test(navigator.platform || navigator.userAgent || '') ? 'win' : 'unix',
    key: '',
    ccModel: CC_DEFAULT,
    sonnetModel: 'claude-sonnet-5-5',
    haikuModel: CC_SMALL,
    codexModel: CODEX_DEFAULT,
    chatModel: CHAT_DEFAULT,
    otherModel: 'deepseek-flash',
    imageModel: 'gpt-image-2',
  };

  function setActiveApp(appId, updateUrl = true) {
    if (!APP_IDS.has(appId)) return;
    state.app = appId;
    for (const btn of document.querySelectorAll('#app-tabs [data-app]')) {
      const on = btn.dataset.app === appId;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-selected', String(on));
    }
    for (const panel of document.querySelectorAll('.app-panel[data-panel]')) {
      panel.hidden = panel.dataset.panel !== appId;
    }
    if (updateUrl) {
      try {
        const u = new URL(location.href);
        u.searchParams.set('app', appId);
        history.replaceState(null, '', u.pathname + u.search + u.hash);
      } catch {}
    }
  }

  function setOs(os) {
    state.os = os === 'win' ? 'win' : 'unix';
    for (const btn of document.querySelectorAll('[data-os-switch]')) {
      const on = btn.dataset.osSwitch === state.os;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', String(on));
    }
    renderSnippets();
  }

  function setOtherModel(modelId) {
    const clean = String(modelId || '').trim();
    if (!clean) return;
    state.otherModel = clean;
    for (const chip of document.querySelectorAll('#other-model-chips [data-other-model]')) {
      const on = chip.dataset.otherModel === clean;
      chip.classList.toggle('on', on);
      chip.setAttribute('aria-pressed', String(on));
    }
    const sel = $('#guide-chat-model');
    if (sel && [...sel.options].some((o) => o.value === clean)) sel.value = clean;
    renderSnippets();
  }

  function setField(id, text) {
    const el = document.getElementById(id);
    if (!el) return;
    if ('value' in el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT')) {
      el.value = text;
      if (el.tagName === 'TEXTAREA') {
        el.rows = Math.min(24, Math.max(3, text.split('\n').length + 1));
      }
    } else {
      el.textContent = text;
    }
  }

  function renderSnippets() {
    const s = buildGuideSnippets({
      base: apiBase,
      key: state.key,
      ccModel: state.ccModel,
      sonnetModel: state.sonnetModel,
      haikuModel: state.haikuModel,
      codexModel: state.codexModel,
      chatModel: state.chatModel,
      otherModel: state.otherModel,
      imageModel: state.imageModel,
    });

    // Quick-copy endpoint cards & inline endpoint references
    setField('val-api-root', s.apiRoot);
    setField('val-api-base', s.apiBase);
    for (const el of document.querySelectorAll("[data-dyn-root]")) el.textContent = s.apiRoot;
    for (const el of document.querySelectorAll("[data-dyn-base]")) el.textContent = s.apiBase;

    // Claude Desktop fields
    setField('cd-provider-name', s.brand.name);
    setField('cd-base-url', s.apiRoot);
    setField('cd-models', `${s.models.cc} / ${s.models.sonnet} / ${s.models.haiku}`);

    // Claude Code
    setField('cc-cmd', state.os === 'win' ? s.claudeCodePowerShell : s.claudeCodeBash);
    setField('cc-settings-json', s.claudeCodeSettingsJson);

    // Codex
    setField('codex-cmd', state.os === 'win' ? s.codexPowerShell : s.codexBash);
    setField('codex-toml', s.codexToml);
    setField('codex-base-url', s.apiBase);
    setField('codex-model-val', s.models.codex);

    // DeepSeek & Other Models
    setField('ds-fields', s.deepseekFields);
    setField('ds-curl', s.deepseekCurl);
    setField('ds-python', s.deepseekPython);
    setField('ds-node', s.deepseekNode);

    // CC Switch
    setField('ccs-claude-url', s.apiRoot);
    setField('ccs-claude-model', s.models.cc);
    setField('ccs-codex-url', s.apiBase);
    setField('ccs-codex-model', s.models.codex);
    setField('ccs-failover-json', s.ccSwitchFailover);

    // OpenCode
    setField('opencode-env', `export ${s.brand.envKey}="${shellDoubleQuote(s.apiKey)}"`);
    setField('opencode-json', s.opencodeJson);

    // OpenClaw
    setField('openclaw-env', `${s.brand.envKey}=${s.apiKey}`);
    setField('openclaw-json', s.openclawJson);

    // OpenAI-compatible apps
    setField('oai-fields', s.openaiAppsFields);
    setField('cline-json', s.clineJson);

    // SDKs, curl & images
    setField('py-anthropic', s.pythonAnthropic);
    setField('ts-anthropic', s.tsAnthropic);
    setField('curl-anthropic', s.curlAnthropic);
    setField('curl-openai', s.curlOpenAI);
    setField('curl-streaming', s.curlStreaming);
    setField('py-openai', s.pythonOpenAI);
    setField('node-openai', s.nodeOpenAI);
    setField('curl-x402', s.curlX402);
    setField('curl-image', s.curlImage);

    // Model cheat sheet
    setField('tbl-cc-main', s.models.cc);
    setField('tbl-cc-sonnet', s.models.sonnet);
    setField('tbl-cc-haiku', s.models.haiku);
    setField('tbl-codex-main', s.models.codex);
    setField('tbl-chat-fast', s.models.other);
    setField('tbl-image-main', s.models.image);

    // Live indicator on customizer
    const status = $('#custom-key-status');
    if (status) {
      status.textContent = state.key
        ? 'Using your pasted key locally in this browser (never sent anywhere).'
        : 'Showing placeholder sk-your-key — paste your key above to prefill every snippet.';
    }
  }

  // Wire app tabs
  for (const btn of document.querySelectorAll('#app-tabs [data-app]')) {
    btn.addEventListener('click', () => setActiveApp(btn.dataset.app));
  }
  for (const link of document.querySelectorAll('[data-jump-app]')) {
    link.addEventListener('click', (e) => {
      const target = link.dataset.jumpApp;
      if (target && APP_IDS.has(target)) {
        e.preventDefault();
        setActiveApp(target);
        document.getElementById('app-tabs')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });
  }

  // Wire OS switchers
  for (const btn of document.querySelectorAll('[data-os-switch]')) {
    btn.addEventListener('click', () => setOs(btn.dataset.osSwitch));
  }

  // Wire DeepSeek & Other Models chips
  for (const chip of document.querySelectorAll('#other-model-chips [data-other-model]')) {
    chip.addEventListener('click', () => setOtherModel(chip.dataset.otherModel));
  }

  // Wire key input + optional saved browser key
  const keyInput = $('#guide-key');
  const savedKeyBtn = $('#use-saved-key');
  const clearKeyBtn = $('#clear-guide-key');
  const saved = readSavedChatKey();
  if (saved && savedKeyBtn) {
    savedKeyBtn.hidden = false;
    savedKeyBtn.addEventListener('click', () => {
      state.key = saved;
      if (keyInput) keyInput.value = saved;
      if (clearKeyBtn) clearKeyBtn.hidden = false;
      renderSnippets();
    });
  }
  if (keyInput) {
    keyInput.addEventListener('input', () => {
      state.key = keyInput.value.trim();
      if (clearKeyBtn) clearKeyBtn.hidden = !state.key;
      renderSnippets();
    });
  }
  if (clearKeyBtn) {
    clearKeyBtn.addEventListener('click', () => {
      state.key = '';
      if (keyInput) keyInput.value = '';
      clearKeyBtn.hidden = true;
      renderSnippets();
    });
  }

  // Wire model selectors
  const ccSelect = $('#guide-cc-model');
  const codexSelect = $('#guide-codex-model');
  const chatSelect = $('#guide-chat-model');
  if (ccSelect) ccSelect.addEventListener('change', () => { state.ccModel = ccSelect.value; renderSnippets(); });
  if (codexSelect) codexSelect.addEventListener('change', () => { state.codexModel = codexSelect.value; renderSnippets(); });
  if (chatSelect) {
    chatSelect.addEventListener('change', () => {
      state.chatModel = chatSelect.value;
      state.otherModel = chatSelect.value;
      for (const chip of document.querySelectorAll('#other-model-chips [data-other-model]')) {
        const on = chip.dataset.otherModel === state.otherModel;
        chip.classList.toggle('on', on);
        chip.setAttribute('aria-pressed', String(on));
      }
      renderSnippets();
    });
  }

  // Wire all copy buttons via data-copy-target
  for (const btn of document.querySelectorAll('[data-copy-target]')) {
    btn.addEventListener('click', () => {
      const targetId = btn.dataset.copyTarget;
      const el = targetId ? document.getElementById(targetId) : null;
      if (!el) return;
      const source = el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ? el : (el.textContent || '').trim();
      void copyWithFeedback(source, btn);
      if (typeof window.s4tTrackSetupCopy === 'function') window.s4tTrackSetupCopy();
    });
  }

  void import('/shop.js?v=20270101')
    .then((m) => m.mountKeyDrawer?.(document.getElementById('existing-key-drawer')))
    .catch(() => {});
  void import('/error-doctor.js?v=20270101')
    .then((m) => m.mountErrorDoctor?.(document.getElementById('error-doctor-root')))
    .catch(() => {});

  // Wire persistent verification checklist
  const CHECK_KEY = 's4t-guide-checks';
  let savedChecks = {};
  try { savedChecks = JSON.parse(localStorage.getItem(CHECK_KEY) || '{}') || {}; } catch {}
  for (const box of document.querySelectorAll('#guide-checklist input[type="checkbox"][data-check-id]')) {
    const cid = box.dataset.checkId;
    if (cid && savedChecks[cid]) box.checked = true;
    box.addEventListener('change', () => {
      if (!cid) return;
      savedChecks[cid] = box.checked;
      try { localStorage.setItem(CHECK_KEY, JSON.stringify(savedChecks)); } catch {}
    });
  }

  // Initial render before live models arrive
  setActiveApp(state.app, false);
  setOs(state.os);

  // Hydrate model selectors from live /api/models only when shop is enabled (fallback cleanly to canonical /catalog.json)
  fetch('/api/shop')
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null)
    .then((shopInfo) => (shopInfo && shopInfo.enabled
      ? fetch('/api/models').then((r) => (r.ok ? r.json() : null)).catch(() => null)
      : null))
    .then((live) => (Array.isArray(live) && live.length ? live : fetch('/catalog.json?v=20270101').then((c) => (c.ok ? c.json() : null))))
    .catch(() => fetch('/catalog.json?v=20270101').then((c) => (c.ok ? c.json() : null)))
    .then((d) => {
      const list = Array.isArray(d) ? d : d?.models;
      if (!Array.isArray(list) || !list.length) return;
      state.ccModel = pickDefaultModel('claude-code', list);
      state.sonnetModel = pickSonnetClaude(list);
      state.haikuModel = pickSmallClaude(list);
      state.codexModel = pickDefaultModel('codex', list);
      state.otherModel = pickDeepSeekModel(list);
      state.chatModel = state.otherModel;
      state.imageModel = pickImageModel(list);

      const fillSelect = (sel, items, current) => {
        if (!sel || !items.length) return;
        sel.replaceChildren(...items.map((id) => {
          const opt = document.createElement('option');
          opt.value = id;
          opt.textContent = id;
          return opt;
        }));
        sel.value = items.includes(current) ? current : items[0];
      };

      const claudeModels = list
        .filter((m) => m?.perCall === undefined && (m?.endpoints?.includes('anthropic') || /^claude-/i.test(m?.model || '')))
        .map((m) => m.model);
      const gptModels = list
        .filter((m) => m?.perCall === undefined && /^gpt-/i.test(m?.model || ''))
        .map((m) => m.model);
      // Populate all-client models (Claude 5.5 + DeepSeek/Gemini/GLM/Qwen/Grok/MiniMax; exclude Codex-only GPT)
      const generalModels = list
        .filter((m) => m?.perCall === undefined && m?.model && !/^(gpt-|codex-)/i.test(m.model))
        .map((m) => m.model);
      const fallbackAll = list.filter((m) => m?.perCall === undefined && m?.model).map((m) => m.model);
      const chatList = generalModels.length ? generalModels : fallbackAll;

      fillSelect(ccSelect, claudeModels, state.ccModel);
      fillSelect(codexSelect, gptModels, state.codexModel);
      fillSelect(chatSelect, chatList, state.otherModel);

      if (ccSelect?.value) state.ccModel = ccSelect.value;
      if (codexSelect?.value) state.codexModel = codexSelect.value;
      if (chatSelect?.value) {
        state.chatModel = chatSelect.value;
        state.otherModel = chatSelect.value;
      }

      const liveSet = new Set(chatList);
      const chipsWrap = $('#other-model-chips');
      if (chipsWrap) {
        const availablePresets = OTHER_MODEL_PRESETS.filter((p) => liveSet.has(p.id));
        const shown = availablePresets.length ? availablePresets : OTHER_MODEL_PRESETS;
        chipsWrap.replaceChildren(...shown.map((p) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'guide-chip' + (p.id === state.otherModel ? ' on' : '');
          b.dataset.otherModel = p.id;
          b.setAttribute('aria-pressed', String(p.id === state.otherModel));
          b.textContent = `${p.label} (${p.id})`;
          b.addEventListener('click', () => setOtherModel(p.id));
          return b;
        }));
      }
      renderSnippets();
    })
    .catch(() => {});
}

if (typeof document !== 'undefined') {
  mountGuide();
}
