# 应用与模型接入教程（中文版）

> **语言切换：** [English (英文版)](apps.md) · **中文版**  
> **在线交互式教程：** 直接打开站点的 `/guide/zh`（中文）或 `/guide`（English），可在本地浏览器填入你的 API Key 并一键复制所有最新模型配置。

一把预付 API Key 即可调用全站所有模型——免注册、免实名、无需分别申请各家官方账号。下文示例均使用中性占位域名 `https://relayups.example`，实际使用时请替换为你自己 `/pay/…` 订单页上显示的 `API Base URL`。

---

## 一、先看当前客户端兼容范围（避免接错报 403）

| 模型系列 | 当前支持的客户端 | Base URL 怎么填 |
|---|---|---|
| **Claude 系列**（`claude-opus-5-5`、`claude-sonnet-5-5`、`claude-haiku-5-5`、`claude-fable-5-2` 等） | **全客户端与 SDK 通用**——Claude Code（命令行 CLI / IDE 插件）、Claude Desktop、Cursor、Cline、Roo Code、Chatbox、Cherry Studio、Open WebUI、OpenCode、OpenClaw、Anthropic/OpenAI SDK 与 curl 均可使用标准模型名直接接入，无客户端限制。 | Anthropic 原生协议填 `https://relayups.example`（**不带 `/v1`**）；OpenAI 兼容客户端填 `https://relayups.example/v1`（**带 `/v1`**） |
| **GPT 系列**（`gpt-6.3-astra`、`gpt-6-astra`、`gpt-6.1-sol`、`gpt-6.2-sol` 等） | **目前仅限 Codex CLI 与 Codex 桌面端**（`wire_api = "responses"`）。暂不支持直接接入第三方通用客户端或裸 SDK/curl，后续将上线通用客户端可用的 GPT 通道。 | `https://relayups.example/v1`（**必须带 `/v1`**） |
| **DeepSeek V4.1、Gemini 4、GLM 5.4、Qwen 3.8、Grok 4.7、MiniMax M3** | **全客户端与 SDK 通用**——Cursor、Cline、Roo Code、Chatbox、Cherry Studio、Open WebUI、OpenCode、OpenClaw、Python/Node SDK 与 curl 均可直接使用，无客户端限制。 | `https://relayups.example/v1`（**必须带 `/v1`**） |
| **图片生成**（`gpt-image-2`、`grok-imagine-image`） | OpenAI Images API（`/v1/images/generations`、`/v1/images/edits`）。 | `https://relayups.example/v1`（**必须带 `/v1`**） |

切勿把具体接口路径（例如 `/v1/responses` 或 `/v1/chat/completions`）直接填进 **Base URL** 框里。

---

## 二、Claude 桌面 App（Claude Desktop）

**全线在售 Claude 模型**（`claude-opus-5-5`、`claude-sonnet-5-5`、`claude-haiku-5-5`、`claude-fable-5-2` 等）均已支持在 Claude Desktop（Chat / Code / Cowork）中直接使用标准模型名接入，Base URL 填 `https://relayups.example`（**不带 `/v1`**）。

**先分清：** Claude 桌面 App（图形界面，含 Chat / Code / Cowork）与终端版 Claude Code 的配置**互不共用**。在 CC Switch 左侧栏里，带桌面角标的「**Claude Desktop**」与终端「**Claude**」是两个独立页签。

### 方案 A：通过 CC Switch 配置（推荐）

1. 安装官方 [Claude Desktop](https://claude.ai/download) 与 [CC Switch](https://ccswitch.io/)（建议 v4.0.48 及以上）。
2. 打开 CC Switch，左侧栏切到带桌面图标的 **Claude Desktop**（不要选成终端 *Claude*）。
3. 点击 **添加供应商（Add Provider）**，填入：
   - **供应商名称：** `RelayUPS`（或任意便于辨认的名字）
   - **Base URL：** `https://relayups.example`（**不带 `/v1`**）
   - **API Key：** 你的 `sk-…` 密钥
   - **三档模型：** `claude-opus-5-5` / `claude-sonnet-5-5` / `claude-haiku-5-5`（以站点 `/buy#s1` 实时列表为准）
4. 模型名请始终填写标准名称，**不要加 `[1m]` 后缀**——这样会走 **Direct 直连模式**，生效后无需让 CC Switch 后台常驻。
5. 保存并启用该供应商。

> **最关键一步——必须彻底退出并重启 Claude Desktop：** 只点窗口上的关闭按钮（`×`）只是隐藏到后台，**不会**加载新配置！
> - **macOS：** 切到 Claude Desktop 后按 `⌘Q`（或顶部菜单 **Claude → Quit Claude**）彻底退出，再重新打开。
> - **Windows：** 在桌面右下角系统托盘右键 Claude 图标 → **Quit / 退出** 彻底关闭，再重新打开。

*（如果你已经在 CC Switch 终端 `Claude` 页签配好，可直接切到 **Claude Desktop** 页签，点击「从 Claude Code 导入现有供应商」一键迁移。）*

### 方案 B：不装 CC Switch，使用内置开发者模式

1. 在 Claude Desktop 顶部菜单依次点击 **Help → Troubleshooting → Enable Developer Mode**。
2. 打开 **Developer → Configure Third-Party Inference**。
3. 填入 Base URL `https://relayups.example`（不带 `/v1`）与你的 `sk-…` API Key。
4. 保存后同样彻底退出（`⌘Q` / 托盘退出）并重开。

---

## 三、Claude Code（终端 CLI 与 VS Code 扩展）

如尚未安装 Claude Code：

```sh
npm install -g @anthropic-ai/claude-code
```

### 快速启动（macOS / Linux — Bash / Zsh）

```sh
export ANTHROPIC_BASE_URL="https://relayups.example"
export ANTHROPIC_AUTH_TOKEN="sk-your-key"
export ANTHROPIC_MODEL="claude-sonnet-5-5"
export ANTHROPIC_DEFAULT_SONNET_MODEL="claude-sonnet-5-5"
export ANTHROPIC_DEFAULT_HAIKU_MODEL="claude-haiku-5-5"
export CLAUDE_CODE_MAX_OUTPUT_TOKENS=4096
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
claude
```

### 快速启动（Windows PowerShell）

```powershell
$env:ANTHROPIC_BASE_URL = 'https://relayups.example'
$env:ANTHROPIC_AUTH_TOKEN = 'sk-your-key'
$env:ANTHROPIC_MODEL = 'claude-sonnet-5-5'
$env:ANTHROPIC_DEFAULT_SONNET_MODEL = 'claude-sonnet-5-5'
$env:ANTHROPIC_DEFAULT_HAIKU_MODEL = 'claude-haiku-5-5'
$env:CLAUDE_CODE_MAX_OUTPUT_TOKENS = '4096'
$env:CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
claude
```

### 持久化配置（`~/.claude/settings.json`）

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "https://relayups.example",
    "ANTHROPIC_AUTH_TOKEN": "sk-your-key",
    "ANTHROPIC_MODEL": "claude-sonnet-5-5",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "claude-sonnet-5-5",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "claude-haiku-5-5",
    "CLAUDE_CODE_MAX_OUTPUT_TOKENS": "4096",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"
  }
}
```

**实用提醒：**
- 小额 Key 请保留 `CLAUDE_CODE_MAX_OUTPUT_TOKENS=4096`：网关会在请求开始前按最大输出 token 预扣额度，不设上限时小余额 Key 容易在第一轮就报 `403 insufficient quota`。
- 配置 `ANTHROPIC_DEFAULT_HAIKU_MODEL` 后，标题生成、摘要等后台小任务按 Haiku 计费，更省额度。
- 验证时直接运行 `claude`，不要使用 `claude --bare`（会忽略自定义配置）。

---

## 四、Codex CLI 与 Codex 桌面端（OpenAI Responses API）

Codex 走 Responses API（`wire_api = "responses"`），Base URL **必须带 `/v1`**。

### `~/.codex/config.toml`

```toml
model_provider = "relayups"
model = "gpt-6-astra"
review_model = "gpt-6-astra"
model_reasoning_effort = "high"
disable_response_storage = true

[model_providers.relayups]
name = "RelayUPS"
base_url = "https://relayups.example/v1"
env_key = "RELAYUPS_API_KEY"
wire_api = "responses"
```

终端启动：

```sh
export RELAYUPS_API_KEY="sk-your-key"
codex -c model_provider=relayups -m gpt-6-astra
```

### CC Switch（`Codex` 页签）

- **Base URL：** `https://relayups.example/v1`（必须带 `/v1`）
- **API 格式：** `OpenAI Responses`
- **默认模型：** `gpt-6-astra`（或 `gpt-6.1-sol`）
- **Needs Local Routing：** `关闭（Off）`

切换配置后，如 Codex 桌面端已打开，请彻底退出重开并**新建任务**验证。注：GPT Sol / Terra / Astra 单次输入超过 `272,000` tokens 会整笔按长档计费，接近阈值前建议新开会话。

---

## 五、Claude 5.5、DeepSeek V4.1、Gemini 4、GLM 5.4、Qwen 3.8、Grok 4.7 与 MiniMax M3（全客户端通用）

**无客户端限制，现在即可直接接入任意 OpenAI 兼容或 Anthropic 原生客户端、Agent 框架与脚本。** 无需分别注册 Anthropic、DeepSeek、阿里通义、Google、xAI 或 MiniMax 官方账号。

当前在售模型 ID（以站点 `/buy#s1` 实时目录为准）：
- **Anthropic Claude：** `claude-opus-5-5`、`claude-sonnet-5-5`、`claude-haiku-5-5`、`claude-fable-5-2`
- **DeepSeek：** `deepseek-v4.1-flash-1214`、`deepseek-flash`、`deepseek-v4-pro`、`deepseek-v4.1-flash-uncensored`
- **Google Gemini：** `gemini-4-carbon`、`gemini-4-neon`、`gemini-4-hydrogen`、`gemini-3.8-flash`
- **智谱 GLM：** `glm-5.4`
- **阿里通义 Qwen：** `qwen3.8-max`、`qwen3.8-flash`
- **xAI Grok：** `grok-4.7`、`grok-4.6`、`grok-4.5`
- **MiniMax：** `minimax-m3`、`minimax-m2.5`

### 图形客户端（Chatbox / Cherry Studio / Open WebUI / Cline / Roo Code / Cursor）

供应商类型请选择 **OpenAI Compatible（OpenAI 兼容）**（不要选客户端里写死官方域名的预设，除非该预设允许自定义 Base URL）：

```text
供应商类型: OpenAI Compatible
Base URL:  https://relayups.example/v1
API Key:   sk-your-key
Model:     deepseek-flash  # 也可直接填 claude-sonnet-5-5 / claude-opus-5-5 / gemini-4-carbon / glm-5.4 / grok-4.7
```

*（Cline、Roo Code、Chatbox、Cherry Studio 等原生支持 Anthropic 协议的客户端，也可直接选 **Anthropic** 供应商并填根地址 `https://relayups.example`（**不带 `/v1`**）调用 Claude 模型。）*

### curl 2 秒连通测试

OpenAI Chat Completions（`/v1/chat/completions`）：

```sh
curl https://relayups.example/v1/chat/completions \
  -H "Authorization: Bearer sk-your-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"deepseek-flash","messages":[{"role":"user","content":"只回复 OK"}],"max_tokens":32}'
```

Anthropic Messages API（`/v1/messages`，根地址不带 `/v1`）：

```sh
curl https://relayups.example/v1/messages \
  -H "x-api-key: sk-your-key" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{"model":"claude-sonnet-5-5","max_tokens":64,"messages":[{"role":"user","content":"只回复 OK"}]}'
```

### Python（`openai` SDK）

```python
from openai import OpenAI

client = OpenAI(
    base_url="https://relayups.example/v1",
    api_key="sk-your-key",
    timeout=120.0,
)

res = client.chat.completions.create(
    model="deepseek-flash",  # 可直接换为 deepseek-v4-pro / qwen3.8-max / gemini-3.8-flash / grok-4.7 / minimax-m3
    messages=[{"role": "user", "content": "用两句话介绍一下比特币电子现金 Cashu。"}],
)
print(res.choices[0].message.content)
```

### Node.js / TypeScript（`openai` SDK）

```js
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "https://relayups.example/v1",
  apiKey: "sk-your-key",
  timeout: 120_000,
});

const res = await client.chat.completions.create({
  model: "deepseek-flash",
  messages: [{ role: "user", content: "只回复 OK" }],
});
console.log(res.choices[0].message.content);
```

> **深度思考 / 推理模型提示：** 调用 `deepseek-v4-pro`、`grok-4.7` 等推理模型时，建议把客户端超时时间设为 `>= 120s`，避免思考过程耗时较长被客户端提前断开。

---

## 六、CC Switch（多应用管理 & Priority-2 故障兜底）

保留主力订阅在 Priority 1，把永不过期的预付 Key 配为 **Priority 2 故障兜底**，遇到 `429`、`500`、`502`、`503` 或 `529` 自动无缝切换：

```json
{
  "name": "RelayUPS UPS (Eco ~50% Off)",
  "category": "claude",
  "priority": 2,
  "role": "failover",
  "failoverOn": [429, 500, 502, 503, 529],
  "settingsConfig": {
    "env": {
      "ANTHROPIC_BASE_URL": "https://relayups.example",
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

## 七、OpenCode

> **当前兼容说明：** **Claude 5.5**（`claude-opus-5-5`、`claude-sonnet-5-5`、`claude-haiku-5-5`、`claude-fable-5-2`）以及 DeepSeek V4.1、Gemini 4、GLM 5.4、Qwen 3.8、Grok 4.7、MiniMax M3 均已支持在 OpenCode 中开箱即用。仅 GPT 通道（`gpt-6.3-astra`、`gpt-6-astra`、`gpt-6.1-sol`、`gpt-6.2-sol`）目前限官方 Codex 客户端（通用 GPT 通道计划后续上线）。

1. 在 `~/.zshrc` 或 `~/.bashrc` 中导出 Key：
   ```sh
   export RELAYUPS_API_KEY="sk-your-key"
   ```
2. 保存 `~/.config/opencode/opencode.json`：
   ```json
   {
     "$schema": "https://opencode.ai/config.json",
     "model": "relayups/claude-sonnet-5-5",
     "provider": {
       "relayups": {
         "npm": "@ai-sdk/openai-compatible",
         "name": "RelayUPS",
         "options": {
           "baseURL": "https://relayups.example/v1",
           "apiKey": "{env:RELAYUPS_API_KEY}"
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

## 八、OpenClaw

> **当前兼容说明：** **Claude 5.5**（`claude-opus-5-5`、`claude-sonnet-5-5`、`claude-haiku-5-5`、`claude-fable-5-2`）以及 DeepSeek V4.1、Gemini 4、GLM 5.4、Qwen 3.8、Grok 4.7、MiniMax M3 均已支持在 OpenClaw 中通过 `openai-completions` 直接使用。仅 GPT 通道目前限官方 Codex 客户端（通用 GPT 通道计划后续上线）。

1. 将 Key 写入 `~/.openclaw/.env`：
   ```env
   RELAYUPS_API_KEY=sk-your-key
   ```
2. 合并到 `~/.openclaw/openclaw.json`：
   ```json
   {
     "agents": {
       "defaults": {
         "model": {
           "primary": "relayups/claude-sonnet-5-5",
           "fallbacks": [
             "relayups/deepseek-flash",
             "relayups/gemini-4-carbon"
           ]
         }
       }
     },
     "models": {
       "mode": "merge",
       "providers": {
         "relayups": {
           "baseUrl": "https://relayups.example/v1",
           "apiKey": "${RELAYUPS_API_KEY}",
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
3. 若后台 gateway 正在运行，执行 `openclaw gateway restart`，再跑 `openclaw models list` 核对。

---

## 九、Cursor、Cline、Roo Code 与聊天客户端

这类第三方客户端现已支持开箱即用 **Claude 5.5**（`claude-opus-5-5`、`claude-sonnet-5-5`、`claude-haiku-5-5`、`claude-fable-5-2`），以及 **DeepSeek V4.1**（`deepseek-v4.1-flash-1214`、`deepseek-flash`、`deepseek-v4-pro`）、**Gemini 4**（`gemini-4-carbon`、`gemini-4-neon`）、**GLM 5.4**（`glm-5.4`）、**Qwen 3.8**（`qwen3.8-max`）、**Grok 4.7**（`grok-4.7`）与 **MiniMax M3**（`minimax-m3`）（仅 GPT 通道目前限官方 Codex 客户端，通用 GPT 通道计划后续上线）：

- **Cursor：** 打开 `Settings → Models → OpenAI API Key`，填入 Key 并开启 **Override OpenAI Base URL**（填 `https://relayups.example/v1`），在 **Add Custom Model** 添加 `claude-sonnet-5-5`、`claude-opus-5-5`、`deepseek-v4-pro`、`gemini-4-carbon`、`grok-4.7` 等模型名。
- **Cline / Roo Code：** 选择 `OpenAI Compatible`（Base URL 填 `https://relayups.example/v1`）即可直接调用 Claude 5.5、DeepSeek、Gemini、GLM、Qwen、Grok 或 MiniMax；也可选择 `Anthropic` 并填根地址 `https://relayups.example`（**不带 `/v1`**）直连 Claude `/v1/messages`。
- **Chatbox / Cherry Studio / Open WebUI：** 新建 `OpenAI Compatible` 供应商，填入 `https://relayups.example/v1` 与 Key（或新建 `Anthropic` 供应商并填 `https://relayups.example` 不带 `/v1`），即可直接选择 `claude-sonnet-5-5`、`claude-opus-5-5`、DeepSeek、Gemini、GLM、Qwen、Grok 或 MiniMax。

---

## 十、图片生成（`/v1/images/generations`）

图片模型（如 `gpt-image-2`、`grok-imagine-image`）仅支持 **Images API**，不能填进聊天接口：

```sh
curl https://relayups.example/v1/images/generations \
  -H "Authorization: Bearer sk-your-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-image-2","prompt":"A minimalist orange bitcoin icon on a dark background","size":"1024x1024","quality":"low","n":1}'
```

---

## 十一、常见报错排查

| 现象 / 报错 | 原因与解决方法 |
|---|---|
| 在 Cursor / Cline / Chatbox / Python SDK / curl 里调 GPT 报 `403` / 客户端不支持 | 目前 GPT 通道（`gpt-6.3-astra`、`gpt-6-astra`、`gpt-6.1-sol`、`gpt-6.2-sol`）仅限 **Codex CLI / Codex 桌面端**（`wire_api = "responses"`），通用 GPT 通道计划后续上线。第三方客户端与 SDK 可直接使用 **Claude 5.5**（`claude-opus-5-5`、`claude-sonnet-5-5`、`claude-haiku-5-5`、`claude-fable-5-2`）、DeepSeek V4.1、Gemini 4、GLM 5.4、Qwen 3.8、Grok 4.7 或 MiniMax M3。 |
| `401 Invalid API Key` / `Unauthorized` | 检查 Key 首尾是否多复制了空格；Claude / Anthropic 客户端如果误在 `ANTHROPIC_BASE_URL` 末尾加了 `/v1`，请求会变成 `/v1/v1/messages` 导致失败。 |
| `403 Insufficient quota`（仍有余额却被拒） | Claude Code 务必设置 `CLAUDE_CODE_MAX_OUTPUT_TOKENS=4096`（预扣机制）。若余额确实归零，打开原 `/pay/…` 收据页点击 **Top up this key**，原 Key 立刻恢复可用。 |
| Codex 报 `stream closed before response.completed` 或 `404 /responses` | Codex Base URL 少了 `/v1`（或填成了 `/v1/responses`）。改为 `base_url = "https://relayups.example/v1"` + `wire_api = "responses"`。 |
| Claude Desktop 改完 CC Switch 不生效 | 检查是否配在了 **Claude Desktop** 页签（而非终端 `Claude`），随后**彻底退出**（macOS `⌘Q` / Windows 托盘退出）再重开。 |
| `Request body too large`（Claude 32 MB / 网关 80 MB） | 多轮对话反复附带大图/PDF 导致超限。先执行 `/compact`，或回退到大附件之前，或 `/clear` 开新会话。被拒绝的请求不扣费。 |
| 长推理回合流式超时 | 将客户端 HTTP 超时调至 `>= 120s`，并在 `/network` 查看实时上游路由。 |
| 图片模型在聊天窗口报错 | 图片模型仅支持 `/v1/images/generations` 或 `/v1/images/edits`。 |
