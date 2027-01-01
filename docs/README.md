# Sats4Tokens docs

| doc | for |
|---|---|
| [User guide](user-guide.md) | buying a key with Lightning, Cashu (or USDT/USDC, where the shop turns it on) and using it (OpenAI SDK, curl, Claude Code) |
| [App & model setup guide](apps.md) | step-by-step setup for Claude Desktop, Claude Code, Codex CLI, DeepSeek / Qwen / Gemini / Grok / MiniMax, CC Switch, OpenCode, OpenClaw, Cursor, Cline, Chatbox, SDKs, Images API, and troubleshooting (also served live at `/guide`) |
| [7-client production quickstart](clients.md) | focused English production guides for Claude Code, Codex CLI, Cursor, OpenAI SDK, Anthropic SDK, OpenClaw/Cline, and raw cURL/x402 |
| [Self-hosting](self-hosting.md) | running your own shop in front of a new-api relay: setup, mint choice, HTTPS, backups, withdrawals, upgrades |
| [HTTP API](api.md) | every endpoint the gateway serves, with request / response shapes |
| [Agent example](../examples/agent-buy-key.ts) | a script (no dependencies) that buys and pays for a key: `node examples/agent-buy-key.ts 1 [cashu-token]` |
| [How it works](how-it-works.md) | order lifecycle, the ledger, exactly-once settlement and crash recovery |

Also here: [slides.pdf](slides.pdf) (our bitcoin++ Berlin 2026 pitch; prices were in USD then) and `images/` (screenshots built from mock orders; `2-flow.png` and `3-keypage.png` show today's EUR pages).
