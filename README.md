# Baton

> 私有、零中继的双端多 Agent 控制面（前身为 `codex-remote`）：让 Codex、Claude Code 与自定义 CLI Agent 在你的电脑上干活，你在手机与桌面端通过家庭局域网直连或内嵌 Tailscale 安全隧道随时查看进度、对话内无损切换 Agent 与模型、通知栏直接审批高危操作并管理 MCP 与 Skills。

官网：https://jingchen55.github.io/baton/

## 核心文档索引

- **[AI 协作总纲](AGENTS.md)**：Claude / Codex / Agy 分工、需求澄清、改动边界、任务派发模板与安全边界
- **[产品与验收](DESIGN.md)**：功能范围、Chirin 风格交互与视觉规范、核心验收场景
- **[架构与技术禁区](ARCHITECTURE.md)**：Tailscale + WSS + `agentd` 数据流、协议适配（Codex App Server / Claude Code / `tmux` 兜底）与技术红线
- **[环境与运维](DEPLOYMENT.md)**：本地启动、环境变量、分环境验收与排障
- **[活跃教训账本](docs/LESSONS.md)**：项目专属高频踩坑记录（上限 25 条，固化进测试/Linter 后淘汰）

## 目录结构

```text
codex-remote/
├── AGENTS.md                   # [AI 协作总纲] 分工、改动边界与安全红线
├── DESIGN.md                   # [产品与验收] PRD 精要、交互规范与验收场景
├── ARCHITECTURE.md             # [架构与禁区] 系统数据流、协议契约与技术红线
├── DEPLOYMENT.md               # [环境与运维] 本地启动、Tailscale 直连与分环境验收
├── README.md                   # [项目入口] 项目简介与核心文档索引
├── .gitignore                  # [安全隔离] 拦截凭据(.env/.pem)、数据库、依赖与运行时产物
├── .githooks/pre-commit        # [物理门禁] 提交前自动拦截敏感文件并按变更跑检查
├── scripts/                    # 初始化与运维辅助脚本
├── frontend/                   # [前端工程] 响应式 Web/PWA 与桌面/移动端 UI（Chirin 风格）
├── backend/                    # [后端工程] 宿主机守护进程 agentd（WSS / 审批 / SQLite / 协议适配）
│   └── .env.example            # 环境变量模板（真实 .env 严禁入库）
├── deploy/                     # [部署配置] launchd / systemd / Tailscale 服务配置
├── data/                       # [运行时数据] SQLite 数据库、日志与本地缓存（不入库）
└── docs/
    ├── LESSONS.md              # [活跃教训] ≤ 25 条，每条 3 行
    └── archive/                # [历史归档] 早期阶段记录
```

## 快速开始

1. 确认已启用本地 Git 门禁并准备环境变量：
   ```bash
   git config core.hooksPath .githooks
   cp backend/.env.example backend/.env
   ```
2. 按 [产品与验收](DESIGN.md) 与 [架构与技术禁区](ARCHITECTURE.md) 推进 M0 技术验证（`codex app-server` / `tmux` / Tailscale WSS）及 `backend/`、`frontend/` 开发。
