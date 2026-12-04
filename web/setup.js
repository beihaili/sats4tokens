// "Where will you use it?": the setup snippet for each kind of client. Shared by the homepage (preview with a
// placeholder key), the landing page, the claim page, and the key page (real key), so what a buyer previews is
// always what they paste later.
// The homepage/claim page remember the buyer's choice in localStorage (`s4t-plan`); the key page opens on that tab.

export const USES = [
  { id: 'claude-code', name: 'Claude Code', sub: 'Anthropic’s coding agent in your terminal' },
  { id: 'codex', name: 'Codex CLI', sub: 'OpenAI’s coding agent in your terminal' },
  { id: 'app', name: 'Another app', sub: 'Cursor, Cline, Open WebUI, Chatbox … any OpenAI-compatible app' },
  { id: 'code', name: 'My own code', sub: 'curl, Python, Node — the OpenAI API' },
];

// Preference order when picking a live default from /api/models, plus safe fallbacks before models load.
export const CC_PREF = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-opus-5', 'claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-4-8'];
export const CC_SMALL_PREF = ['claude-haiku-5-5', 'claude-haiku-4-5', 'claude-opus-4-6'];
export const CODEX_PREF = ['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-sol'];
export const CHAT_PREF = ['deepseek-flash', 'gpt-6.1-sol', 'claude-haiku-5-5'];

export const CC_DEFAULT = 'claude-sonnet-5-5';
export const CC_SMALL = 'claude-haiku-5-5';
export const CODEX_DEFAULT = 'gpt-6-astra';
export const CHAT_DEFAULT = 'deepseek-flash';

/** Pick the first preferred model that actually exists in the live /api/models list. */
export function pickDefaultModel(use, list = []) {
  const names = new Set((list || []).map((m) => (typeof m === 'string' ? m : m?.model)).filter(Boolean));
  const pick = (prefs, fallback, pred) => {
    for (const id of prefs) if (names.has(id)) return id;
    if (pred && Array.isArray(list)) {
      const hit = list.find(pred);
      if (hit?.model) return hit.model;
    }
    return fallback;
  };
  if (use === 'claude-code') return pick(CC_PREF, CC_DEFAULT, (m) => m?.endpoints?.includes('anthropic') && m.perCall === undefined);
  if (use === 'codex') return pick(CODEX_PREF, CODEX_DEFAULT, (m) => /^gpt-/.test(m?.model || '') && m.perCall === undefined);
  return pick(CHAT_PREF, CHAT_DEFAULT, (m) => m?.perCall === undefined);
}

/** Pick the best available lightweight Claude model for Claude Code's background Haiku slot. */
export function pickSmallClaude(list = []) {
  const names = new Set((list || []).map((m) => (typeof m === 'string' ? m : m?.model)).filter(Boolean));
  for (const id of CC_SMALL_PREF) if (names.has(id)) return id;
  return CC_SMALL;
}

/** Read the plan saved by /buy or /claim: {use, model}; {} when none or storage is blocked. */
export function loadPlan() {
  try {
    return JSON.parse(localStorage.getItem('s4t-plan') ?? '{}') ?? {};
  } catch {
    return {};
  }
}
export function savePlan(plan) {
  try {
    localStorage.setItem('s4t-plan', JSON.stringify(plan));
  } catch {}
}

/** Remember and infer the buyer's preferred display/payment currency across pages. */
export function preferredCurrency(allowed = ['eur', 'usd', 'cny']) {
  const ok = (c) => typeof c === 'string' && allowed.includes(c.toLowerCase()) ? c.toLowerCase() : '';
  try {
    const saved = ok(localStorage.getItem('s4t-currency'));
    if (saved) return saved;
  } catch {}
  const lang = String(navigator.language || '').toLowerCase();
  if (lang.startsWith('zh') && ok('cny')) return 'cny';
  if ((lang === 'en-us' || lang.endsWith('-us')) && ok('usd')) return 'usd';
  return ok('eur') || allowed[0] || 'eur';
}

export function rememberCurrency(currency) {
  if (!currency) return;
  try {
    localStorage.setItem('s4t-currency', String(currency).toLowerCase());
  } catch {}
}

/**
 * The snippet for `use`: `{hint, text, rows}`. `base` is the OpenAI base URL (…/v1), `key` the key or a placeholder,
 * `model` the model the buyer picked for that client (falls back to a sensible default).
 */
export function setupFor(use, { base, key, model, smallModel }) {
  const root = base.replace(/\/v1\/?$/, '');
  if (use === 'claude-code') {
    // Claude Code speaks the Anthropic API at the root URL (it adds /v1/messages). new-api reserves quota for
    // max_tokens up front, so cap the output or a small key is refused before the first call.
    return {
      hint: 'Paste in a terminal. It sets the key for this terminal session only, then starts Claude Code.',
      rows: 7,
      text: `export ANTHROPIC_BASE_URL=${root}
export ANTHROPIC_AUTH_TOKEN=${key}
export ANTHROPIC_MODEL=${model || CC_DEFAULT}
export ANTHROPIC_DEFAULT_HAIKU_MODEL=${smallModel || CC_SMALL}
export CLAUDE_CODE_MAX_OUTPUT_TOKENS=4096
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
claude`,
    };
  }
  if (use === 'codex') {
    return {
      hint: 'Paste in a terminal (macOS / Linux). It adds a "sats4tokens" provider to ~/.codex/config.toml once, then starts Codex with it.',
      rows: 12,
      // the grep keeps a second paste from adding the table twice (a duplicate TOML table breaks the whole config)
      text: `mkdir -p ~/.codex && grep -qs '^\\[model_providers.sats4tokens\\]' ~/.codex/config.toml || cat >> ~/.codex/config.toml <<'EOF'

[model_providers.sats4tokens]
name = "Sats4Tokens"
base_url = "${base}"
env_key = "SATS4TOKENS_API_KEY"
wire_api = "responses"
EOF
export SATS4TOKENS_API_KEY=${key}
codex -c model_provider=sats4tokens -m ${model || CODEX_DEFAULT}`,
    };
  }
  if (use === 'app') {
    return {
      hint: 'In the app’s settings, add a custom OpenAI-compatible provider with these three values.',
      rows: 3,
      text: `Base URL:  ${base}
API key:   ${key}
Model:     ${model || CHAT_DEFAULT}`,
    };
  }
  return {
    hint: 'Any OpenAI SDK works: set the base URL and key. Quick test:',
    rows: 5,
    text: `curl ${base}/chat/completions \\
  -H "Authorization: Bearer ${key}" \\
  -H "content-type: application/json" \\
  -d '{"model":"${model || CHAT_DEFAULT}","messages":[{"role":"user","content":"hi"}]}'`,
  };
}

/** Copy text (string or input/textarea element). Returns true if copied. */
export async function copyText(source) {
  const isEl = source && typeof source === 'object' && 'value' in source;
  const text = isEl ? String(source.value ?? '') : String(source ?? '');
  if (!text) return false;
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {}
  }
  try {
    if (isEl && typeof source.select === 'function') {
      source.focus({ preventScroll: true });
      source.select();
      return Boolean(document.execCommand('copy'));
    }
    const box = document.createElement('textarea');
    box.value = text;
    box.setAttribute('readonly', '');
    box.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.append(box);
    try {
      box.select();
      return Boolean(document.execCommand('copy'));
    } finally {
      box.remove();
    }
  } catch {
    return false;
  }
}

/** Copy and give immediate, recoverable visual feedback on the triggering button. */
export async function copyWithFeedback(source, btn, { copied = 'Copied ✓', failed } = {}) {
  const ok = await copyText(source);
  if (!btn) return ok;
  if (!btn.dataset.idleLabel) btn.dataset.idleLabel = btn.textContent;
  clearTimeout(btn._copyTimer);
  const canSelect = Boolean(source && typeof source === 'object' && typeof source.select === 'function');
  if (ok) {
    btn._fallbackInput?.remove();
    btn._fallbackInput = null;
    btn.textContent = copied;
  } else if (canSelect) {
    btn.textContent = failed ?? 'Select text to copy';
    source.focus({ preventScroll: true });
    source.select();
  } else {
    const text = String(source ?? '');
    btn.textContent = failed ?? 'Select below to copy';
    if (text && btn.parentElement) {
      let box = btn._fallbackInput;
      if (!box || !box.isConnected) {
        box = document.createElement('input');
        box.type = 'text';
        box.readOnly = true;
        box.className = 'mono';
        box.setAttribute('aria-label', 'Copy manually');
        box.style.marginTop = '8px';
        btn.parentElement.insertAdjacentElement('afterend', box);
        btn._fallbackInput = box;
      }
      box.value = text;
      box.focus({ preventScroll: true });
      box.select();
    }
  }
  btn._copyTimer = setTimeout(() => {
    btn.textContent = btn.dataset.idleLabel;
  }, ok ? 1600 : 3500);
  return ok;
}
