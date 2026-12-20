# 直连推送 (github.com:443 不通时的回退)

当 `github.com:443` 超时/重置而 `api.github.com` 可直连时，可用 GitHub REST Git Data API 推送，无需代理。

- 脚本：`scripts/push-api.mjs`（仅用 Node 内置模块 + 本地 `git`）
- 用法：`GITHUB_TOKEN=<token> node scripts/push-api.mjs [owner/repo] [branch]`（默认 `WYH9355/workbuddy-pi-mcp main`）
- 原理：读取本地 HEAD 相对远端 ref 的提交，逐个上传 blob → 建 tree → 建 commit（保留 author/committer/message），最后 `PATCH /git/refs/heads/main` fast-forward；token 只从环境变量 `GITHUB_TOKEN` 读取，不落盘
- 前提：token 需 `contents:write` 权限；远端分支必须是本地 HEAD 的祖先（不 force-push）；远端 sha 需存在于本地仓库（先 `git fetch`）
