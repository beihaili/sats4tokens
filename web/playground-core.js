// Pure offline API playground request builder, deterministic mock responder, SSE chunker,
// cost estimator, 4-language snippet generator, and x402 / Lightning / Cashu walkthroughs.
import { computeModelCost, fmtUsd, fmtSats, DEFAULT_BTC_USD, DEFAULT_USD_PER_EUR } from './calc-core.js?v=20270101';

export const PLAYGROUND_PROTOCOLS = Object.freeze([
  { id: 'openai', label: 'OpenAI Chat Completions', method: 'POST', path: '/v1/chat/completions', authHeader: 'Authorization: Bearer sk-your-key' },
  { id: 'anthropic', label: 'Anthropic Messages', method: 'POST', path: '/v1/messages', authHeader: 'x-api-key: sk-your-key' },
  { id: 'gemini', label: 'Gemini Native', method: 'POST', path: '/v1beta/models/{model}:generateContent', authHeader: 'x-goog-api-key: sk-your-key' },
  { id: 'sse', label: 'Streaming SSE Preview', method: 'POST', path: '/v1/chat/completions', authHeader: 'Authorization: Bearer sk-your-key' },
]);

export const PLAYGROUND_PRESETS = Object.freeze([
  {
    id: 'cache-refactor',
    name: 'Claude Code Refactor (Warm Cache)',
    protocol: 'anthropic',
    model: 'claude-sonnet-5-5',
    system: 'You are a careful TypeScript systems engineer. Return unified diffs and point out concurrency hazards.',
    prompt: 'Review our write-ahead ledger settle() path for crash-safe idempotency when the Cashu mint times out mid-swap.',
    promptPrefixTokens: 18_500,
    maxTokens: 1024,
    temperature: 0.2,
    cacheEnabled: true,
  },
  {
    id: 'openai-json',
    name: 'Tool / JSON Extraction',
    protocol: 'openai',
    model: 'deepseek-flash',
    system: 'Respond with valid JSON only matching {"verdict":"pass"|"warn","reasons":string[]}.',
    prompt: 'Summarize the latency and cache hit rate of an upstream proxy returning cached_tokens=1920 out of 2200 input tokens.',
    promptPrefixTokens: 2_200,
    maxTokens: 512,
    temperature: 0.1,
    cacheEnabled: true,
  },
  {
    id: 'gemini-native',
    name: 'Gemini Native Context Audit',
    protocol: 'gemini',
    model: 'gemini-4-carbon',
    system: 'Analyze multi-file architecture tradeoffs concisely with bullet points.',
    prompt: 'Compare watch-only Tron TRC-20 vs Base USDC confirmation finality for a stateless API key checkout.',
    promptPrefixTokens: 8_000,
    maxTokens: 768,
    temperature: 0.3,
    cacheEnabled: true,
  },
  {
    id: 'sse-uncensored',
    name: 'Streaming SSE (Uncensored Story)',
    protocol: 'sse',
    model: 'deepseek-v4.1-flash-uncensored',
    system: 'Write crisp noir dialogue in short paragraphs.',
    prompt: 'Opening scene: two cypherpunks swap blinded ecash notes at a rain-soaked Berlin train terminal before midnight.',
    promptPrefixTokens: 4_000,
    maxTokens: 600,
    temperature: 0.7,
    cacheEnabled: false,
  },
]);

const MAX_MODEL_CHARS = 128;
const MAX_API_KEY_CHARS = 256;
const MAX_ORIGIN_CHARS = 256;
const MAX_SYSTEM_CHARS = 32_768;
const MAX_PROMPT_CHARS = 65_536;
const PROTOCOL_IDS = new Set(PLAYGROUND_PROTOCOLS.map((p) => p.id));
const CTRL_RE = /[\x00-\x1f\x7f]/;
const CTRL_GLOBAL_RE = /[\x00-\x1f\x7f]/g;
const ORIGIN_UNSAFE_RE = /[\x00-\x1f\x7f\s'"`$;|&<>\\]/;
const TS_TMPL_RE = /[\x00-\x1f\x7f\\"\u2028\u2029`]|\$\{/;
const TS_TMPL_GLOBAL_RE = /[\x00-\x1f\x7f\\"\u2028\u2029`]|\$\{/g;
const WS_CAP_RE = /(\s+)/;
const CODE_ESC_MAP = Object.freeze({
  '\\': '\\\\',
  '"': '\\"',
  '\r': '\\r',
  '\n': '\\n',
  '\t': '\\t',
  '\u2028': '\\u2028',
  '\u2029': '\\u2029',
});
const ORIGIN_CACHE = new Map();

function stripCtrl(s) {
  return CTRL_RE.test(s) ? s.replace(CTRL_GLOBAL_RE, '') : s;
}

export function escapeShellSingle(v) {
  const s = typeof v === 'string' ? v : String(v ?? '');
  let out = '';
  let last = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 39) {
      out += s.slice(last, i) + `'"'"'`;
      last = i + 1;
    } else if (c < 32 || c === 127) {
      out += s.slice(last, i);
      last = i + 1;
    }
  }
  if (last === 0) return s;
  return last < s.length ? out + s.slice(last) : out;
}

function escapeCodeDouble(v) {
  const s = typeof v === 'string' ? v : String(v ?? '');
  let out = '';
  let last = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 34) {
      out += s.slice(last, i) + '\\"';
      last = i + 1;
    } else if (c === 92) {
      out += s.slice(last, i) + '\\\\';
      last = i + 1;
    } else if (c < 32 || c === 127 || c === 8232 || c === 8233) {
      const rep = c === 10 ? '\\n' : c === 13 ? '\\r' : c === 9 ? '\\t' : `\\u${c.toString(16).padStart(4, '0')}`;
      out += s.slice(last, i) + rep;
      last = i + 1;
    }
  }
  if (last === 0) return s;
  return last < s.length ? out + s.slice(last) : out;
}

/** Fast bit-exact escapeCodeDouble for an already-JSON.stringify'd string literal (quotes included). */
function escapeJsonStrForGo(rawStr) {
  const j = JSON.stringify(rawStr);
  let out = '';
  let last = 0;
  for (let i = 0; i < j.length; i++) {
    const c = j.charCodeAt(i);
    if (c === 34) {
      out += j.slice(last, i) + '\\"';
      last = i + 1;
    } else if (c === 92) {
      out += j.slice(last, i) + '\\\\';
      last = i + 1;
    } else if (c === 8232) {
      out += j.slice(last, i) + '\\u2028';
      last = i + 1;
    } else if (c === 8233) {
      out += j.slice(last, i) + '\\u2029';
      last = i + 1;
    } else if (c === 127) {
      out += j.slice(last, i) + '\\u007f';
      last = i + 1;
    }
  }
  return last === 0 ? j : (last < j.length ? out + j.slice(last) : out);
}

function isAsciiWs(c) {
  return c === 32 || c === 10 || c === 13 || c === 9 || c === 11 || c === 12;
}

function splitWordsExact(text) {
  const len = text.length;
  const words = [];
  let i = 0;
  while (i < len) {
    const c0 = text.charCodeAt(i);
    if (c0 >= 128) {
      const raw = text.split(WS_CAP_RE);
      const out = [];
      for (let k = 0; k < raw.length; k++) if (raw[k]) out.push(raw[k]);
      return out;
    }
    const ws = isAsciiWs(c0);
    let j = i + 1;
    while (j < len) {
      const cj = text.charCodeAt(j);
      if (cj >= 128) {
        const raw = text.split(WS_CAP_RE);
        const out = [];
        for (let k = 0; k < raw.length; k++) if (raw[k]) out.push(raw[k]);
        return out;
      }
      if (isAsciiWs(cj) !== ws) break;
      j++;
    }
    words.push(text.slice(i, j));
    i = j;
  }
  return words;
}

function formatBodyPretty(cfg) {
  const m = JSON.stringify(cfg.model);
  const p = JSON.stringify(cfg.prompt);
  if (cfg.protocol === 'anthropic') {
    let s = `{\n  "model": ${m},\n  "max_tokens": ${cfg.maxTokens},\n  "temperature": ${cfg.temperature},\n`;
    if (cfg.system) {
      const sys = JSON.stringify(cfg.system);
      s += cfg.cacheEnabled
        ? `  "system": [\n    {\n      "type": "text",\n      "text": ${sys},\n      "cache_control": {\n        "type": "ephemeral"\n      }\n    }\n  ],\n`
        : `  "system": ${sys},\n`;
    }
    return `${s}  "messages": [\n    {\n      "role": "user",\n      "content": ${p}\n    }\n  ]\n}`;
  }
  if (cfg.protocol === 'gemini') {
    let s = '{\n';
    if (cfg.system) {
      s += `  "systemInstruction": {\n    "parts": [\n      {\n        "text": ${JSON.stringify(cfg.system)}\n      }\n    ]\n  },\n`;
    }
    return `${s}  "contents": [\n    {\n      "role": "user",\n      "parts": [\n        {\n          "text": ${p}\n        }\n      ]\n    }\n  ],\n  "generationConfig": {\n    "temperature": ${cfg.temperature},\n    "maxOutputTokens": ${cfg.maxTokens}\n  }\n}`;
  }
  let s = `{\n  "model": ${m},\n  "messages": [\n`;
  if (cfg.system) {
    s += `    {\n      "role": "system",\n      "content": ${JSON.stringify(cfg.system)}\n    },\n`;
  }
  s += `    {\n      "role": "user",\n      "content": ${p}\n    }\n  ],\n  "temperature": ${cfg.temperature},\n  "max_tokens": ${cfg.maxTokens}`;
  if (cfg.protocol === 'sse') {
    s += `,\n  "stream": true,\n  "stream_options": {\n    "include_usage": true\n  }`;
  }
  return `${s}\n}`;
}

function formatBodyCompactGo(cfg) {
  const m = escapeJsonStrForGo(cfg.model);
  const p = escapeJsonStrForGo(cfg.prompt);
  if (cfg.protocol === 'anthropic') {
    const sysPart = cfg.system
      ? (cfg.cacheEnabled
        ? `\\"system\\":[{\\"type\\":\\"text\\",\\"text\\":${escapeJsonStrForGo(cfg.system)},\\"cache_control\\":{\\"type\\":\\"ephemeral\\"}}],`
        : `\\"system\\":${escapeJsonStrForGo(cfg.system)},`)
      : '';
    return `{\\"model\\":${m},\\"max_tokens\\":${cfg.maxTokens},\\"temperature\\":${cfg.temperature},${sysPart}\\"messages\\":[{\\"role\\":\\"user\\",\\"content\\":${p}}]}`;
  }
  if (cfg.protocol === 'gemini') {
    const sysPart = cfg.system
      ? `\\"systemInstruction\\":{\\"parts\\":[{\\"text\\":${escapeJsonStrForGo(cfg.system)}}]},`
      : '';
    return `{${sysPart}\\"contents\\":[{\\"role\\":\\"user\\",\\"parts\\":[{\\"text\\":${p}}]}],\\"generationConfig\\":{\\"temperature\\":${cfg.temperature},\\"maxOutputTokens\\":${cfg.maxTokens}}}`;
  }
  const sysPart = cfg.system
    ? `{\\"role\\":\\"system\\",\\"content\\":${escapeJsonStrForGo(cfg.system)}},`
    : '';
  const streamPart = cfg.protocol === 'sse'
    ? `,\\"stream\\":true,\\"stream_options\\":{\\"include_usage\\":true}`
    : '';
  return `{\\"model\\":${m},\\"messages\\":[${sysPart}{\\"role\\":\\"user\\",\\"content\\":${p}}],\\"temperature\\":${cfg.temperature},\\"max_tokens\\":${cfg.maxTokens}${streamPart}}`;
}

function formatResponsePretty(cfg, seedHex, text, uncachedTokens, cachedTokens, inputTokens, outputTokens) {
  const m = JSON.stringify(cfg.model);
  const t = JSON.stringify(text);
  if (cfg.protocol === 'anthropic') {
    return `{\n  "id": "msg_sim_${seedHex}",\n  "type": "message",\n  "role": "assistant",\n  "model": ${m},\n  "content": [\n    {\n      "type": "text",\n      "text": ${t}\n    }\n  ],\n  "stop_reason": "end_turn",\n  "usage": {\n    "input_tokens": ${uncachedTokens},\n    "cache_read_input_tokens": ${cachedTokens},\n    "output_tokens": ${outputTokens}\n  }\n}`;
  }
  if (cfg.protocol === 'gemini') {
    return `{\n  "candidates": [\n    {\n      "content": {\n        "role": "model",\n        "parts": [\n          {\n            "text": ${t}\n          }\n        ]\n      },\n      "finishReason": "STOP",\n      "index": 0\n    }\n  ],\n  "usageMetadata": {\n    "promptTokenCount": ${inputTokens},\n    "cachedContentTokenCount": ${cachedTokens},\n    "candidatesTokenCount": ${outputTokens},\n    "totalTokenCount": ${inputTokens + outputTokens}\n  },\n  "modelVersion": ${m}\n}`;
  }
  return `{\n  "id": "chatcmpl-sim-${seedHex}",\n  "object": "chat.completion",\n  "created": 1766707200,\n  "model": ${m},\n  "choices": [\n    {\n      "index": 0,\n      "message": {\n        "role": "assistant",\n        "content": ${t}\n      },\n      "finish_reason": "stop"\n    }\n  ],\n  "usage": {\n    "prompt_tokens": ${inputTokens},\n    "completion_tokens": ${outputTokens},\n    "total_tokens": ${inputTokens + outputTokens},\n    "prompt_tokens_details": {\n      "cached_tokens": ${cachedTokens}\n    }\n  }\n}`;
}

export function escapePyTripleDouble(v) {
  return escapeCodeDouble(v);
}

function escapeJsDoubleQuoted(v) {
  return escapeCodeDouble(v);
}

export function escapeTsTemplate(v) {
  const s = typeof v === 'string' ? v : String(v ?? '');
  if (!TS_TMPL_RE.test(s)) return s;
  return s.replace(TS_TMPL_GLOBAL_RE, (m) => {
    if (m === '`') return '\\`';
    if (m === '${') return '\\${';
    return CODE_ESC_MAP[m] ?? `\\u${m.charCodeAt(0).toString(16).padStart(4, '0')}`;
  });
}

export function escapeGoString(v) {
  return escapeCodeDouble(v);
}

function sanitizeOrigin(rawOrigin) {
  if (rawOrigin === undefined || rawOrigin === null || rawOrigin === '') return 'https://sats4tokens.com';
  const rawStr = typeof rawOrigin === 'string' ? rawOrigin : String(rawOrigin);
  const s = rawStr.trim().slice(0, MAX_ORIGIN_CHARS);
  if (!s) return 'https://sats4tokens.com';
  const cached = ORIGIN_CACHE.get(s);
  if (cached !== undefined) return cached;
  if (ORIGIN_UNSAFE_RE.test(s)) return 'https://sats4tokens.com';
  let result = 'https://sats4tokens.com';
  try {
    const u = new URL(s);
    if ((u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password) {
      result = u.origin;
    }
  } catch {
    result = 'https://sats4tokens.com';
  }
  if (ORIGIN_CACHE.size < 64) ORIGIN_CACHE.set(s, result);
  return result;
}

function approxTokens(text) {
  const s = (typeof text === 'string' ? text : String(text ?? '')).trim();
  return s ? Math.max(1, Math.ceil(s.length / 4)) : 0;
}

function normalizeConfig(raw = {}, catalogModel = null) {
  const protocol = PROTOCOL_IDS.has(raw.protocol) ? raw.protocol : 'openai';
  const rawModelInput = raw.model !== undefined && raw.model !== null
    ? stripCtrl(typeof raw.model === 'string' ? raw.model : String(raw.model)).trim().slice(0, MAX_MODEL_CHARS)
    : '';
  const modelId = rawModelInput || (catalogModel?.model ? String(catalogModel.model).trim().slice(0, MAX_MODEL_CHARS) : 'claude-sonnet-5-5');
  if (catalogModel && typeof catalogModel.model === 'string' && rawModelInput && catalogModel.model !== modelId) {
    throw new RangeError(`catalogModel (${catalogModel.model}) does not match requested model (${modelId})`);
  }
  const sysRaw = raw.system === undefined || raw.system === null ? '' : (typeof raw.system === 'string' ? raw.system : String(raw.system));
  const system = sysRaw.length > MAX_SYSTEM_CHARS ? sysRaw.slice(0, MAX_SYSTEM_CHARS) : sysRaw;
  const promptRaw = raw.prompt === undefined || raw.prompt === null
    ? 'Hello, explain how Cashu blind signatures protect API buyer privacy.'
    : (typeof raw.prompt === 'string' ? raw.prompt : String(raw.prompt));
  const prompt = promptRaw.length > MAX_PROMPT_CHARS ? promptRaw.slice(0, MAX_PROMPT_CHARS) : promptRaw;
  const maxTokens = Math.min(32768, Math.max(16, Math.round(Number(raw.maxTokens) || 512)));
  const tempNum = Number(raw.temperature);
  const temperature = Number.isFinite(tempNum) ? Math.min(2, Math.max(0, Number(tempNum.toFixed(2)))) : 0.2;
  const prefixNum = Number(raw.promptPrefixTokens);
  const promptPrefixTokens = Number.isFinite(prefixNum) && prefixNum >= 0 ? Math.min(500_000, Math.round(prefixNum)) : 2_000;
  const cacheEnabled = raw.cacheEnabled !== false;
  const btcNum = Number(raw.btcUsd);
  const btcUsd = Number.isFinite(btcNum) && btcNum > 0 ? btcNum : DEFAULT_BTC_USD;
  const fxNum = Number(raw.usdPerEur);
  const usdPerEur = Number.isFinite(fxNum) && fxNum > 0 ? fxNum : DEFAULT_USD_PER_EUR;
  const origin = sanitizeOrigin(raw.origin);
  const keyRaw = raw.apiKey ? (typeof raw.apiKey === 'string' ? raw.apiKey : String(raw.apiKey)) : 'sk-s4t-sandbox-preview';
  const cleanKey = stripCtrl(keyRaw).trim().slice(0, MAX_API_KEY_CHARS);
  const apiKey = cleanKey || 'sk-s4t-sandbox-preview';
  return { protocol, model: modelId, system, prompt, maxTokens, temperature, promptPrefixTokens, cacheEnabled, btcUsd, usdPerEur, origin, apiKey };
}

function buildPlaygroundRequestInternal(rawConfig = {}, catalogModel = null, includePrettyJson = true) {
  const cfg = normalizeConfig(rawConfig, catalogModel);
  const warnings = [];

  if (catalogModel?.codexOnly) {
    warnings.push(`${cfg.model} routes via Codex CLI/Desktop (wire_api = "responses"). Use Claude 5.5, DeepSeek, Gemini, GLM, Qwen, or Grok for standard /v1/chat/completions.`);
  }
  if (catalogModel?.category === 'image') {
    warnings.push(`${cfg.model} is an image model served at POST /v1/images/generations rather than chat completions.`);
  }
  if (cfg.protocol === 'anthropic' && catalogModel && !catalogModel.endpoints?.includes('anthropic')) {
    warnings.push(`${cfg.model} uses OpenAI/Gemini endpoints; switch protocol to OpenAI Chat Completions or pick a Claude model for /v1/messages.`);
  }

  const estimatedInputTokens = Math.max(16, cfg.promptPrefixTokens + approxTokens(cfg.system) + approxTokens(cfg.prompt));
  const cacheHitRate = cfg.cacheEnabled ? 0.85 : 0;
  const estimatedCachedTokens = cfg.cacheEnabled ? Math.round(estimatedInputTokens * cacheHitRate) : 0;

  let endpointPath = '/v1/chat/completions';
  let headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${cfg.apiKey}`,
  };
  let bodyObj;

  if (cfg.protocol === 'anthropic') {
    endpointPath = '/v1/messages';
    headers = {
      'Content-Type': 'application/json',
      'x-api-key': cfg.apiKey,
      'anthropic-version': '2023-06-01',
    };
    bodyObj = {
      model: cfg.model,
      max_tokens: cfg.maxTokens,
      temperature: cfg.temperature,
      ...(cfg.system
        ? {
            system: cfg.cacheEnabled
              ? [{ type: 'text', text: cfg.system, cache_control: { type: 'ephemeral' } }]
              : cfg.system,
          }
        : {}),
      messages: [{ role: 'user', content: cfg.prompt }],
    };
  } else if (cfg.protocol === 'gemini') {
    endpointPath = `/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`;
    headers = {
      'Content-Type': 'application/json',
      'x-goog-api-key': cfg.apiKey,
    };
    bodyObj = {
      ...(cfg.system ? { systemInstruction: { parts: [{ text: cfg.system }] } } : {}),
      contents: [{ role: 'user', parts: [{ text: cfg.prompt }] }],
      generationConfig: {
        temperature: cfg.temperature,
        maxOutputTokens: cfg.maxTokens,
      },
    };
  } else {
    const messages = [];
    if (cfg.system) messages.push({ role: 'system', content: cfg.system });
    messages.push({ role: 'user', content: cfg.prompt });
    bodyObj = {
      model: cfg.model,
      messages,
      temperature: cfg.temperature,
      max_tokens: cfg.maxTokens,
      ...(cfg.protocol === 'sse' ? { stream: true, stream_options: { include_usage: true } } : {}),
    };
  }

  return {
    config: cfg,
    method: 'POST',
    endpointPath,
    url: `${cfg.origin}${endpointPath}`,
    headers,
    bodyObj,
    bodyJson: includePrettyJson ? formatBodyPretty(cfg) : '',
    estimatedInputTokens,
    estimatedCachedTokens,
    cacheHitRate,
    warnings,
  };
}

/** Build exact HTTP request structure & compatibility notes without hitting the network. */
export function buildPlaygroundRequest(rawConfig = {}, catalogModel = null) {
  return buildPlaygroundRequestInternal(rawConfig, catalogModel, true);
}

function deterministicMockText(cfg, cost) {
  const promptLower = cfg.prompt.toLowerCase();
  if (promptLower.includes('json') || cfg.system.toLowerCase().includes('json')) {
    return JSON.stringify(
      {
        verdict: 'pass',
        model: cfg.model,
        cache_hit_pct: cfg.cacheEnabled ? 85 : 0,
        estimated_cost_usd: Number(cost.perRequest.usd.toFixed(6)),
        reasons: [
          'Prefix tokens matched upstream KV cache breakpoint without header drift.',
          'Output token budget remained within prepaid key safety reserve.',
        ],
      },
      null,
      2,
    );
  }
  if (promptLower.includes('berlin') || promptLower.includes('cypherpunk') || promptLower.includes('dialogue')) {
    return [
      '"Keep the bearer token off the wire," Maya murmured, sliding the QR frame across the wet steel bench.',
      '"Already blinded," Kai answered, watching the mint signature clear in 180 milliseconds. "No account, no card, just sats for compute."',
    ].join('\n\n');
  }
  if (promptLower.includes('tron') || promptLower.includes('usdc') || promptLower.includes('finality')) {
    return [
      `- **Base USDC**: ~2s block confirmation (or finalized check when STABLE_BASE_FINALIZED=1); ~$0.001 gas.`,
      `- **Tron TRC-20 USDT**: 19 confirmations (~57s); exact-cent collision avoidance keeps concurrent orders isolated.`,
      `- **Estimated turn cost on ${cfg.model}**: ${fmtUsd(cost.perRequest.usd)} (${fmtSats(cost.perRequest.exactSats, cost.perRequest.invoiceSats)}).`,
    ].join('\n');
  }
  return [
    `[Offline Sandbox Simulation · ${cfg.model}]`,
    '',
    '1. Write-ahead counter reservation (`beginSettle`) persists deterministic NUT-13 range before calling the mint.',
    '2. If interrupted before saving outputs, `recover()` runs NUT-09 restore on that exact range (`finish` vs `retry`).',
    `3. Simulated cost with ${cfg.cacheEnabled ? '85% warm cache read' : 'uncached input'}: ${fmtUsd(cost.perRequest.usd)} (${fmtSats(cost.perRequest.exactSats, cost.perRequest.invoiceSats)}).`,
  ].join('\n');
}

/** Execute a deterministic offline simulation returning response payload, SSE frames, and live cost metrics. */
export function simulatePlaygroundResponse(rawConfig = {}, catalogModel = null) {
  const req = buildPlaygroundRequest(rawConfig, catalogModel);
  const cfg = req.config;
  const fallbackModel = catalogModel || {
    model: cfg.model,
    label: cfg.model,
    vendor: 'Anthropic',
    category: 'coding',
    endpoints: ['anthropic', 'openai'],
    inputUnitsPer1M: 5.09,
    outputUnitsPer1M: 25.45,
    cacheReadUnitsPer1M: 0.509,
    perCallUnits: null,
  };

  const provisionalOutTokens = Math.min(cfg.maxTokens, 160);
  const cost = computeModelCost(fallbackModel, {
    model: cfg.model,
    promptTokens: req.estimatedInputTokens,
    outputTokens: provisionalOutTokens,
    cacheEnabled: cfg.cacheEnabled,
    cacheHitRate: req.cacheHitRate,
    btcUsd: cfg.btcUsd,
    usdPerEur: cfg.usdPerEur,
    requestsPerDay: 40,
    daysPerMonth: 22,
  });

  const text = deterministicMockText(cfg, cost);
  const outTokens = Math.min(cfg.maxTokens, Math.max(24, approxTokens(text)));
  const finalCost = computeModelCost(fallbackModel, {
    model: cfg.model,
    promptTokens: req.estimatedInputTokens,
    outputTokens: outTokens,
    cacheEnabled: cfg.cacheEnabled,
    cacheHitRate: req.cacheHitRate,
    btcUsd: cfg.btcUsd,
    usdPerEur: cfg.usdPerEur,
    requestsPerDay: 40,
    daysPerMonth: 22,
  });

  const ttftMs = cfg.cacheEnabled ? 184 : 412;
  const totalMs = ttftMs + Math.round(outTokens * 6.5);
  let seed = 5381;
  const seedStr = cfg.model + cfg.prompt.slice(0, 16);
  for (let i = 0; i < seedStr.length; i++) {
    const c = seedStr.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < seedStr.length) {
      const lo = seedStr.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) i++;
    }
    seed = ((seed * 33) ^ c) >>> 0;
  }
  const seedHex = seed.toString(16).padStart(8, '0');

  let responsePayload;
  if (cfg.protocol === 'anthropic') {
    responsePayload = {
      id: `msg_sim_${seedHex}`,
      type: 'message',
      role: 'assistant',
      model: cfg.model,
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      usage: {
        input_tokens: finalCost.tokens.uncachedTokens,
        cache_read_input_tokens: finalCost.tokens.cachedTokens,
        output_tokens: outTokens,
      },
    };
  } else if (cfg.protocol === 'gemini') {
    responsePayload = {
      candidates: [
        {
          content: { role: 'model', parts: [{ text }] },
          finishReason: 'STOP',
          index: 0,
        },
      ],
      usageMetadata: {
        promptTokenCount: req.estimatedInputTokens,
        cachedContentTokenCount: finalCost.tokens.cachedTokens,
        candidatesTokenCount: outTokens,
        totalTokenCount: req.estimatedInputTokens + outTokens,
      },
      modelVersion: cfg.model,
    };
  } else {
    responsePayload = {
      id: `chatcmpl-sim-${seedHex}`,
      object: 'chat.completion',
      created: 1_766_707_200,
      model: cfg.model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: text },
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: req.estimatedInputTokens,
        completion_tokens: outTokens,
        total_tokens: req.estimatedInputTokens + outTokens,
        prompt_tokens_details: { cached_tokens: finalCost.tokens.cachedTokens },
      },
    };
  }

  // Deterministic SSE chunks (works for SSE view or inspecting stream chunks)
  const words = splitWordsExact(text);
  const chunks = [];
  const groupSize = Math.max(2, Math.ceil(words.length / 8));
  const modelJson = JSON.stringify(cfg.model);
  const chunkBase = `{"id":"chatcmpl-sim-${seedHex}","object":"chat.completion.chunk","model":${modelJson},"choices":[{"index":0,"delta":`;
  for (let i = 0; i < words.length; i += groupSize) {
    const end = Math.min(words.length, i + groupSize);
    let piece = words[i];
    for (let j = i + 1; j < end; j++) piece += words[j];
    const deltaJson = i === 0
      ? `{"role":"assistant","content":${JSON.stringify(piece)}}`
      : `{"content":${JSON.stringify(piece)}}`;
    chunks.push({
      delayMs: i === 0 ? ttftMs : 55,
      data: `${chunkBase}${deltaJson},"finish_reason":null}]}`,
    });
  }
  chunks.push({
    delayMs: 45,
    data: `${chunkBase}{},"finish_reason":"stop"}],"usage":{"prompt_tokens":${req.estimatedInputTokens},"completion_tokens":${outTokens},"total_tokens":${req.estimatedInputTokens + outTokens},"prompt_tokens_details":{"cached_tokens":${finalCost.tokens.cachedTokens}}}}`,
  });
  chunks.push({ delayMs: 20, data: '[DONE]' });

  return {
    request: req,
    status: 200,
    headers: {
      'content-type': cfg.protocol === 'sse' ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8',
      'x-sats4tokens-sandbox': 'offline-deterministic',
      'x-sats4tokens-cost-usd': finalCost.perRequest.usd.toFixed(6),
    },
    text,
    responsePayload,
    responseJson: formatResponsePretty(
      cfg,
      seedHex,
      text,
      finalCost.tokens.uncachedTokens,
      finalCost.tokens.cachedTokens,
      req.estimatedInputTokens,
      outTokens,
    ),
    chunks,
    telemetry: {
      ttftMs,
      totalMs,
      inputTokens: req.estimatedInputTokens,
      cachedTokens: finalCost.tokens.cachedTokens,
      outputTokens: outTokens,
      cacheHitPct: req.estimatedInputTokens > 0 ? Math.round((finalCost.tokens.cachedTokens / req.estimatedInputTokens) * 100) : 0,
    },
    cost: finalCost,
  };
}

/** Build safe copyable snippets for cURL, Python, TypeScript, and Go. */
export function buildPlaygroundSnippets(rawConfig = {}, catalogModel = null) {
  const req = buildPlaygroundRequestInternal(rawConfig, catalogModel, false);
  const cfg = req.config;
  const rawBodyJson = JSON.stringify(req.bodyObj);
  const safeJsonSingle = escapeShellSingle(rawBodyJson);
  const escBodyGo = formatBodyCompactGo(cfg);
  const escPrompt = escapeCodeDouble(cfg.prompt);
  const escSys = cfg.system ? escapeCodeDouble(cfg.system) : '';
  const escKey = escapeCodeDouble(cfg.apiKey);
  const escModel = escapeCodeDouble(cfg.model);
  const escOrigin = escapeCodeDouble(cfg.origin);
  const safeShellKey = escapeShellSingle(cfg.apiKey);
  const safeShellUrl = escapeShellSingle(req.url);

  if (cfg.protocol === 'anthropic') {
    const escUrl = escapeCodeDouble(req.url);
    const curl = `curl '${safeShellUrl}' \\\n  -H 'Content-Type: application/json' \\\n  -H 'x-api-key: ${safeShellKey}' \\\n  -H 'anthropic-version: 2023-06-01' \\\n  -d '${safeJsonSingle}'`;
    const pySysLine = escSys ? `    system="${escSys}",\n` : '';
    const tsSysLine = escSys ? `  system: "${escSys}",\n` : '';
    const python = `import anthropic\n\nclient = anthropic.Anthropic(\n    base_url="${escOrigin}",  # NO /v1\n    api_key="${escKey}",\n)\n\nmsg = client.messages.create(\n    model="${escModel}",\n    max_tokens=${cfg.maxTokens},\n${pySysLine}    messages=[{"role": "user", "content": "${escPrompt}"}],\n)\nprint(msg.content[0].text)`;
    const typescript = `import Anthropic from "@anthropic-ai/sdk";\n\nconst client = new Anthropic({\n  baseURL: "${escOrigin}", // NO /v1\n  apiKey: "${escKey}",\n});\n\nconst msg = await client.messages.create({\n  model: "${escModel}",\n  max_tokens: ${cfg.maxTokens},\n${tsSysLine}  messages: [{ role: "user", content: "${escPrompt}" }],\n});\nconsole.log(msg.content[0]);`;
    const go = `package main\n\nimport (\n\t"bytes"\n\t"fmt"\n\t"io"\n\t"net/http"\n)\n\nfunc main() {\n\tbody := []byte("${escBodyGo}")\n\treq, _ := http.NewRequest("POST", "${escUrl}", bytes.NewReader(body))\n\treq.Header.Set("Content-Type", "application/json")\n\treq.Header.Set("x-api-key", "${escKey}")\n\treq.Header.Set("anthropic-version", "2023-06-01")\n\tresp, err := http.DefaultClient.Do(req)\n\tif err != nil { panic(err) }\n\tdefer resp.Body.Close()\n\tout, _ := io.ReadAll(resp.Body)\n\tfmt.Println(string(out))\n}`;
    return { curl, python, typescript, go };
  }

  if (cfg.protocol === 'gemini') {
    const escUrl = escapeCodeDouble(req.url);
    const curl = `curl '${safeShellUrl}' \\\n  -H 'Content-Type: application/json' \\\n  -H 'x-goog-api-key: ${safeShellKey}' \\\n  -d '${safeJsonSingle}'`;
    const pySysLine = escSys ? `        "systemInstruction": {"parts": [{"text": "${escSys}"}]},\n` : '';
    const tsSysLine = escSys ? `    systemInstruction: { parts: [{ text: "${escSys}" }] },\n` : '';
    const python = `import requests\n\nres = requests.post(\n    "${escUrl}",\n    headers={"x-goog-api-key": "${escKey}"},\n    json={\n${pySysLine}        "contents": [{"role": "user", "parts": [{"text": "${escPrompt}"}]}],\n        "generationConfig": {"temperature": ${cfg.temperature}, "maxOutputTokens": ${cfg.maxTokens}},\n    },\n    timeout=120,\n)\nprint(res.json()["candidates"][0]["content"]["parts"][0]["text"])`;
    const typescript = `const res = await fetch("${escUrl}", {\n  method: "POST",\n  headers: {\n    "Content-Type": "application/json",\n    "x-goog-api-key": "${escKey}",\n  },\n  body: JSON.stringify({\n${tsSysLine}    contents: [{ role: "user", parts: [{ text: "${escPrompt}" }] }],\n    generationConfig: { temperature: ${cfg.temperature}, maxOutputTokens: ${cfg.maxTokens} },\n  }),\n});\nconsole.log(await res.json());`;
    const go = `package main\n\nimport (\n\t"bytes"\n\t"fmt"\n\t"io"\n\t"net/http"\n)\n\nfunc main() {\n\tbody := []byte("${escBodyGo}")\n\treq, _ := http.NewRequest("POST", "${escUrl}", bytes.NewReader(body))\n\treq.Header.Set("Content-Type", "application/json")\n\treq.Header.Set("x-goog-api-key", "${escKey}")\n\tresp, err := http.DefaultClient.Do(req)\n\tif err != nil { panic(err) }\n\tdefer resp.Body.Close()\n\tout, _ := io.ReadAll(resp.Body)\n\tfmt.Println(string(out))\n}`;
    return { curl, python, typescript, go };
  }

  // OpenAI Chat Completions or Streaming SSE
  const isStream = cfg.protocol === 'sse';
  const curl = `curl ${isStream ? '-N ' : ''}'${safeShellUrl}' \\\n  -H 'Content-Type: application/json' \\\n  -H 'Authorization: Bearer ${safeShellKey}' \\\n  -d '${safeJsonSingle}'`;
  const pyStreamLine = isStream ? '    stream=True,\n' : '';
  const pySysLine = escSys ? `        {"role": "system", "content": "${escSys}"},\n` : '';
  const pyTail = isStream
    ? 'for chunk in res:\n    delta = chunk.choices[0].delta.content if chunk.choices else None\n    if delta:\n        print(delta, end="", flush=True)'
    : 'print(res.choices[0].message.content)';
  const python = `from openai import OpenAI\n\nclient = OpenAI(\n    base_url="${escOrigin}/v1",\n    api_key="${escKey}",\n    timeout=120.0,\n)\n\nres = client.chat.completions.create(\n    model="${escModel}",\n    temperature=${cfg.temperature},\n    max_tokens=${cfg.maxTokens},\n${pyStreamLine}    messages=[\n${pySysLine}        {"role": "user", "content": "${escPrompt}"},\n    ],\n)\n${pyTail}`;

  const tsStreamLine = isStream ? '  stream: true,\n' : '';
  const tsSysLine = escSys ? `    { role: "system", content: "${escSys}" },\n` : '';
  const tsTail = isStream
    ? 'for await (const chunk of res) process.stdout.write(chunk.choices[0]?.delta?.content ?? "");'
    : 'console.log(res.choices[0]?.message?.content);';
  const typescript = `import OpenAI from "openai";\n\nconst client = new OpenAI({\n  baseURL: "${escOrigin}/v1",\n  apiKey: "${escKey}",\n  timeout: 120_000,\n});\n\nconst res = await client.chat.completions.create({\n  model: "${escModel}",\n  temperature: ${cfg.temperature},\n  max_tokens: ${cfg.maxTokens},\n${tsStreamLine}  messages: [\n${tsSysLine}    { role: "user", content: "${escPrompt}" },\n  ],\n});\n${tsTail}`;

  const go = `package main\n\nimport (\n\t"bytes"\n\t"fmt"\n\t"io"\n\t"net/http"\n)\n\nfunc main() {\n\tbody := []byte("${escBodyGo}")\n\treq, _ := http.NewRequest("POST", "${escOrigin}/v1/chat/completions", bytes.NewReader(body))\n\treq.Header.Set("Content-Type", "application/json")\n\treq.Header.Set("Authorization", "Bearer ${escKey}")\n\tresp, err := http.DefaultClient.Do(req)\n\tif err != nil { panic(err) }\n\tdefer resp.Body.Close()\n\tout, _ := io.ReadAll(resp.Body)\n\tfmt.Println(string(out))\n}`;

  return { curl, python, typescript, go };
}

/** Generate simulated protocol wire walkthroughs for x402, Lightning invoice, and Cashu eCash. */
export function buildPaymentWalkthrough(method, simResult) {
  const costUsd = Math.max(0.0001, simResult.cost.perRequest.usd);
  const microUnits = Math.max(100, Math.ceil(costUsd * 1_000_000));
  const sats = Math.max(1, simResult.cost.perRequest.invoiceSats);
  const origin = simResult.request.config.origin;
  const model = simResult.request.config.model;

  if (method === 'x402') {
    const challenge = {
      x402Version: 2,
      accepts: [
        {
          scheme: 'exact',
          network: 'eip155:8453',
          asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          maxAmountRequired: String(microUnits),
          resource: `${origin}${simResult.request.endpointPath}`,
          payTo: '0x0000000000000000000000000000000000005470',
          description: `Pay-per-call USDC for ${model} (${fmtUsd(costUsd)})`,
        },
      ],
    };
    return {
      id: 'x402',
      title: 'x402 HTTP Payment Header Flow (USDC on Base)',
      summary: 'Pattern walkthrough: unauthenticated call triggers HTTP 402 with Base USDC requirements; retrying with PAYMENT-SIGNATURE settles and unlocks 200 OK.',
      steps: [
        {
          title: '1. Unauthenticated request receives HTTP 402 challenge',
          request: `POST ${simResult.request.endpointPath} HTTP/1.1\nHost: ${new URL(origin).host}\nContent-Type: application/json\n\n{"model":"${model}","messages":[{"role":"user","content":"..."}]}`,
          response: `HTTP/1.1 402 Payment Required\nContent-Type: application/json\nPAYMENT-REQUIRED: ${JSON.stringify(challenge)}`,
        },
        {
          title: '2. Agent signs EIP-3009 TransferWithAuthorization and retries',
          request: `POST ${simResult.request.endpointPath} HTTP/1.1\nHost: ${new URL(origin).host}\nPAYMENT-SIGNATURE: {"x402Version":2,"scheme":"exact","network":"eip155:8453","payload":{"signature":"0xsim..."}}\nContent-Type: application/json`,
          response: `HTTP/1.1 200 OK\nPAYMENT-RESPONSE: {"settled":true,"network":"eip155:8453","amount":"${microUnits}"}\n\n${simResult.responseJson}`,
        },
      ],
    };
  }

  if (method === 'cashu') {
    return {
      id: 'cashu',
      title: 'Cashu eCash Settlement (Live 3-Step Key Shop + NUT-24 Header)',
      summary: 'Live gateway flow swaps a blinded cashuB… token via NUT-03 with NUT-13/NUT-09 write-ahead crash safety; NUT-24 shows per-request X-Cashu header format.',
      steps: [
        {
          title: '1. Create order and swap blinded Cashu token (live gateway endpoints)',
          request: `POST /api/buy HTTP/1.1\nContent-Type: application/json\n\n{"money":1,"currency":"usd"}\n\n# Then swap token:\nPOST /api/order/CK_SIM_ORDER_ID/token HTTP/1.1\nContent-Type: application/json\n\n{"token":"cashuBo2F0gaJhaUg..."}`,
          response: `HTTP/1.1 200 OK\n\n{\n  "id": "CK_SIM_ORDER_ID",\n  "state": "PAID",\n  "paid": { "via": "cashu", "sats": 1042, "fee": 0 },\n  "apiKey": { "key": "sk-sim-bearer-key", "baseUrl": "${origin}/v1" }\n}`,
        },
        {
          title: '2. NUT-24 per-request Cashu header walkthrough',
          request: `POST ${simResult.request.endpointPath} HTTP/1.1\nHost: ${new URL(origin).host}\nX-Cashu: cashuBo2F0gaJhaUg... (${sats} sat)\nContent-Type: application/json`,
          response: `HTTP/1.1 200 OK\nX-Cashu-Settled-Sats: ${sats}\n\n${simResult.responseJson}`,
        },
      ],
    };
  }

  return {
    id: 'lightning',
    title: 'Lightning BOLT11 Invoice → Prepaid API Key (Live Gateway Flow)',
    summary: 'Zero-signup HTTP flow: create a $1 order, mint a lazy BOLT11 invoice, pay from any wallet, and receive a non-expiring sk-… bearer key.',
    steps: [
      {
        title: '1. Create order & request lazy BOLT11 invoice',
        request: `POST /api/buy HTTP/1.1\nContent-Type: application/json\n\n{"money":1,"currency":"usd"}\n\nPOST /api/order/CK_SIM_ORDER_ID/invoice HTTP/1.1`,
        response: `HTTP/1.1 200 OK\n\n{\n  "id": "CK_SIM_ORDER_ID",\n  "state": "PENDING",\n  "sats": 1042,\n  "invoice": "lnbc10420n1p_simulated_bolt11_invoice..."\n}`,
      },
      {
        title: '2. Poll order after wallet pays -> receive capped key',
        request: `GET /api/order/CK_SIM_ORDER_ID HTTP/1.1\n\n# Then call model endpoint (${fmtSats(simResult.cost.perRequest.exactSats, sats)} / turn):\nPOST ${simResult.request.endpointPath} HTTP/1.1\nAuthorization: Bearer sk-sim-bearer-key`,
        response: `HTTP/1.1 200 OK\n\n{\n  "state": "PAID",\n  "apiKey": { "key": "sk-sim-bearer-key", "baseUrl": "${origin}/v1" }\n}`,
      },
    ],
  };
}
