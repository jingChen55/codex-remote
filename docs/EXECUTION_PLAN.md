# Codex Remote 可执行计划文档

## 1. 团队与假设

- 团队：iOS/macOS 1–2 人、Host/后端 1 人、设计 0.5 人（可兼）
- 周期：16 周到 v1.0；8 周出 TestFlight 可用版
- 假设：Codex App Server 可本地运行且支持 MCP/Skill 相关方法；Claude Code CLI 可 headless 输出 stream-json

## 2. 里程碑总览

| 阶段 | 周期 | 交付物 | 验收标准 |
|---|---|---|---|
| M0 技术验证 | 第 1–2 周 | 验证报告 + 协议探针 | 能列出 thread、发送 turn、收到流式事件；能调通 MCP 状态与 reload；Claude stream-json 可解析出 diff |
| M1 脚手架与连接 | 第 3–5 周 | Host agentd + App 壳 + 配对 | 扫码配对成功；WSS 稳定 30 分钟；断线 3s 内重连 |
| M2 会话与审批 | 第 6–9 周 | 总览 + Codex 会话 + 审批 | 内联审批可用；批准后命令在宿主机执行；审计有记录 |
| M3 Claude 与断线续写 | 第 10–12 周 | Claude Code 会话 + diff + 草稿恢复 | 杀掉 App 重开，草稿与游标恢复，不重复消息 |
| M4 MCP 与 Skills | 第 13–14 周 | MCP/Skills 页面 + OAuth | 启停生效；OAuth 完成后状态自动刷新；同步 Skills 成功 |
| M5 打磨与发布 | 第 15–16 周 | 预览批注、推送、桌面端、TestFlight | 通过内部 10 人试用；崩溃率 < 0.5%；关键路径无 P0 bug |

## 3. 详细任务拆解

### M0 技术验证（10 人日）

| 任务 | 人日 | 产出 |
|---|---|---|
| 跑通 codex app-server，记录方法/schema | 3 | protocol-notes.md |
| MCP 状态、reload、OAuth 实测 | 2 | 调用样例与边界 |
| Claude headless stream-json 解析 | 3 | diff 提取规则 |
| Tailscale + WSS 延迟与稳定性测试 | 2 | 传输选型结论 |

### M1 脚手架与连接（15 人日）

| 任务 | 人日 |
|---|---|
| agentd 骨架（子进程管理、JSON-RPC 客户端、SQLite） | 5 |
| WSS 服务 + 配对 + 设备令牌 | 4 |
| iOS App 工程 + DesignSystem + Tab 框架 | 4 |
| 重连、心跳、seq 游标 | 2 |

### M2 会话与审批（20 人日）

| 任务 | 人日 |
|---|---|
| 会话总览列表 + 筛选 + 焦点审批卡 | 4 |
| Codex 会话页 + 流式消息 + 停止 | 5 |
| 审批状态机 + 风险分级 + 幂等 | 5 |
| 审计日志 + 设置页 | 3 |
| 联调与边界（超时、重复审批） | 3 |

### M3 Claude 与断线续写（15 人日）

| 任务 | 人日 |
|---|---|
| Claude Code 适配器 + diff 卡片 | 5 |
| 内联审批条 + 结果回写 | 3 |
| 草稿持久化 + 重连补发/快照 | 5 |
| 同名任务认领规则 | 2 |

### M4 MCP 与 Skills（12 人日）

| 任务 | 人日 |
|---|---|
| MCP 列表/启停/reload | 4 |
| OAuth 流程（loopback 回调 + ASWebAuthenticationSession） | 4 |
| Skills 列表/启停/skillstash 同步 | 4 |

### M5 打磨与发布（18 人日）

| 任务 | 人日 |
|---|---|
| 网页预览 + 批注回传 | 6 |
| APNs 推送（审批/完成/上下文低） | 4 |
| macOS 三栏端 | 4 |
| 性能、崩溃、无障碍、TestFlight 发布 | 4 |

合计约 90 人日，按 2.5 人并行约 16 周。

## 4. 依赖与关键路径

```
M0 协议验证 ──► agentd 骨架 ──► 会话/审批 ──► Claude 适配 ──► MCP/Skills ──► 发布
                    │                              │
                    └──► App 框架 ─────────────────┘
```

- 关键路径：M0 协议验证 → agentd → 审批状态机。M0 若发现 App Server 缺能力，需在第 2 周内决定降级方案（CLI 解析）。
- 并行点：App 设计系统与静态页面可在 M1 期间先行；MCP UI 可在 Host 接口就绪前用 mock。

## 5. 风险登记表

| 风险 | 概率 | 影响 | 触发信号 | 应对 | 负责人 |
|---|---|---|---|---|---|
| App Server 方法变更 | 中 | 高 | M0 实测缺方法 | 适配层 + CLI 兜底 | Host |
| Claude Desktop 无法接管 | 高 | 中 | — | 已收窄为 Claude Code | 产品 |
| OAuth 回调被系统拦截 | 中 | 中 | 回调收不到 | 改自定义 scheme + 轮询 | Host |
| 推送到达率低 | 中 | 中 | 内测反馈 | 重试 + 前台轮询兜底 | iOS |
| 审批误触 | 低 | 高 | 审计发现 | 高风险二次确认 | iOS |

## 6. 验收清单（v1.0）

- 扫码配对成功率 ≥ 80%（10 人试用）
- 审批从推送到展示 < 3s；批准后宿主机 2s 内执行
- 断线重连不重复消息、草稿 100% 恢复
- MCP 启停/reload 后状态与宿主机一致
- OAuth 完成后无需手动刷新
- Skills 同步后 Codex 可识别新 skill
- 崩溃率 < 0.5%，无 P0 缺陷
- 审计日志覆盖所有写入与命令执行

## 7. 上线节奏

1. 第 8 周：内部 dogfood（TestFlight 内测）
2. 第 12 周：10 人封闭测试，收集审批与断线数据
3. 第 14 周：50 人 TestFlight
4. 第 16 周：提交 App Store / 发布 Host 安装包
