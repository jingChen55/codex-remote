# Codex Remote 技术方案文档

## 1. 总体架构

```
iOS / macOS App (SwiftUI)
        │ WSS
        ▼
Host Agent (agentd)
  · 鉴权/授权/审计
  · 会话状态机 + 持久化
  · 协议适配层
        │
        ├── stdio JSON-RPC 2.0 ──► Codex App Server
        └── stream-json ─────────► Claude Code headless
```

关键决策：

1. Host Agent 是唯一执行面：App 不直接连 Codex/Claude，所有能力经 agentd 暴露。
2. Codex 走官方 App Server（双向 JSON-RPC 2.0，stdio）。方法以实测为准，预期包括：thread/list、thread/start、turn/start、skills/list、mcpServerStatus/list、config/mcpServer/reload、mcpServer/oauth/login。
3. Claude 走 Claude Code headless（claude -p --output-format stream-json 或 Agent SDK）。Claude Desktop 的 Chat 没有公开会话 API，因此 v1 收窄为 Claude Code 会话；桌面 Chat 镜像列为实验性，不进 MVP。
4. 传输：Tailscale（WireGuard）+ WSS；无 Tailscale 时降级局域网 + 配对令牌；可选自建中继（只转发密文）。

## 2. 组件职责

| 组件 | 职责 |
|---|---|
| agentd | 子进程管理、JSON-RPC 客户端、会话状态机、事件分发、审批策略、审计日志、OAuth 回调监听 |
| 协议适配层 | 统一 Codex / Claude 差异，输出内部 SessionEvent 模型 |
| 存储 | SQLite：sessions、messages、approvals、mcp_servers、skills、audit_log、drafts |
| iOS App | SwiftUI + Swift Concurrency；WebSocket 客户端；本地 SwiftData/GRDB 缓存；Keychain |
| 推送 | APNs，Host 通过本地推送服务或自建 Push Relay 触发 |

## 3. 协议设计

### 3.1 Host ↔ Codex App Server（JSON-RPC 2.0 over stdio）

启动会话：

```
{"jsonrpc":"2.0","id":1,"method":"thread/start","params":{"cwd":"/Users/me/Projects/chirin","model":"gpt-5.4"}}
```

发送消息：

```
{"jsonrpc":"2.0","id":2,"method":"turn/start","params":{"threadId":"th_123","input":[{"type":"text","text":"修复草稿丢失"}]}}
```

流式通知：

```
{"jsonrpc":"2.0","method":"turn/delta","params":{"threadId":"th_123","turnId":"tu_1","delta":"找到了原因…"}}
```

MCP 相关：

```
{"jsonrpc":"2.0","id":3,"method":"mcpServerStatus/list","params":{}}
{"jsonrpc":"2.0","id":4,"method":"config/mcpServer/reload","params":{}}
{"jsonrpc":"2.0","id":5,"method":"mcpServer/oauth/login","params":{"server":"playwright"}}
```

Skills：

```
{"jsonrpc":"2.0","id":6,"method":"skills/list","params":{}}
```

注：方法名与参数 schema 需在 P0 阶段用目标 Codex 版本 codex app-server 实测确认，适配层做版本探测与能力降级。

### 3.2 Host ↔ Claude Code（stream-json）

```
claude -p "修复草稿丢失" --output-format stream-json --resume <session_id>
```

适配层把 assistant / tool_use / result 事件映射为统一的 SessionEvent；文件修改从 Edit/Write 工具调用提取为 diff 卡片。

### 3.3 App ↔ Host（WebSocket 消息信封）

```
{
  "v": 1,
  "type": "event",
  "seq": 1042,
  "sessionId": "th_123",
  "payload": { "kind": "message.delta", "data": { "text": "…" } },
  "ts": 1766400000000
}
```

- 连接建立后发送 hello，携带 lastSeq；Host 补发增量或返回 snapshot。
- 所有客户端请求带 requestId，Host 幂等处理（审批类请求以 requestId 去重）。
- 心跳：30s ping/pong；超时 60s 判定断线。

## 4. 关键流程

### 4.1 配对

1. Host 启动生成 QR（含 hostId、公钥指纹、一次性配对码、过期 5 分钟）。
2. App 扫码 → 建立 WSS → 双向挑战签名 → 颁发长期设备令牌（Keychain）。
3. 后续重连仅校验设备令牌 + 证书指纹。

### 4.2 审批

```
Codex/Claude 触发需确认操作
  → agentd 风险分级（allowlist / denylist / 正则 / 路径白名单）
  → 命中高风险：生成 approval 记录 + APNs 推送
  → App 展示内联审批条 / 审批中心
  → 用户点「允许一次」→ requestId 幂等回传
  → agentd 校验未过期未处理 → 回写 app-server → 审计日志
```

风险分级示例：rm -rf、git push --force、写入工作区外路径、安装依赖 → 高风险；读文件、跑测试 → 自动允许（可配置）。

### 4.3 断线续写

- App 本地按 sessionId 保存：草稿文本、分支号、最后 seq、未发送附件。
- 重连：发 hello{lastSeq}；Host 比较事件日志，补发缺失事件或返回快照。
- 同名任务认领：以 deviceId + projectId + branch + 序号 生成稳定 session key，避免重连后新建重复会话。

### 4.4 MCP OAuth

1. App 点 OAuth 登录 → Host 调 mcpServer/oauth/login 获取授权 URL。
2. Host 在本地起临时 loopback 回调（127.0.0.1:<port>/callback），把 URL 经 WS 返回 App。
3. App 用 ASWebAuthenticationSession 打开；完成后 Host 收到回调并刷新 MCP 状态。
4. Host 推送 mcp.status.changed，App 更新开关与状态标签。

## 5. 数据模型（SQLite）

```
sessions(id TEXT PK, host_id TEXT, agent TEXT, project TEXT, title TEXT,
         branch TEXT, state TEXT, model TEXT, context_remaining REAL,
         last_seq INTEGER, updated_at INTEGER)
messages(id TEXT PK, session_id TEXT, seq INTEGER, role TEXT, kind TEXT,
         content TEXT, diff_json TEXT, created_at INTEGER)
approvals(id TEXT PK, session_id TEXT, kind TEXT, payload_json TEXT,
          risk TEXT, state TEXT, request_id TEXT UNIQUE, created_at INTEGER)
mcp_servers(name TEXT PK, transport TEXT, state TEXT, oauth_state TEXT, updated_at INTEGER)
skills(name TEXT PK, enabled INTEGER, source TEXT, synced_at INTEGER)
drafts(session_key TEXT PK, text TEXT, attachments_json TEXT, updated_at INTEGER)
audit_log(id INTEGER PK AUTOINCREMENT, actor TEXT, action TEXT, target TEXT,
          result TEXT, ts INTEGER)
```

## 6. 安全设计

| 面 | 措施 |
|---|---|
| 传输 | Tailscale/WireGuard + TLS；证书固定（可选） |
| 鉴权 | 设备令牌 + 每次连接挑战签名；令牌可吊销 |
| 授权 | 工作区白名单；越界路径写入直接拒绝并提示 |
| 审批 | 高风险必须人工确认；审批记录不可篡改（append-only） |
| 密钥 | Keychain / Host 系统钥匙串；不写日志 |
| 审计 | 所有命令、文件修改、MCP 变更写 audit_log，保留 30 天 |
| 最小权限 | agentd 以用户态运行，不请求 root；Claude/Codex 子进程继承受限环境变量 |

## 7. 客户端架构（SwiftUI）

```
App
├── Core
│   ├── Transport (WebSocketClient, 重连, 心跳, seq 游标)
│   ├── Store (SessionStore, ApprovalStore, MCPStore, SkillStore, DraftStore)
│   └── Models (SessionEvent, Approval, MCPServer, Skill)
├── Features
│   ├── Overview / SessionList
│   ├── Chat (CodexChatView, ClaudeChatView, DiffCard, InlineApprovalBar)
│   ├── MCP (MCPSkillsView)
│   ├── Preview (WebPreviewView, AnnotationOverlay)
│   ├── Projects
│   └── Settings
└── DesignSystem (颜色、间距、胶囊按钮、状态标签、卡片)
```

- 状态：@Observable Store + actor 隔离的 Transport；UI 只订阅 Store。
- 流式消息：message.delta 累积到内存缓冲，节流 50ms 刷新，落盘按 turn 结束批量写。
- 多平台：iOS 与 macOS 共享 90% 代码，macOS 用三栏 NavigationSplitView。

## 8. 部署与运行

- Host 以 launchd 用户服务常驻，brew install codex-remote 或 DMG 安装。
- 首次启动向导：检测 codex / claude CLI → 生成配对 QR → 引导开启 Tailscale（可选）。
- 日志：~/Library/Logs/CodexRemote/，自动轮转。
- 升级：Host 与 App 协议带 v 字段，向前兼容至少 1 个大版本。

## 9. 风险与备选

| 风险 | 影响 | 应对 |
|---|---|---|
| Codex App Server 方法名/字段变动 | 适配层失效 | 版本探测 + 能力表 + 降级为 CLI 解析 |
| Claude Desktop 无法程序化接管 | 原型场景不成立 | v1 只支持 Claude Code；桌面 Chat 镜像延后 |
| Tailscale 不可用 | 无法远程连接 | 局域网直连 + 自建中继备选 |
| 审批丢失导致任务卡死 | 体验断裂 | 幂等 requestId + 重试 + 超时提醒 |
| 手机误触批准高危命令 | 安全事故 | 高风险需二次确认（长按/滑确认） |
