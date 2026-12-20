# watch.mjs — 实时查看 Pi 会话执行流

零依赖、只读的小窗口：直接 tail Pi 的会话 JSONL（`~/.pi/agent/sessions/**/*.jsonl`），在浏览器里按时间线实时展示 user / thinking / assistant / 工具调用 / 工具结果。**不修改 server.js，不干预 Pi 进程**。

## 用法

```bash
node scripts/watch.mjs                          # 监听 127.0.0.1:8899，跟踪最新会话，自动开浏览器
node scripts/watch.mjs --port 8899 --no-open    # 不开浏览器（curl / 远程看）
node scripts/watch.mjs --session latest         # 默认：按 mtime 跟踪最新 jsonl，出现更新的会话自动切换
node scripts/watch.mjs --session 01a291ba       # 按 id 指定（文件名包含即可，可只给前 8 位）
```

| 参数 | 默认 | 说明 |
|---|---|---|
| `--port <n>` | `8899` | 监听端口，**只能绑 127.0.0.1** |
| `--session <id\|latest>` | `latest` | `latest` 自动按 mtime 跟踪并切换；`<id>` 取文件名包含该串的最新一个 |
| `--no-open` | 关 | 加此参数不启动系统浏览器 |

页面 `http://127.0.0.1:8899/`：暗色、自包含（无外网资源）；顶部显示会话文件名 / cwd / live 状态 / event 计数 / 偏移；时间线每 ~650ms 轮询增量并自动滚到底，顶部「暂停滚动」按钮可冻结滚动（仍会继续收数据）。

## 接口

`GET /api/events?sid=<id|latest>&off=<字节偏移>[&file=<上次的 file>]`

```json
{ "sid": "...", "file": "...jsonl", "size": 12345, "off": 12345,
  "cwd": "C:\\...", "switched": false,
  "events": [ { "kind": "...", "role": "...", "tool": "...", "text": "...", "ts": "..." } ] }
```

- `off` 是本次已消费到的字节位置；把它原样带进下一次请求即可只拿增量（`off >= size` 时 `events: []`）。
- 若传了上次的 `file` 但 latest 已切换到更新的会话文件，返回 `switched: true`，`off` 从 0 重新开始。
- 按行解析：只有遇到 `\n` 才消费整行，避免截断 JSON / UTF-8 跨块。
- 找不到指定会话返回 `404 {"error":"..."}`。

`GET /` 返回内嵌的 HTML 页面（200，`text/html; charset=utf-8`）。

## 解析的事件结构（Pi 1.x 会话 JSONL 实测）

顶层记录 `type`：`session` / `model_change` / `thinking_level_change` / `message` / `session_info` / `compaction` / `context_edit`。

- `session`：`{id, timestamp, cwd, version}`
- `message` 的 `message.role`：
  - `user`：`content: [{type:"text", text}]`
  - `assistant`：`content: [{type:"thinking", thinking, thinkingSignature} | {type:"text", text} | {type:"toolCall", id, name, arguments}]`
  - `toolResult`：`{toolCallId, toolName, content:[{type:"text", text}], isError, durationMs}`

输出事件 `kind`：`session` / `meta`（model_change）/ `user` / `thinking` / `assistant` / `tool_call` / `tool_result`。assistant 的文本超长截 8000 字符，工具参数摘要截 500 字符，工具结果取前 30 行（约 3000 字符）。`tool_result.isError=true` 时页面红色标出 `ERROR`。

## 局限

- **只读**：仅 `stat` + 读文件，不写会话、不发消息、不控制 Pi，不能暂停/重试工具。
- 只渲染已知消息块（thinking / text / toolCall / toolResult）；`compaction`、`context_edit` 等记录忽略。
- 长文本有截断（见上），要完整内容看原始 `.jsonl`。
- `latest` 模式在同一时间只能看一个会话；切换后旧会话的滚动历史不保留。
- 单次增量上限 2MB；浏览器关闭即停（服务需手动 Ctrl+C 或结束进程）。
