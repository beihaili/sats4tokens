# App & Model Setup Guide (English)

> **Interactive web version:** Open `/guide` on your deployment to prefill your API key locally and copy live model configs with one click.

One prepaid API key works across every model on the gateway — no account, no KYC, no separate vendor keys. Examples below use `https://sats4tokens.com` (self-hosted deployments use their own domain, shown on the `/pay/…` key page).

---

## 1. Current Client Compatibility (Read First)

| Model family | Supported clients today | Base URL |
|---|---|---|
| **Claude** (`claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-fable-5-2`, etc.) | **All apps & SDKs** — Claude Code (CLI / IDE extension), Claude Desktop, Cursor, Cline, Roo Code, Chatbox, Cherry Studio, Open WebUI, OpenCode, OpenClaw, Anthropic & OpenAI SDKs, and curl. Standard model names, no client restriction. | `https://sats4tokens.com` (**NO `/v1`** for Anthropic `/v1/messages`) or `https://sats4tokens.com/v1` (**WITH `/v1`** for OpenAI-compatible apps) |
| **GPT** (`gpt-6.3-astra`, `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6.2-sol`, etc.) | **Codex CLI** & **Codex Desktop** (`wire_api = "responses"`) only. Third-party apps & raw SDKs/curl are not yet supported on current GPT routes — general-API GPT routes are planned next. | `https://sats4tokens.com/v1` (**WITH `/v1`**) |
| **DeepSeek V4.1, Gemini 4, GLM 5.4, Qwen 3.8, Grok 4.7, MiniMax M3** | **All apps & SDKs** — Cursor, Cline, Roo Code, Chatbox, Cherry Studio, Open WebUI, OpenCode, OpenClaw, Python/Node SDKs, and curl. No client restriction. | `https://sats4tokens.com/v1` (**WITH `/v1`**) |
| **Images** (`gpt-image-2`, `grok-imagine-image`) | OpenAI Images API (`/v1/images/generations`, `/v1/images/edits`). | `https://sats4tokens.com/v1` (**WITH `/v1`**) |

Never paste a specific endpoint path (like `/v1/responses` or `/v1/chat/completions`) into a **Base URL** field.

---

## 2. Claude Desktop (GUI App)

**All active Claude models** (`claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-fable-5-2`, etc.) work out-of-the-box in Claude Desktop (Chat / Code / Cowork) using standard model names and root URL `https://sats4tokens.com` (**no `/v1`**).

**Important distinction:** Claude Desktop (the GUI app with Chat / Code / Cowork) and Claude Code (the terminal CLI) use **separate** configs. In CC Switch, **Claude Desktop** and terminal **Claude** are two distinct sidebar tabs and do not share providers.

### Option A: Configure via CC Switch (recommended)

1. Install [Claude Desktop](https://claude.ai/download) and [CC Switch](https://ccswitch.io/) (v4.0.48+).
2. Open CC Switch and select **Claude Desktop** in the left sidebar (desktop icon — not terminal *Claude*).
3. Click **Add Provider** and enter:
   - **Provider name:** `Sats4Tokens` (or any label you recognize)
   - **Base URL:** `https://sats4tokens.com` (**no `/v1`**)
   - **API Key:** your `sk-…` key
   - **Models:** `claude-opus-5-5` / `claude-sonnet-5-5` / `claude-haiku-5-5` (use live model IDs from `/buy#s1`)
4. Do **not** append `[1m]` to model names — standard IDs use CC Switch **Direct** mode so CC Switch does not need to stay running in the background.
5. Save and enable the provider.

> **Critical step — fully quit and reopen Claude Desktop:** Clicking the window close button (`×`) only hides Claude Desktop in the background and will **not** reload the provider.
> - **macOS:** Focus Claude Desktop and press `⌘Q` (or **Claude → Quit Claude**), then relaunch.
> - **Windows:** Right-click the Claude icon in the bottom-right system tray → **Quit**, then relaunch.

*(Already configured terminal Claude Code in CC Switch? Open the **Claude Desktop** tab and click **Import from Claude Code**.)*

### Option B: Built-in Developer Mode (no CC Switch)

1. In Claude Desktop's menu bar, go to **Help → Troubleshooting → Enable Developer Mode**.
2. Open **Developer → Configure Third-Party Inference**.
3. Enter Base URL `https://sats4tokens.com` (no `/v1`) and your `sk-…` API key.
4. Save, then fully quit (`⌘Q` / system tray Quit) and relaunch Claude Desktop.

---

## 3. Claude Code (Terminal CLI & VS Code)

Install Claude Code if you haven't already:

```sh
npm install -g @anthropic-ai/claude-code
```

### Quick start (macOS / Linux — Bash / Zsh)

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

### Quick start (Windows PowerShell)

```powershell
$env:ANTHROPIC_BASE_URL = 'https://sats4tokens.com'
$env:ANTHROPIC_AUTH_TOKEN = 'sk-your-key'
$env:ANTHROPIC_MODEL = 'claude-sonnet-5-5'
$env:ANTHROPIC_DEFAULT_SONNET_MODEL = 'claude-sonnet-5-5'
$env:ANTHROPIC_DEFAULT_HAIKU_MODEL = 'claude-haiku-5-5'
$env:CLAUDE_CODE_MAX_OUTPUT_TOKENS = '4096'
$env:CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
claude
```

### Persistent config (`~/.claude/settings.json`)

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "https://sats4tokens.com",
    "ANTHROPIC_AUTH_TOKEN": "sk-your-key",
    "ANTHROPIC_MODEL": "claude-sonnet-5-5",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "claude-sonnet-5-5",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "claude-haiku-5-5",
    "CLAUDE_CODE_MAX_OUTPUT_TOKENS": "4096",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"
  }
}
```

**Why these flags matter:**
- Keep `CLAUDE_CODE_MAX_OUTPUT_TOKENS=4096` on small prepaid keys: the relay reserves quota for max output tokens upfront, so uncapped defaults can fail with `403 insufficient quota` before the first turn.
- Setting `ANTHROPIC_DEFAULT_HAIKU_MODEL` routes titles, summaries, and lightweight checks to Haiku instead of your main model.
- Verify with plain `claude` — do **not** run `claude --bare` (which ignores custom settings).

---

## 4. Codex CLI & Codex Desktop (OpenAI Responses API)

Codex requires `wire_api = "responses"` and a Base URL **ending with `/v1`**.

### `~/.codex/config.toml`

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

Then run:

```sh
export SATS4TOKENS_API_KEY="sk-your-key"
codex -c model_provider=sats4tokens -m gpt-6-astra
```

### CC Switch (`Codex` tab)

- **Base URL:** `https://sats4tokens.com/v1` (must include `/v1`)
- **API Format:** `OpenAI Responses`
- **Default Model:** `gpt-6-astra` (or `gpt-6.1-sol`)
- **Needs Local Routing:** `Off`

After changing providers, fully quit and reopen Codex Desktop, then start a **new** task. Note: GPT Sol/Terra/Astra models switch to long-context pricing above `272,000` input tokens per call — start a fresh thread before crossing that threshold.

---

## 5. Claude 5.5, DeepSeek V4.1, Gemini 4, GLM 5.4, Qwen 3.8, Grok 4.7 & MiniMax M3 (All Apps & SDKs)

**No client restriction — works in every OpenAI-compatible or Anthropic-native app, agent framework, and custom script today.** You do not need separate Anthropic, DeepSeek, Alibaba, Google, xAI, or MiniMax accounts.

Live model IDs (check `/buy#s1` for your deployment's current catalog):
- **Anthropic Claude:** `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-fable-5-2`
- **DeepSeek:** `deepseek-v4.1-flash-1214`, `deepseek-flash`, `deepseek-v4-pro`, `deepseek-v4.1-flash-uncensored`
- **Google Gemini:** `gemini-4-carbon`, `gemini-4-neon`, `gemini-4-hydrogen`, `gemini-3.8-flash`
- **Zhipu GLM:** `glm-5.4`
- **Alibaba Qwen:** `qwen3.8-max`, `qwen3.8-flash`
- **xAI Grok:** `grok-4.7`, `grok-4.6`, `grok-4.5`
- **MiniMax:** `minimax-m3`, `minimax-m2.5`

### GUI Chat & Coding Apps (Chatbox, Cherry Studio, Open WebUI, Cline, Roo Code, Cursor)

Choose **OpenAI Compatible** as the provider type (avoid built-in presets with hardcoded vendor URLs unless they allow overriding Base URL):

```text
Provider Type: OpenAI Compatible
Base URL:      https://sats4tokens.com/v1
API Key:       sk-your-key
Model:         deepseek-flash  # or claude-sonnet-5-5, claude-opus-5-5, gemini-4-carbon, glm-5.4, grok-4.7
```

*(Apps with native Anthropic support such as Cline, Roo Code, Chatbox, and Cherry Studio can also select **Anthropic** with Base URL `https://sats4tokens.com` — **no `/v1`** — for Claude models.)*

### curl (instant smoke tests)

OpenAI Chat Completions (`/v1/chat/completions`):

```sh
curl https://sats4tokens.com/v1/chat/completions \
  -H "Authorization: Bearer sk-your-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"deepseek-flash","messages":[{"role":"user","content":"Reply OK only"}],"max_tokens":32}'
```

Anthropic Messages API (`/v1/messages`, root URL without `/v1`):

```sh
curl https://sats4tokens.com/v1/messages \
  -H "x-api-key: sk-your-key" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{"model":"claude-sonnet-5-5","max_tokens":64,"messages":[{"role":"user","content":"Reply OK only"}]}'
```

### Python (`anthropic` SDK — NO `/v1`)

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
    messages=[{"role": "user", "content": "Reply OK only"}],
)
print(msg.content[0].text)
```

### TypeScript / Node.js (`@anthropic-ai/sdk` — NO `/v1`)

```ts
import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic({
  baseURL: "https://sats4tokens.com",
  apiKey: "sk-your-key",
});

const msg = await client.messages.create({
  model: "claude-sonnet-5-5",
  max_tokens: 1024,
  messages: [{ role: "user", content: "Reply OK only" }],
});
console.log(msg.content[0]);
```

### Python (`openai` SDK)

```python
from openai import OpenAI

client = OpenAI(
    base_url="https://sats4tokens.com/v1",
    api_key="sk-your-key",
    timeout=120.0,
)

res = client.chat.completions.create(
    model="deepseek-flash",  # or deepseek-v4-pro, qwen3.8-max, gemini-3.8-flash, grok-4.7, minimax-m3
    messages=[{"role": "user", "content": "Explain Bitcoin ecash in 2 sentences."}],
)
print(res.choices[0].message.content)
```

### Node.js / TypeScript (`openai` SDK)

```js
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "https://sats4tokens.com/v1",
  apiKey: "sk-your-key",
  timeout: 120_000,
});

const res = await client.chat.completions.create({
  model: "deepseek-flash",
  messages: [{ role: "user", content: "Reply OK only" }],
});
console.log(res.choices[0].message.content);
```

> **Reasoning model tip:** For `deepseek-v4-pro` / `grok-4.7` and other reasoning models, set client timeouts to `>= 120s` so long thinking chains don't time out.

### Raw cURL / x402 Autonomous Key Provisioning & Payment Headers

Provision a $1 key directly over HTTP with zero browser:

```sh
# 1. Create a $1 order (returns {"id":"CK..."})
curl -s -X POST https://sats4tokens.com/api/buy \
  -H "Content-Type: application/json" \
  -d '{"money":"1","currency":"usd"}'

# 2. Pay with Cashu ecash (or POST /invoice for Lightning BOLT11, /stable for USDC/USDT)
curl -s -X POST https://sats4tokens.com/api/order/CK_ORDER_ID/token \
  -H "Content-Type: application/json" \
  -d '{"token":"cashuB..."}'

# 3. Poll until apiKey is ready, then call /v1/chat/completions or /v1/messages
curl -s https://sats4tokens.com/api/order/CK_ORDER_ID
```

For standard pay-per-request agent headers (`HTTP 402` x402 `PAYMENT-REQUIRED` / `PAYMENT-SIGNATURE` and NUT-24 `X-Cashu`), open `/playground` to inspect the full wire walkthrough offline.

---

## 6. CC Switch (Multi-App & Priority-2 Failover UPS)

Keep your primary subscription at Priority 1 and add your never-expiring prepaid key at **Priority 2** so Claude Code fails over automatically on `429`, `500`, `502`, `503`, or `529`:

```json
{
  "name": "Sats4Tokens Backup",
  "category": "claude",
  "priority": 2,
  "role": "failover",
  "failoverOn": [429, 500, 502, 503, 529],
  "settingsConfig": {
    "env": {
      "ANTHROPIC_BASE_URL": "https://sats4tokens.com",
      "ANTHROPIC_AUTH_TOKEN": "sk-your-key",
      "ANTHROPIC_MODEL": "claude-sonnet-5-5",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL": "claude-haiku-5-5",
      "CLAUDE_CODE_MAX_OUTPUT_TOKENS": "4096",
      "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"
    }
  }
}
```

---

## 7. OpenCode

> **Compatibility note:** **Claude 5.5** (`claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-fable-5-2`), DeepSeek V4.1, Gemini 4, GLM 5.4, Qwen 3.8, Grok 4.7, and MiniMax M3 all work out-of-the-box in OpenCode via `@ai-sdk/openai-compatible`. Only GPT routes (`gpt-6.3-astra`, `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6.2-sol`) currently require official Codex clients (general-API GPT routes planned next).

1. Export your key in `~/.zshrc` or `~/.bashrc`:
   ```sh
   export SATS4TOKENS_API_KEY="sk-your-key"
   ```
2. Save `~/.config/opencode/opencode.json`:
   ```json
   {
     "$schema": "https://opencode.ai/config.json",
     "model": "sats4tokens/claude-sonnet-5-5",
     "provider": {
       "sats4tokens": {
         "npm": "@ai-sdk/openai-compatible",
         "name": "Sats4Tokens",
         "options": {
           "baseURL": "https://sats4tokens.com/v1",
           "apiKey": "{env:SATS4TOKENS_API_KEY}"
         },
         "models": {
           "claude-sonnet-5-5": { "name": "claude-sonnet-5-5" },
           "claude-opus-5-5": { "name": "claude-opus-5-5" },
           "claude-haiku-5-5": { "name": "claude-haiku-5-5" },
           "deepseek-flash": { "name": "deepseek-flash" },
           "deepseek-v4-pro": { "name": "deepseek-v4-pro" },
           "gemini-4-carbon": { "name": "gemini-4-carbon" },
           "glm-5.4": { "name": "glm-5.4" },
           "qwen3.8-max": { "name": "qwen3.8-max" },
           "grok-4.7": { "name": "grok-4.7" }
         }
       }
     }
   }
   ```

---

## 8. OpenClaw

> **Compatibility note:** **Claude 5.5** (`claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-fable-5-2`), DeepSeek V4.1, Gemini 4, GLM 5.4, Qwen 3.8, Grok 4.7, and MiniMax M3 all work out-of-the-box in OpenClaw under `openai-completions`. Only GPT routes currently require official Codex clients (general-API GPT routes planned next).

1. Put your key in `~/.openclaw/.env`:
   ```env
   SATS4TOKENS_API_KEY=sk-your-key
   ```
2. Merge into `~/.openclaw/openclaw.json`:
   ```json
   {
     "agents": {
       "defaults": {
         "model": {
           "primary": "sats4tokens/claude-sonnet-5-5",
           "fallbacks": [
             "sats4tokens/deepseek-flash",
             "sats4tokens/gemini-4-carbon"
           ]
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
             { "id": "claude-opus-5-5", "name": "claude-opus-5-5", "input": ["text", "image"], "contextWindow": 200000 },
             { "id": "deepseek-flash", "name": "deepseek-flash", "input": ["text"], "contextWindow": 128000 },
             { "id": "qwen3.8-max", "name": "qwen3.8-max", "input": ["text"], "contextWindow": 128000 },
             { "id": "gemini-4-carbon", "name": "gemini-4-carbon", "input": ["text", "image"], "contextWindow": 200000 },
             { "id": "grok-4.7", "name": "grok-4.7", "input": ["text"], "contextWindow": 128000 }
           ]
         }
       }
     }
   }
   ```
3. Run `openclaw gateway restart` (if the gateway runs in the background) and verify with `openclaw models list`.

---

## 9. Cursor, Cline, Roo Code & Chat Apps

Use **Claude 5.5** (`claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-fable-5-2`), **DeepSeek V4.1** (`deepseek-v4.1-flash-1214`, `deepseek-flash`, `deepseek-v4-pro`), **Gemini 4** (`gemini-4-carbon`, `gemini-4-neon`), **GLM 5.4** (`glm-5.4`), **Qwen 3.8** (`qwen3.8-max`), **Grok 4.7** (`grok-4.7`), or **MiniMax M3** (`minimax-m3`) out-of-the-box in all third-party apps today (only GPT routes currently require official Codex clients until general-API GPT routes launch):

- **Cursor:** `Settings → Models → OpenAI API Key` → paste key → toggle **Override OpenAI Base URL** ON → `https://sats4tokens.com/v1` → add model IDs (`claude-sonnet-5-5`, `claude-opus-5-5`, `deepseek-v4-pro`, `gemini-4-carbon`, `grok-4.7`) under **Add Custom Model**.
- **Cline / Roo Code:** Choose `OpenAI Compatible` (Base URL `https://sats4tokens.com/v1`) for Claude 5.5, DeepSeek, Gemini, GLM, Qwen, Grok, or MiniMax — or choose `Anthropic` with Base URL `https://sats4tokens.com` (**no `/v1`**) for native Claude `/v1/messages`.
- **Chatbox / Cherry Studio / Open WebUI:** Add a custom `OpenAI Compatible` provider with `https://sats4tokens.com/v1` and your key (or an `Anthropic` provider with `https://sats4tokens.com`, no `/v1`, for Claude), then pick `claude-sonnet-5-5`, `claude-opus-5-5`, DeepSeek, Gemini, GLM, Qwen, Grok, or MiniMax.

---

## 10. Image Generation (`/v1/images/generations`)

Image models (`gpt-image-2`, `grok-imagine-image`) only work via the **Images API** — do not send them to `/v1/chat/completions`:

```sh
curl https://sats4tokens.com/v1/images/generations \
  -H "Authorization: Bearer sk-your-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-image-2","prompt":"A minimalist orange bitcoin icon on a dark background","size":"1024x1024","quality":"low","n":1}'
```

---

## 11. Troubleshooting

| Symptom | Cause & Fix |
|---|---|
| `403` / client rejected when calling GPT from Cursor, Cline, Chatbox, Python SDK, or curl | Current GPT routes (`gpt-6.3-astra`, `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6.2-sol`) accept **Codex CLI / Codex Desktop** (`wire_api = "responses"`) only (general-API GPT routes planned next). Use **Claude 5.5** (`claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-fable-5-2`), DeepSeek V4.1, Gemini 4, GLM 5.4, Qwen 3.8, Grok 4.7, or MiniMax M3 in third-party apps & SDKs today. |
| `401 Invalid API Key` / `Unauthorized` | Check for stray spaces in the key. On Claude/Anthropic clients, remove any trailing `/v1` from `ANTHROPIC_BASE_URL` (otherwise requests hit `/v1/v1/messages`). |
| `403 Insufficient quota` on a key that still has credit | In Claude Code, set `CLAUDE_CODE_MAX_OUTPUT_TOKENS=4096` (upfront output reservation). If balance reached 0, top up in place on your `/pay/…` receipt link — the same key resumes immediately. |
| Codex `stream closed before response.completed` or `404 /responses` | Missing `/v1` on Codex Base URL (or hardcoded `/v1/responses`). Use `base_url = "https://sats4tokens.com/v1"` and `wire_api = "responses"`. |
| Claude Desktop ignores new CC Switch config | Make sure you edited the **Claude Desktop** tab (not terminal `Claude`), then **fully quit** (`⌘Q` on macOS, system tray Quit on Windows) and relaunch. |
| `Request body too large` (32 MB Claude / 80 MB gateway) | Screenshots/PDFs accumulate across turns. Run `/compact`, rewind before the attachment, or `/clear`. Rejected requests are never billed. |
| Stream timeout on long reasoning turns | Raise client HTTP timeout to `>= 120s` and check `/network` for live upstream routing. |
| Image model fails in chat UI | Image models only support `/v1/images/generations` or `/v1/images/edits`. |
