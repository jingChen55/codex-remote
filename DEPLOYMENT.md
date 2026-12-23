# codex-remote — 环境与运维（DEPLOYMENT）

## 运行依赖

- **前端**：Node.js `22+`（本机已验证 `v26.13.0`）
- **后端（`agentd`）**：Go `1.24+`（本机已验证 `go1.27.4 darwin/arm64`）
- **本地存储**：SQLite（运行时数据位于 `data/`，严禁入库）
- **宿主机工具**：
  - `tailscale`（推荐：用于 WireGuard 点对点加密直连）
  - `codex` CLI（用于 `codex app-server` JSON-RPC 适配）
  - `tmux`（用于原生终端会话接管与协议降级兜底）
  - `claude` CLI（可选：用于 Claude Code `stream-json` 会话接入）

## 首次拉取与门禁启用

```bash
git config core.hooksPath .githooks
cp backend/.env.example backend/.env
```

> 启用后，每次 `git commit` 会自动运行 `.githooks/pre-commit`，拦截敏感文件/私钥并按改动范围自动跑 `gofmt` / `go vet` 与前端 lint/test。

## 本地启动（骨架就绪后）

```bash
# 1. 启动宿主机 agentd（默认仅绑定回环或 Tailscale IP）
cd backend && go run ./cmd/agentd

# 2. 启动前端（手机与电脑均可通过 Tailscale 地址访问）
cd frontend && npm run dev
```

### 环境变量清单

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `APP_ENV` | `development` | 运行环境：`development` / `staging` / `production` |
| `AGENTD_BIND_ADDR` | `127.0.0.1:7681` | `agentd` 监听地址；启用 Tailscale 时改为本机 `100.x.y.z:7681` |
| `AGENTD_DATA_DIR` | `../data` | SQLite 数据库与审计日志目录（不入库） |
| `AGENTD_ALLOWED_WORKSPACES` | `~/code` | 允许 Agent 写入的工作区路径白名单（逗号分隔） |
| `CODEX_BIN` | `codex` | Codex CLI 可执行文件路径 |
| `CLAUDE_BIN` | `claude` | Claude Code CLI 可执行文件路径（可选） |
| `TMUX_BIN` | `tmux` | `tmux` 可执行文件路径 |
| `APPROVAL_STRICT_MODE` | `true` | 高危操作默认强制审批（Fail-Closed） |

## 分环境验收

### 1. 本地离线快速验收（每次提交前必跑）

```bash
# 前端检查（初始化 frontend 工程后生效）
cd frontend && npm run lint && npm run test && npm run build

# 后端检查（初始化 backend Go 工程后生效）
cd backend && gofmt -l . && go vet ./... && go test -race ./...
```

### 2. 联调与集成验收（按需）

- 启动本地 `agentd` 与 `frontend`，逐项核对 [DESIGN.md](DESIGN.md#核心验收场景) 中的 3 个核心场景。
- 验证 **Tailscale 直连**：使用手机浏览器/App 通过 `100.x.y.z` 连接，确认延迟 < 500ms 且未经过公网中继。
- 验证 **断线续写**：断开网络 10 秒后恢复，确认草稿保留、事件按 `seq` 补齐且无重复渲染。

## 常见排障

- **提交被 `pre-commit` 拦截**：查看输出的具体提示（敏感文件、格式问题或单测失败），修复后再提交，禁止 `--no-verify` 绕过。
- **手机连不上宿主机**：检查宿主机 `tailscale status` 是否在线，以及 `AGENTD_BIND_ADDR` 是否绑定了 Tailscale IP 而非 `127.0.0.1`。
- **找不到 `codex` / `tmux`**：在 `backend/.env` 中显式填写 `which codex` / `which tmux` 的绝对路径（如 `/opt/homebrew/bin/tmux`）。
