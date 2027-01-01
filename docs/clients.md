# 7-Client Production Integration Guide (English)

One prepaid `sk-…` API key from [sats4tokens.com](https://sats4tokens.com/buy) works across **51 models** with no account, no email, and no KYC. Choose your client below — pay strict attention to whether your tool expects the **Anthropic root URL** (`https://sats4tokens.com`, **no `/v1`**) or the **OpenAI-compatible base URL** (`https://sats4tokens.com/v1`, **with `/v1`**).

---

## Quick URL & Protocol Matrix

| # | Client | Protocol | Base URL | Default Model |
|---|---|---|---|---|
| 1 | **Claude Code** | Anthropic Messages | `https://sats4tokens.com` *(no `/v1`)* | `claude-sonnet-5-5` |
| 2 | **Codex CLI** | OpenAI Responses | `https://sats4tokens.com/v1` *(with `/v1`)* | `gpt-6-astra` |
| 3 | **Cursor** | OpenAI Chat Completions | `https://sats4tokens.com/v1` *(with `/v1`)* | `claude-sonnet-5-5` |
| 4 | **OpenAI SDK** | OpenAI Chat Completions | `https://sats4tokens.com/v1` *(with `/v1`)* | `deepseek-flash` |
| 5 | **Anthropic SDK** | Anthropic Messages | `https://sats4tokens.com` *(no `/v1`)* | `claude-sonnet-5-5` |
| 6 | **OpenClaw / Cline** | OpenAI `/v1` or Anthropic root | `https://sats4tokens.com/v1` or root | `claude-sonnet-5-5` |
| 7 | **raw cURL / x402** | HTTP + BOLT11 / Cashu / x402 | `https://sats4tokens.com` + `/v1` | Any of 51 models |

---

## 1. Claude Code (Terminal CLI & VS Code Extension)

```sh
export ANTHROPIC_BASE_URL="https://sats4tokens.com"
export ANTHROPIC_AUTH_TOKEN="sk-your-key"
export ANTHROPIC_MODEL="claude-sonnet-5-5"
export ANTHROPIC_DEFAULT_SONNET_MODEL="claude-sonnet-5-5"
export ANTHROPIC_DEFAULT_HAIKU_MODEL="claude-haiku-5-5"
export CLAUDE_CODE_MAX_OUTPUT_TOKENS=4096
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
claude
```

Persist in `~/.claude/settings.json` under `"env"`. Always keep `CLAUDE_CODE_MAX_OUTPUT_TOKENS=4096` on small prepaid keys ($1–$10) so upfront max-token balance reservation does not trigger `403 insufficient quota`.

---

## 2. Codex CLI (`wire_api = "responses"`)

Add to `~/.codex/config.toml`:

```toml
model_provider = "sats4tokens"
model = "gpt-6-astra"
review_model = "gpt-6-astra"
model_reasoning_effort = "high"
disable_response_storage = true

[model_providers.sats4tokens]
name = "Sats4Tokens"
base_url = "https://sats4tokens.com/v1"
env_key = "SATS4TOKENS_API_KEY"
wire_api = "responses"
```

Run in shell:

```sh
export SATS4TOKENS_API_KEY="sk-your-key"
codex -c model_provider=sats4tokens -m gpt-6-astra
```

---

## 3. Cursor

1. Open **Settings -> Models -> OpenAI API Key**.
2. Paste your `sk-…` key.
3. Toggle **Override OpenAI Base URL** ON and enter `https://sats4tokens.com/v1`.
4. Under **Add Custom Model**, add `claude-sonnet-5-5`, `claude-opus-5-5`, `deepseek-v4-pro`, `gemini-4-carbon`, `glm-5.4`, or `grok-4.7`.
5. Note: current `gpt-6*` text routes require Codex CLI (`wire_api = "responses"`); use Claude 5.5, DeepSeek V4.1, Gemini 4, GLM 5.4, Qwen 3.8, Grok 4.7, or MiniMax M3 inside Cursor.

---

## 4. OpenAI SDK (Python & TypeScript)

### Python (`pip install openai`)

```python
from openai import OpenAI

client = OpenAI(
    base_url="https://sats4tokens.com/v1",
    api_key="sk-your-key",
    timeout=120.0,
)

res = client.chat.completions.create(
    model="deepseek-flash",
    messages=[{"role": "user", "content": "Reply OK only"}],
)
print(res.choices[0].message.content)
```

### TypeScript / Node.js (`npm install openai`)

```ts
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "https://sats4tokens.com/v1",
  apiKey: "sk-your-key",
  timeout: 120_000,
});

const res = await client.chat.completions.create({
  model: "claude-sonnet-5-5",
  messages: [{ role: "user", content: "Reply OK only" }],
});
console.log(res.choices[0].message.content);
```

---

## 5. Anthropic SDK (Python & TypeScript)

Always pass the **root URL without `/v1`** so the SDK appends `/v1/messages` cleanly.

### Python (`pip install anthropic`)

```python
import anthropic

client = anthropic.Anthropic(
    base_url="https://sats4tokens.com",
    api_key="sk-your-key",
    timeout=120.0,
)

msg = client.messages.create(
    model="claude-sonnet-5-5",
    max_tokens=1024,
    system=[{"type": "text", "text": "Be concise.", "cache_control": {"type": "ephemeral"}}],
    messages=[{"role": "user", "content": "Explain NUT-09 Cashu restore in 2 sentences."}],
)
print(msg.content[0].text)
```

### TypeScript / Node.js (`npm install @anthropic-ai/sdk`)

```ts
import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic({
  baseURL: "https://sats4tokens.com",
  apiKey: "sk-your-key",
});

const msg = await client.messages.create({
  model: "claude-sonnet-5-5",
  max_tokens: 1024,
  system: [{ type: "text", text: "Be concise.", cache_control: { type: "ephemeral" } }],
  messages: [{ role: "user", content: "Reply OK only" }],
});
console.log(msg.content[0]);
```

---

## 6. OpenClaw / Cline

### OpenClaw (`~/.openclaw/.env` + `~/.openclaw/openclaw.json`)

Set `SATS4TOKENS_API_KEY=sk-your-key` in `~/.openclaw/.env`, then merge into `~/.openclaw/openclaw.json`:

```json
{
  "agents": {
    "defaults": {
      "model": {
        "primary": "sats4tokens/claude-sonnet-5-5",
        "fallbacks": ["sats4tokens/deepseek-flash", "sats4tokens/gemini-4-carbon"]
      }
    }
  },
  "models": {
    "mode": "merge",
    "providers": {
      "sats4tokens": {
        "baseUrl": "https://sats4tokens.com/v1",
        "apiKey": "${SATS4TOKENS_API_KEY}",
        "api": "openai-completions",
        "models": [
          { "id": "claude-sonnet-5-5", "name": "claude-sonnet-5-5", "input": ["text", "image"], "contextWindow": 200000 },
          { "id": "deepseek-flash", "name": "deepseek-flash", "input": ["text"], "contextWindow": 128000 },
          { "id": "gemini-4-carbon", "name": "gemini-4-carbon", "input": ["text", "image"], "contextWindow": 200000 }
        ]
      }
    }
  }
}
```

### Cline / Roo Code (VS Code)

- **Anthropic native mode (recommended for Claude 5.5 caching):** Provider = `Anthropic`, Base URL = `https://sats4tokens.com` (no `/v1`), API Key = `sk-your-key`, Model = `claude-sonnet-5-5`.
- **OpenAI Compatible mode:** Provider = `OpenAI Compatible`, Base URL = `https://sats4tokens.com/v1`, API Key = `sk-your-key`, Model = `deepseek-flash` or `claude-sonnet-5-5`.

---

## 7. raw cURL / x402

### Step A: Provision a prepaid key via plain HTTP (Lightning / Cashu / USDC)

```sh
# 1. Create a $1 order (returns {"id":"CK..."})
curl -s -X POST https://sats4tokens.com/api/buy \
  -H "Content-Type: application/json" \
  -d '{"money":"1","currency":"usd"}'

# 2a. Pay with Cashu token:
curl -s -X POST https://sats4tokens.com/api/order/CK_ORDER_ID/token \
  -H "Content-Type: application/json" \
  -d '{"token":"cashuB..."}'

# 2b. Or request a Lightning BOLT11 invoice (or /stable with {"rail":"base-usdc"}):
curl -s -X POST https://sats4tokens.com/api/order/CK_ORDER_ID/invoice

# 3. Poll until apiKey appears:
curl -s https://sats4tokens.com/api/order/CK_ORDER_ID
```

### Step B: Call any model with raw cURL

```sh
# OpenAI Chat Completions
curl https://sats4tokens.com/v1/chat/completions \
  -H "Authorization: Bearer sk-your-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"deepseek-flash","messages":[{"role":"user","content":"Reply OK only"}]}'

# Anthropic Messages
curl https://sats4tokens.com/v1/messages \
  -H "x-api-key: sk-your-key" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{"model":"claude-sonnet-5-5","max_tokens":64,"messages":[{"role":"user","content":"Reply OK only"}]}'
```

### Step C: x402 & NUT-24 Payment Header Pattern

For agentic pay-per-request workflows and protocol simulations (explore live wire exchanges in the offline `/playground`), standard HTTP payment headers follow:

1. **x402 (USDC on Base):** Server challenges with `HTTP/1.1 402 Payment Required` and `PAYMENT-REQUIRED` JSON (`scheme: "exact"`, `network: "eip155:8453"`, `maxAmountRequired`); client retries with `PAYMENT-SIGNATURE` payload and receives `PAYMENT-RESPONSE` receipt.
2. **NUT-24 Cashu header:** Client attaches `X-Cashu: cashuB…` directly on the request header; server swaps the token atomically and returns the completion.
