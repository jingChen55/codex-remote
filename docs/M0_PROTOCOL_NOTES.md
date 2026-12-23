# M0 技术验证记录（Protocol & Toolchain Notes）

验证日期：2026-12-23（macOS arm64, Go 1.27.4, Node v26.13.0）

## 1. 宿主机工具链实测

| 工具 | 状态 | 实测路径 / 版本 | 备注 |
| :--- | :--- | :--- | :--- |
| `codex` | 已安装 | `/Users/k7/.npm-global/bin/codex` (`codex-cli 0.179.0`) | 支持 `app-server`、`daemon`、`proxy`、`generate-json-schema` |
| `claude` | 已安装 | `/Users/k7/.npm-global/bin/claude` | 后续 M3 接入 `stream-json` |
| `tmux` | 未安装 | — | 如启用原生终端兜底模式，需 `brew install tmux` |
| `tailscale` | 未安装 | — | 如启用跨网 WireGuard P2P 直连，需安装 Tailscale 客户端 |

## 2. `codex app-server` JSON-RPC 实测结论

- 启动方式：`codex app-server`（newline-delimited JSON over stdio）。
- 握手顺序：
  1. 发送 `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"codex-remote","version":"0.1.0"}}}`
  2. 收到响应：`{"id":1,"result":{"userAgent":"...","codexHome":"...","platformFamily":"unix","platformOs":"macos"}}`
  3. 发送通知：`{"jsonrpc":"2.0","method":"initialized","params":{}}`
- **关键兼容发现**：`codex app-server` 的响应对象**省略了 `"jsonrpc":"2.0"` 字段**，Go 客户端解析响应时不得强校验该字段。
- 已实测通过的方法：
  - `initialize` → 返回 `userAgent`, `codexHome`, `platformFamily`, `platformOs`
  - `thread/list`（`{"limit": 3}`）→ 返回 `data`, `readStates`, `nextCursor`, `backwardsCursor`
  - `skills/list` → 返回 `data`
  - `mcpServerStatus/list` → 已接受调用（探测外部 MCP 服务器耗时较长，调用端需配置较长超时或异步拉取）
