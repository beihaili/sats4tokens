export const SECRET_PATTERNS = [
  { re: /nostr\+walletconnect:\/\/\S+/gi, replacement: '[REDACTED_NWC]' },
  { re: /cashu[AB][A-Za-z0-9_\-+/=]{4,}/g, replacement: '[REDACTED_CASHU]' },
  { re: /\bBearer\s+[A-Za-z0-9._\-+/=]{4,}/gi, replacement: 'Bearer [REDACTED_TOKEN]' },
  { re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, replacement: '[REDACTED_JWT]' },
  { re: /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{3,}/g, replacement: '[REDACTED_KEY]' },
  { re: /\/pay\/[A-Za-z0-9_-]+/g, replacement: '/pay/[REDACTED_ORDER]' },
  { re: /\bCK[A-Za-z0-9]{4,}\b/g, replacement: '[REDACTED_ORDER]' },
];

export function redactSecretsWithCount(raw) {
  let text = String(raw ?? '');
  let count = 0;
  for (const { re, replacement } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    text = text.replace(re, () => {
      count++;
      return replacement;
    });
  }
  return { text, count };
}

export function redactSecrets(raw) {
  return redactSecretsWithCount(raw).text;
}

export const ERROR_RULES = [
  {
    id: 'vision-unsupported',
    test: (s) =>
      /(?:\bimage\b|image_url|image_base64|\bvision\b|multimodal)/i.test(s)
      && /(?:not\s+supported|unsupported|does\s+not\s+support|cannot\s+process|not\s+allowed|invalid\s+content)/i.test(s),
    title: 'Vision / image input is not supported on this model',
    summary: 'The selected model is text-only and rejected an attached image or screenshot.',
    steps: [
      'Switch to a vision-capable model such as claude-sonnet-5-5, claude-opus-5-5, or gemini-4-carbon.',
      'Or remove the screenshot and paste the plain error text instead.',
    ],
    fixCommand: 'export ANTHROPIC_MODEL="claude-sonnet-5-5"',
  },
  {
    id: 'auth-double-v1',
    test: (s) =>
      /\/v1\/v1\b/i.test(s)
      || (/(?:\b401\b|unauthorized|invalid_api_key|invalid\s+api\s+key|incorrect\s+api\s+key|authentication_error|invalid\s+x-api-key)/i.test(s)),
    title: '401 Unauthorized or double /v1/v1 Base URL',
    summary: 'Either ANTHROPIC_BASE_URL ends with /v1 (causing /v1/v1/messages) or the pasted API key has extra whitespace or a typo.',
    steps: [
      'For Claude Code and Anthropic SDKs, set ANTHROPIC_BASE_URL to https://sats4tokens.com with NO trailing /v1.',
      'For OpenAI SDKs, Codex, Cursor, and Cline (OpenAI mode), use https://sats4tokens.com/v1 WITH /v1.',
      'Re-copy your sk-... key cleanly and verify it is active using the Existing Key balance drawer.',
    ],
    fixCommand: 'export ANTHROPIC_BASE_URL="https://sats4tokens.com"',
  },
  {
    id: 'max-output-tokens',
    test: (s) =>
      (/max_output_tokens|max_tokens/i.test(s) && /(?:\b403\b|quota|exceed|limit|reserve|not\s+enough|insufficient)/i.test(s))
      || (/\b403\b/.test(s) && /(?:insufficient_user_quota|insufficient\s+quota|quota\s+is\s+not\s+enough|remain\s+quota|pre-?consume|quota\s+exhausted)/i.test(s)),
    title: '403 Upfront Quota Reservation / max_output_tokens Too High',
    summary: 'The gateway reserves max output token budget before a turn starts; Claude Code defaults can exceed a small ($1-$10) key balance.',
    steps: [
      'Set CLAUDE_CODE_MAX_OUTPUT_TOKENS=4096 in your shell or ~/.claude/settings.json.',
      'Check remaining key balance and top up the same key if it is near $0 (no config change required).',
    ],
    fixCommand: 'export CLAUDE_CODE_MAX_OUTPUT_TOKENS=4096',
  },
  {
    id: 'codex-only-model',
    test: (s) =>
      (/(?:codex|claude\s*code\s*only|claude-code-only|official\s+client|client_not_allowed|client\s+restricted|only\s+accept)/i.test(s)
        && /(?:\b403\b|only|client|restrict|reject|not\s+allowed|required)/i.test(s))
      || (/\b403\b/.test(s) && /\bgpt-6(?:\.\d)?-[a-z0-9-]+\b/i.test(s)),
    title: '403 Client-Restricted Model (Codex CLI or Claude Code only)',
    summary: 'GPT-6 routes currently accept official Codex CLI / Desktop clients (wire_api = "responses") only; legacy Claude 4.6-4.8 routes require Claude Code.',
    steps: [
      'For GPT-6 models, run Codex CLI with base_url = "https://sats4tokens.com/v1" and wire_api = "responses".',
      'In Cursor, Cline, Python/Node SDKs, or cURL, switch to an all-client model: claude-sonnet-5-5, claude-opus-5-5, deepseek-flash, or gemini-4-carbon.',
    ],
    fixCommand: 'codex -c model_provider=sats4tokens -m gpt-6-astra',
  },
  {
    id: 'responses-endpoint-404',
    test: (s) =>
      /stream\s+closed\s+before\s+response\.completed/i.test(s)
      || (/\b404\b/.test(s) && /(?:\/responses|responses|not\s+found|unknown\s+path|unrecognized\s+request|\/messages|chat\/completions|route)/i.test(s)),
    title: '404 Endpoint Mismatch (/responses vs /v1/chat/completions or /v1/messages)',
    summary: 'Your Base URL is missing /v1 (sending Codex to /responses instead of /v1/responses) or includes a full endpoint path.',
    steps: [
      'Codex CLI: set base_url = "https://sats4tokens.com/v1" and wire_api = "responses" in ~/.codex/config.toml, then restart Codex.',
      'OpenAI SDK / apps: set Base URL to https://sats4tokens.com/v1 (never paste /chat/completions or /responses into Base URL).',
      'Anthropic SDK / Claude Code: set Base URL to https://sats4tokens.com (without /v1).',
    ],
    fixCommand: 'base_url = "https://sats4tokens.com/v1"',
  },
  {
    id: 'payload-too-large-413',
    test: (s) =>
      /\b413\b/.test(s)
      || /(?:request\s+entity\s+too\s+large|payload\s+too\s+large|body\s+too\s+large|32\s*mb|context_length_exceeded|prompt\s+is\s+too\s+long|maximum\s+context\s+length)/i.test(s),
    title: '413 Payload Too Large (> 32 MB) or Context Window Exceeded',
    summary: 'Coding agents resend full conversation history every turn, so accumulated screenshots, PDFs, or long diffs hit the 32 MB or context cap.',
    steps: [
      'Run /compact (or /clear for a fresh session) in Claude Code to shrink accumulated history.',
      'Paste plain error text instead of full-screen screenshots; rejected 413 requests are never billed.',
    ],
    fixCommand: '/compact',
  },
  {
    id: 'rate-limit-or-quota-429',
    test: (s) =>
      /\b429\b/.test(s)
      || /(?:rate_limit|rate\s+limit|too\s+many\s+requests|insufficient_quota|quota_exceeded|balance\s+is\s+exhausted|out\s+of\s+credit)/i.test(s),
    title: '429 Rate Limit or Depleted Key Balance',
    summary: 'Either an upstream channel hit a short burst rate limit, or this prepaid key has run out of balance.',
    steps: [
      'Check live remaining balance in the "Have an existing key?" drawer and top up the same key if low.',
      'If balance is still healthy, wait 15-30 seconds and retry — routing fails over automatically across upstreams.',
    ],
    fixCommand: '',
  },
  {
    id: 'upstream-timeout-5xx',
    test: (s) =>
      /\b(?:502|503|504|524|529)\b/.test(s)
      || /(?:bad\s+gateway|gateway\s+timeout|upstream\s+timeout|timed?\s+out|etimedout|econnreset|stream\s+interrupted|overloaded_error|socket\s+hang\s+up)/i.test(s),
    title: '502 / 504 / 524 Upstream Timeout or Interrupted Stream',
    summary: 'A long reasoning turn timed out or the upstream connection dropped mid-stream.',
    steps: [
      'Set your client HTTP timeout to at least 120 seconds for heavy reasoning or large diffs.',
      'Retry the turn — the gateway automatically fails over to another upstream route (inspect /network).',
    ],
    fixCommand: '',
  },
];

const UNKNOWN_RESULT = {
  id: 'unknown',
  matched: false,
  title: 'Unrecognized error format',
  summary: 'This message did not match one of the 8 known gateway error signatures.',
  steps: [
    'Verify Base URL: https://sats4tokens.com (no /v1) for Claude Code / Anthropic SDK, or https://sats4tokens.com/v1 for Codex / OpenAI apps.',
    'Check your key balance in the Existing Key drawer and live upstream health at /network.',
    'If it persists, open a GitHub issue or DM @sats4tokens with the redacted error text above — never share your /pay/ URL or API key.',
  ],
  fixCommand: '',
};

export function diagnoseError(raw) {
  const { text: sanitized, count: redactedCount } = redactSecretsWithCount(raw);
  const trimmed = sanitized.trim();
  if (!trimmed) {
    return {
      id: 'empty',
      matched: false,
      title: 'Paste an error log to diagnose it locally',
      summary: 'Everything runs 100% inside your browser. API keys, Bearer tokens, Cashu tokens, NWC URIs, and /pay/ order IDs are scrubbed before matching.',
      steps: [],
      fixCommand: '',
      sanitized: '',
      redactedCount: 0,
    };
  }
  for (const rule of ERROR_RULES) {
    if (rule.test(trimmed)) {
      return {
        id: rule.id,
        matched: true,
        title: rule.title,
        summary: rule.summary,
        steps: [...rule.steps],
        fixCommand: rule.fixCommand,
        sanitized: trimmed,
        redactedCount,
      };
    }
  }
  return {
    ...UNKNOWN_RESULT,
    steps: [...UNKNOWN_RESULT.steps],
    sanitized: trimmed,
    redactedCount,
  };
}

export function mountErrorDoctor(rootEl) {
  if (!rootEl || typeof document === 'undefined') return null;

  const wrap = document.createElement('div');
  wrap.className = 'errdoc';

  const intro = document.createElement('p');
  intro.className = 'hint';
  intro.textContent = 'Paste any API error or stack trace below. Runs 100% locally in your browser (zero network calls) and automatically scrubs sk- keys, Bearer tokens, Cashu tokens, NWC links, and /pay/ IDs.';

  const input = document.createElement('textarea');
  input.className = 'errdoc-input';
  input.rows = 4;
  input.spellcheck = false;
  input.placeholder = 'Example: 403 insufficient quota (max_output_tokens), 401 /v1/v1/messages, 404 /responses, 413 payload too large, 429, 524 timeout…';
  input.setAttribute('aria-label', 'Paste API error message for local diagnosis');

  const controls = document.createElement('div');
  controls.className = 'errdoc-actions';

  const diagnoseBtn = document.createElement('button');
  diagnoseBtn.type = 'button';
  diagnoseBtn.className = 'primary errdoc-btn';
  diagnoseBtn.textContent = 'Diagnose locally';

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'btn-subtle errdoc-clear';
  clearBtn.textContent = 'Clear';

  const privacyBadge = document.createElement('span');
  privacyBadge.className = 'guide-pill ok-pill errdoc-badge';
  privacyBadge.textContent = '100% browser-local · 0 network calls';

  controls.append(diagnoseBtn, clearBtn, privacyBadge);

  const out = document.createElement('div');
  out.className = 'errdoc-result';
  out.setAttribute('aria-live', 'polite');
  out.hidden = true;

  function renderDiagnosis() {
    const raw = input.value;
    const res = diagnoseError(raw);
    if (res.redactedCount > 0 && raw !== res.sanitized) {
      input.value = res.sanitized;
    }
    if (res.id === 'empty') {
      out.hidden = true;
      out.replaceChildren();
      privacyBadge.textContent = '100% browser-local · 0 network calls';
      return;
    }

    privacyBadge.textContent = res.redactedCount > 0
      ? `100% local · scrubbed ${res.redactedCount} secret${res.redactedCount === 1 ? '' : 's'}`
      : '100% browser-local · 0 network calls';

    const title = document.createElement('h4');
    title.className = 'errdoc-title';
    title.textContent = res.title;

    const summary = document.createElement('p');
    summary.className = 'errdoc-summary';
    summary.textContent = res.summary;

    const list = document.createElement('ol');
    list.className = 'errdoc-steps';
    for (const step of res.steps) {
      const li = document.createElement('li');
      li.textContent = step;
      list.append(li);
    }

    const kids = [title, summary, list];

    if (res.fixCommand) {
      const cmdRow = document.createElement('div');
      cmdRow.className = 'guide-copy-line errdoc-cmd';
      const code = document.createElement('code');
      code.textContent = res.fixCommand;
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'guide-copy-btn';
      copyBtn.textContent = 'Copy fix';
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(res.fixCommand);
          copyBtn.textContent = 'Copied ✓';
          setTimeout(() => { copyBtn.textContent = 'Copy fix'; }, 1400);
        } catch {
          copyBtn.textContent = 'Select & copy';
        }
      });
      cmdRow.append(code, copyBtn);
      kids.push(cmdRow);
    }

    out.replaceChildren(...kids);
    out.hidden = false;
  }

  diagnoseBtn.addEventListener('click', renderDiagnosis);
  input.addEventListener('input', () => {
    if (input.value.trim()) renderDiagnosis();
    else {
      out.hidden = true;
      out.replaceChildren();
    }
  });
  clearBtn.addEventListener('click', () => {
    input.value = '';
    out.hidden = true;
    out.replaceChildren();
    privacyBadge.textContent = '100% browser-local · 0 network calls';
    input.focus();
  });

  wrap.append(intro, input, controls, out);
  rootEl.replaceChildren(wrap);
  return { diagnose: renderDiagnosis };
}

if (typeof window !== 'undefined') {
  window.s4tErrorDoctor = { redactSecrets, redactSecretsWithCount, diagnoseError, mountErrorDoctor, ERROR_RULES };
}
