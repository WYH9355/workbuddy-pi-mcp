# workbuddy-pi-mcp

把 [Pi coding agent](https://github.com/earendil-works/pi) 接进 WorkBuddy：一个 stdio MCP server，对外只暴露一个工具 `pi_run`，主控（WorkBuddy / CodeBuddy / 任意 MCP 客户端）把任务丢给它，Pi 用自己的系统提示词和 `read / bash / edit / write` 工具循环在指定目录里干完，只把最终文本交回。

```
MCP client (WorkBuddy / CodeBuddy / ...)
   │  stdio JSON-RPC  (tools/call pi_run)
   ▼
server.js  ──spawn──▶  pi -p --no-session --provider codebuddy --model deepseek-v4.1-flash "<prompt>"
                              │  (Pi system prompt + 4 built-in tools)
                              ▼
                     CodeBuddy / WorkBuddy 模型网关（CODEBUDDY_API_KEY）
```

## 工具

`pi_run` 参数：

| 参数 | 必填 | 说明 |
|---|---|---|
| `prompt` | ✅ | 交给 Pi 的任务 |
| `cwd` | | 工作目录（绝对路径），默认 MCP 进程 cwd |
| `model` | | 覆盖模型 / 模式，默认 `deepseek-v4.1-flash`，可填 `glm-5` 等（取决于账号可用模型） |
| `timeoutSec` | | 超时秒数，默认 300，范围 10–1800 |
| `session` | | 会话控制：`new`（默认，持久化）、`continue`（续该 cwd 最近一条）、`<session-id>`（续指定会话）、`ephemeral`（不落盘） |
| `brief` | | `true` 时在发给 Pi 的 prompt 末尾追加一行中文约束（结论先行、纯文本、无 Markdown 标题/表格/列表、不超过 120 字），不改写原 prompt 其它内容；默认 `false` |
| `maxChars` | | `>0` 时截断 Pi 最终文本到前 `maxChars` 个字符并附 `…[truncated, original N chars]`；`[session id: ...]` 行不截断；默认 `0` 不限 |
| `watch` | | 默认 `true`：每次 `pi_run` 启动 Pi 前探测 `127.0.0.1:8899`，没开就拉起实时看板 `scripts/watch.mjs`；`watch: false` 或 `PI_WATCH=0` 不拉起。不影响返回值 |
| `trace` | | `off`（默认，输出与旧版一致）或 `summary`：解析 Pi `--mode json` 事件流，在文本末尾追加紧凑步骤列表 `\n\n--- 执行步骤 (N) ---\n1. bash: <命令> → <结果>`（工具名 + 关键参数 + 结果摘要，各截 80 字符；总长封顶 1200 字符，超出尾注 `…(+N 步省略)`）；步骤对象同时放进 `structuredContent.trace` |
| `usage` | | 默认 `false`（不改输出）；`true` 时文本末尾追加两行 `\n\n--- 用量 ---\nsteps=N input=X (cacheRead=Y) output=Z total=T`；数字始终在 `structuredContent.usage`（`{steps, input, cacheRead, output, total}`） |

返回值：`content[0].text` 为 Pi 的最终文本 + 末尾 `[session id: ...]`（退出码非 0 时 `isError: true`，文本里带 `EXIT n` 和 stderr）；同时 `structuredContent.sessionId` 给出会话 ID。开启 `trace: "summary"` 后文本末尾多一段步骤表，`structuredContent.trace` 为 `[{i, tool, arg, result, isError}]` 数组（出错/空输出时 trace 仍保留）。

会话默认持久化在 `~/.pi/agent/sessions/`（与 Pi CLI、Pi Agent Desktop 共用）：同一 `cwd` 下 `session: "continue"` 或带上一次返回的 session id 即可多轮续聊；换 id 即切会话；`--continue` 语义同 Pi CLI。

## 前置

- Node.js 20+（WorkBuddy 自带的那份也行）
- Pi CLI **>= 1.x**：`npm i -g @earendil-works/pi-coding-agent`
- 企微/账号侧：`CODEBUDDY_API_KEY`（在 `https://www.workbuddy.cn/profile/keys` 生成）
- Pi 扩展 `pi-codebuddy-oauth`（把 CodeBuddy 注册成 Pi 的 OpenAI 兼容 provider）

> ⚠️ 不要装旧包 `@mariozechner/pi-coding-agent`（0.x）。它和 `pi-codebuddy-oauth` 1.x 依赖的 `@earendil-works/pi-ai` 不兼容，表现为请求里 **system prompt 和 tools 全丢**，模型会回答“我没有 bash 工具”。

## 安装

### Windows 一键

```powershell
git clone https://github.com/WYH9355/workbuddy-pi-mcp.git
cd workbuddy-pi-mcp
# 方式 A：把 key 作为参数传进去（会 setx 写入用户环境变量）
powershell -ExecutionPolicy Bypass -File .\install.ps1 -ApiKey "ck_你的key"
# 方式 B：先 setx CODEBUDDY_API_KEY "ck_..."，再不带参数运行
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

脚本做四件事：找 node → 装 Pi 1.x → `pi install npm:@tychenjiajun/pi-codebuddy-oauth` → 合并写入 `~/.workbuddy/mcp.json` 的 `mcpServers.pi-agent`（保留已有其它 server）。**幂等**，可重复运行。

### macOS / Linux

```bash
git clone https://github.com/WYH9355/workbuddy-pi-mcp.git
cd workbuddy-pi-mcp
./install.sh
```

key 优先取 `CODEBUDDY_API_KEY` 环境变量，没有则交互输入，落到 `~/.config/pi-mcp/key`（chmod 600）。

### 手动配置（任意 MCP 客户端）

```json
{
  "mcpServers": {
    "pi-agent": {
      "command": "/绝对路径/node",
      "args": ["/绝对路径/workbuddy-pi-mcp/server.js"]
    }
  }
}
```

WorkBuddy 的配置在 `~/.workbuddy/mcp.json`；CodeBuddy CLI / 其它客户端按各自文档写入同样的 stdio 片段即可。

写完/改完配置后：**在客户端连接器页面把 `pi-agent` 关开一次（或重启客户端）**，再点信任。

### 首次登录 Pi 的 provider

如果还没在 Pi 里配过模型：

```powershell
setx CODEBUDDY_API_KEY "ck_你的key"     # 之后重开终端
pi --list-models                       # 应看到 codebuddy/deepseek-v4.1-flash
```

`server.js` 也会自己找 key，顺序：进程环境变量 → Windows `HKCU\Environment\CODEBUDDY_API_KEY` → `~/.config/pi-mcp/key` → `~/.pi-mcp-key`。

可选：把本仓库的 `pi/AGENTS.md` 复制到 `~/.pi/agent/AGENTS.md`，作为全局的省 token / 验证纪律；并在 `~/.pi/agent/settings.json` 的 `skills` 数组里加上 caveman skill 路径（写法参考 `pi/settings.example.json`，路径换成你自己机器上的实际位置）。

## 可选：Pi Agent Desktop

> **第三方社区应用**，仓库 [`DLYZZT/pi-desktop`](https://github.com/DLYZZT/pi-desktop)，实测 v0.8.0（内置 Pi 1.10.0）。**不是** Pi 官方文档的一部分——官方只有 CLI/TUI。

图形界面跑 Pi：流式输出 + 思考过程、会话列表/切换；与 CLI、`pi_run` 共用 `~/.pi/agent`（模型/provider、skills、AGENTS.md、sessions）。

**Windows 安装**

1. 从 GitHub Releases 下载 `Pi-Agent-Desktop-Unsigned-Beta-Setup-0.8.0.exe`（直链下载可能被重置，可用镜像）。
2. 用同版本 `latest.yml` 里的 sha512 校验。
3. 静默安装 `…Setup-0.8.0.exe /S`；默认装到 `%LOCALAPPDATA%\Programs\Pi Agent Desktop\`。

**踩坑**

1. 系统/父进程带 `ELECTRON_RUN_AS_NODE=1` 时应用秒退 → 清除该环境变量再启动。
2. 启动时 shell 必须带 `CODEBUDDY_API_KEY`，否则模型请求 401；用户 env 已有则重开终端/资源管理器再启动。
3. 想让模型列表出现 `codebuddy/deepseek-v4.1-flash`，需共享同一份 `~/.pi/agent/settings.json` / 缓存。

## 验证

```powershell
# 1) CLI 直连（应输出 pi-tool-works，说明 tool loop 正常）
pi -p --no-session --provider codebuddy --model deepseek-v4.1-flash "Use your bash tool to run echo pi-tool-works and reply with only its output."

# 2) MCP 协议层（stdin 三行 JSON，看到 result.content[0].text 即通）
$in = @(
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}',
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}',
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"pi_run","arguments":{"prompt":"Reply with exactly: OK","timeoutSec":60}}}'
) -join "`n"
$in | node .\server.js
```

客户端里：发“用 pi_run 跑 git status”之类即可。

打开 trace 后的示例输出（`arguments: {"prompt":"...","trace":"summary","timeoutSec":90}`）：

```text
仓库里没有 `package.json`，所以没有 npm scripts。

[session id: 01a291b1-7f81-75a0-99bb-40ed580d1d4e]

--- 执行步骤 (2) ---
1. read: package.json (ERROR: ENOENT: no such file or directory, access 'C:\Users\wyh\tools\pi-mcp\pac…
2. bash: ls -la; find . -maxdepth 3 -name package.json -not -path "*/node_modules/*" 2>/… → total 54
```

同时 `structuredContent.trace` 为：

```json
[{"i":1,"tool":"read","arg":"package.json","result":"ERROR: ENOENT: no such file or directory, access 'C:\\Users\\wyh\\tools\\pi-mcp\\pac…","isError":true},
 {"i":2,"tool":"bash","arg":"ls -la; find . -maxdepth 3 -name package.json -not -path \"*/node_modules/*\" 2>/…","result":"total 54","isError":false}]
```

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `CODEBUDDY_API_KEY` | — | 账号 API Key（`ck_...`） |
| `PI_PROVIDER` | `codebuddy` | pi `--provider` |
| `PI_MODEL` | `deepseek-v4.1-flash` | pi `--model` 默认值 |
| `PI_CLI` | 自动探测 | Pi CLI 入口 JS 路径 |
| `PI_WATCH` | `1` | `0` 时 `pi_run` 不自动拉起看板 |
| `PI_WATCH_OPEN` | `1` | `0` 时拉起的看板带 `--no-open`，不自动开浏览器 |

## 踩坑记录（都是实测踩过的）

1. **Pi 包名换了**：旧 `@mariozechner/pi-coding-agent`，新 `@earendil-works/pi-coding-agent`（1.x）。装了旧的并配合 `pi-codebuddy-oauth`，`tools` 与 `system prompt` 全空。
2. **WorkBuddy 起 MCP 时不转发自定义 env**：只靠 `setx` 或 `mcp.json.env` 都可能拿不到 key → `server.js` 兜底读注册表/密钥文件。
3. **往 `mcp.json` 的条目里追加内容会改变信任指纹**：等于之前的“信任”失效，连接器不会加载。改完必须重新开关一次 `pi-agent`。
4. **Pi 子进程若继承一个打开着的 stdin 管道会挂死**：`spawn` 必须 `stdio: ['ignore','pipe','pipe']`（本仓库已处理）。
5. **PowerShell 执行策略**可能拦 `npm.ps1`：脚本统一用 `npm.cmd` / `pi.cmd`。
6. **网关非仓库目录**：Pi 在 `git status` 失败时会按模板硬填“已暂存：0/未知”，别当真，以“不是 git 仓库”为准。

## Token 对比测试（WorkBuddy 直接干 vs 走 Pi）

`bench/measure.ps1` 从 WorkBuddy 会话日志的 `SseMonitor` usage 行按轮次汇总，并可读取指定 Pi session 的用量：

```powershell
# 最近 10 轮 WorkBuddy 用量（input 含 cached；uncached = input - cached_read）
powershell -ExecutionPolicy Bypass -File .\bench\measure.ps1 -Last 10
# 同时打印某个 Pi 会话的内部用量（session id 取自 pi_run 返回的 [session id: ...]）
powershell -ExecutionPolicy Bypass -File .\bench\measure.ps1 -FetchSession <session-id>
```

对照实验做法：在**新对话**里分别发两条消息
- A：`直接做：<任务>`（主控自己读文件/跑命令）
- B：`让 Pi 做：<任务>`（只走一次 `pi_run`）

记录每轮：WorkBuddy `steps / input / uncached / output`，B 组再加 Pi 侧 `steps / total`。
经验法则：WorkBuddy 每个 tool step 都要重发整段上下文（缓存命中折价但量仍在），所以**多步重活交 Pi 省主控 token；一条命令能答的轻活直接做更省**。

## 查看本次 pi_run 的用量 / 积分

每次 `pi_run` 在 Pi 事件流返回了 usage 时，`structuredContent.usage` 给出本次调用的 token 汇总 `{steps, input, cacheRead, output, total}`（steps = 带 usage 的 assistant 消息条数，total 为各步 `totalTokens` 之和，cacheRead 已含在其中、按平台缓存折扣计费）；无 usage 时该字段省略。
传 `usage: true` 时文本末尾会多出两行（便于截图/日志定位，默认关闭）：

```text
--- 用量 ---
steps=2 input=355 output=70 (cacheRead=2304) total=5033
```

事后审计同会话明细：`powershell -ExecutionPolicy Bypass -File bench/measure.ps1 -FetchSession <session-id>`（session id 取自返回的 `[session id: ...]` 或 `structuredContent.sessionId`）。

**口径**：返回的是 **token 用量**（含 cacheRead 折扣），不等于官网显示的积分——积分按平台计费规则折算、以控制台账单为准；查账号积分余额/领取可用 `WYH9355/codebuddy-usage` VS Code 扩展或控制台。

## 实时查看 Pi 执行流

`node scripts/watch.mjs [--port 8899] [--session <id|latest>] [--no-open]` —— 只读 tail `~/.pi/agent/sessions/**/*.jsonl`，浏览器实时看 thinking / assistant / 工具调用与结果；详 [`docs/watch.md`](docs/watch.md)。

默认每次 `pi_run` 会自动确保看板在 `http://127.0.0.1:8899/` 跑起来（已开则不动，最多多花 300ms 探测）；不想自动拉起传 `watch: false` 或设 `PI_WATCH=0`。

## 安全提醒

- `-p` 非交互模式下 Pi 调 `bash / edit / write` **不弹审批**，会直接执行和落盘。别把 `cwd` 指向含 `.env`、凭据或未备份数据的目录；Pi 有 `--tools` 白名单，可在 `server.js` 里按需收紧。
- API Key 不要写进仓库或聊天记录；本仓库不含任何密钥。当前环境若 key 已泄露，请去 `profile/keys` 轮换。
- 本项目和腾讯官方无关，为个人集成脚本。

## License

MIT © 2026 WYH9355
