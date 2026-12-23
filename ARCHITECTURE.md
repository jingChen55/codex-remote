# codex-remote — 架构与技术禁区（ARCHITECTURE）

## 系统数据流

```text
手机端 / 桌面端 (frontend/ — Web/PWA 或 SwiftUI 客户端)
  └─▶ WSS over Tailscale (WireGuard E2E, 无第三方中继)
        └─▶ backend/ (Host Agent: agentd)
              ├── 鉴权 / 配对 / 风险分级审批 / 审计日志
              ├── 会话状态机 / seq 增量游标 / 草稿与消息持久化 (SQLite in data/)
              └── 协议适配层 (统一输出 SessionEvent)
                    ├── stdio JSON-RPC 2.0 ──▶ Codex App Server (`codex app-server`)
                    ├── stream-json ─────────▶ Claude Code headless (`claude -p`)
                    └── PTY / tmux bridge ───▶ 本机 tmux 会话（兜底 & 原生终端接管）
```

## 核心入口说明

| 模块 | 核心路径 | 职责 |
| :--- | :--- | :--- |
| 前端入口 | `frontend/src/` | Chirin 风格 UI、WebSocket 客户端（心跳/重连/`seq` 游标）、本地草稿缓存、运行时契约校验 |
| 后端入口 | `backend/cmd/agentd/` | 服务启动、配置加载、仅绑定 Tailscale/回环地址的 WSS 服务、优雅停机 |
| 会话与审批引擎 | `backend/internal/session/` | 会话状态机、事件广播、高危命令风险分级（allowlist/denylist/路径白名单）、幂等审批 |
| 协议适配层 | `backend/internal/adapter/` | Codex App Server（JSON-RPC 2.0）、Claude Code（stream-json）与 `tmux` PTY 桥接适配器 |
| MCP 与 Skills 管理 | `backend/internal/mcp/` | MCP 状态查询、启停、配置热重载、本地 loopback OAuth 回调与 Skills 同步 |
| 持久化与审计 | `backend/internal/store/` | SQLite 连接、迁移脚本（`sessions` / `messages` / `approvals` / `mcp_servers` / `skills` / `drafts` / `audit_log`） |
| 部署配置 | `deploy/` | macOS `launchd` / Linux `systemd` 用户态常驻配置与 Tailscale Serve 配置 |

## 通信与数据契约要点

- **WebSocket 消息信封**：所有服务端推送统一携带 `{ v, type, seq, sessionId, payload, ts }`；客户端重连发送 `hello{lastSeq}`，由 `agentd` 补发缺失增量或返回快照。
- **审批幂等**：所有客户端审批/写请求必须携带唯一 `requestId`，服务端基于 `approvals.request_id UNIQUE` 做幂等去重，严禁重复执行高危命令。
- **默认直连**：默认仅监听 Tailscale 虚拟网卡地址（`100.x.y.z`）或本机 `127.0.0.1`，不向公网 `0.0.0.0` 裸露端口。

## 技术禁区（红线）

1. **禁止吞错绕过**：核心状态机、鉴权、审批幂等、路径白名单检查和 SQLite 持久化失败必须显式返回错误并阻断后续危险操作（Fail-Closed）。
2. **契约变更必须双端同步**：修改 WebSocket 信封、事件 `kind`、错误码或 REST 响应结构时，必须同步更新 `frontend/` 类型定义与运行时校验。
3. **禁止并发无保护共享状态**：`agentd` 中多客户端 WebSocket 订阅、子进程 stdio 管道读写、审批状态流转必须显式加锁或通过单写者通道串行化，并在停机时回收所有子进程。
4. **禁止单点无界膨胀**：`messages` 与 `audit_log` 必须有索引、分页与滚动清理策略（如审计日志保留 30 天），禁止把全量对话历史塞入单行 JSON 覆盖写。
5. **凭据与工作区边界红线**：令牌、私钥仅走 Keychain / `.env`，禁止写入日志或入库；所有文件写入必须校验在授权工作区白名单内，越界直接拒绝。
6. **保持单向依赖边界**：核心会话/审批领域层不反向依赖 WebSocket 传输层或特定 CLI 的内部输出格式，统一通过 `adapter` 接口隔离。
