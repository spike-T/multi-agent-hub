# Multi-Agent Hub

[![License: CC BY-NC-SA 4.0](https://img.shields.io/badge/License-CC%20BY--NC--SA%204.0-orange.svg)](LICENSE)
[![Commercial Use: Prohibited](https://img.shields.io/badge/Commercial%20Use-Prohibited-red.svg)](LICENSE)

> **🚫 不可商用**：本项目采用 [CC BY-NC-SA 4.0（知识共享 署名-非商业性使用-相同方式共享 4.0 国际）](LICENSE)。允许个人及非商业用途的复制、修改、分发，须**署名**、**不得用于商业目的**、衍生作品须以**相同许可证**共享；任何商业用途（公司内部生产使用、SaaS、转售、付费服务、集成进商业产品）需另行取得版权方书面授权。

把本机已登录的几个 AI 客户端（桌面端 App + 无头 CLI）当成可调度的执行器，用一个本地看板统一派单、串行跑流水线、失败自动换人、跑完自验收。

- 零 npm 依赖，纯 Node ESM（需要 **Node.js ≥ 22**，Windows）
- 仅监听回环 `127.0.0.1` / `::1`，默认端口 `18900`
- 不碰任何 API Key，不做反代，不伪造请求——它只是**驱动你本机登录好的官方客户端**

## 它是怎么工作的

```
Role（角色：architect / coder / reviewer ...）
  └─ roleBindings → Worker（一个具体客户端 + 模型/项目/选择器配置）
        └─ driver：
             cdp_desktop  → 带 --remote-debugging-port 拉起客户端，用 Chrome DevTools Protocol 连进页面
                            填输入框、点发送、切模型、等回复稳定、读回复文本
             cli          → spawn 无头 CLI（codex exec / claude -p），读 stdout
             orchestrator → 仅记录调度发言，不实际执行（占位）
```

额度逻辑：它自己没有额度，用的是你各家账号的额度；`fallbackChains` 让某一家的额度/报错时自动顺延到下一家。

## 快速开始

1. 解压到任意目录（不要放 C 盘根目录就行），确认 `node -v` ≥ 22。
2. 首次使用，在 PowerShell 中进入项目目录，运行 `if (!(Test-Path -LiteralPath 'hub.config.json')) { Copy-Item -LiteralPath 'hub.config.example.json' -Destination 'hub.config.json' }`；也可以直接启动，程序在配置不存在时自动复制示例。仅编辑本地 `hub.config.json`，把每个 worker 的 `exePath` / `command` 改成真实路径。已有配置不会被示例覆盖。
3. 启动：
   - 双击 `launch-panel.vbs`（后台起服务 + 打开浏览器），或
   - 命令行 `npm start` / 双击 `start-hub.cmd`
4. 打开 `http://localhost:18900`。面板顶部能看到各 worker 状态：
   - `ready` = CLI 存在 / 客户端已带 CDP 端口运行
   - `stopped` / `running_no_cdp` = 点该卡片的「启动并连接」（会对该 App 带专用 CDP 端口重启一次，不影响其它 App）
5. 在面板里填 prompt → 选 worker → 派单；或直接用 API 派单。

> 第一次用建议先只配 1 个 worker（`claude_cli` 或 `codex_cli` 最容易通），跑通后再加桌面端。

## 旧版工作区升级（保留已有配置）

旧版 `hub.config.json` 曾被 Git 跟踪。**拉取新版前，请先把它复制到仓库之外**，确认备份能读且包含你原有的 worker、角色与绑定；否则 Git 可能拒绝拉取，或者移除旧的未修改配置。若有本地修改导致 Git 拒绝拉取，在确认备份无误后仅恢复旧版被跟踪的配置文件，再拉取新版。升级完毕后，将备份复制回项目目录的 `hub.config.json`，重启 Hub。不要强制添加本地配置到 Git。

## 配置说明（`hub.config.json`）

| 字段 | 说明 |
|---|---|
| `panelPort` | 面板端口，默认 18900 |
| `roleBindings` | 角色 → worker id。面板/API 派单时传 `role` 即可 |
| `workers.<id>` | 一个 worker 的定义，见下表 |
| `fallbackChains` | `<workerId>: [备选1, 备选2]`，主 worker 报错/超时会按顺序自动降级 |

worker 公共字段：`label`、`driver`(`cdp_desktop` / `cli` / `orchestrator`)、`availableModels`、`defaultModel`、`defaultEffort`。

- `driver: "cli"`：`cliKind`(`codex` / `claude`)、`command`、`argsTemplate`（`{{prompt}}` 占位）；codex 会自动追加 `--model` / `--effort`。
- `driver: "cdp_desktop"`：`processName`、`exePath`、`cdpPort`、`pageUrlIncludes` / `pageTitleIncludes`、`targetModelKeyword`、`supportsProjects` + `defaultProject`（豆包项目组）、`selectors`（`input` / `newChat` / `modelTrigger` / `sendButton` / `stopButton` / `messageItems`）。
  - 每个桌面 App 用**独立** `cdpPort`（示例 9231/9232/9233/9234）。
  - 选择器是各客户端 UI 的 DOM 选择器，**客户端一升级可能失效**——失效时改 `selectors`，或参考 `src/probe.mjs` 重新探测。

## 面板 / HTTP API

服务入口 `src/server.mjs`，面板是 `public/index.html`（单文件）。

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/status` | 所有 worker 状态、角色绑定、最近任务、SSE 实时快照 |
| GET | `/api/events` | SSE 实时事件流 |
| POST | `/api/dispatch` | 派单：`{ workerId | role, prompt, sessionMode, model, effort, projectName, cwd, verifyCmd, dispatchedBy, noFallback }` |
| POST | `/api/queue` / `/api/queue/start` | 同步 / 异步跑串行流水线 `{ items: [...] }` |
| POST | `/api/queue/:id/(pause|resume|approve|reject)` | 队列暂停 / 恢复 / 人工审批 / 驳回 |
| GET | `/api/tasks/:id` | 任务详情（brief / meta / receipt） |
| POST | `/api/workers/:id/launch` | 启动并连接该客户端（CDP） |
| POST | `/api/roles` | 热切换角色绑定 `{ role, workerId }` |
| POST | `/api/roles/upsert` | 新增/编辑自定义角色 `{ name, label, workerId? }`（写入 `roles` 与 `roleBindings`） |
| DELETE | `/api/roles/:name` | 删除自定义角色（同时移除绑定） |
| GET/POST | `/api/templates`、`/api/schedules` | 流水线模板、定时任务 |
| GET/POST/PATCH/DELETE | `/api/kanban`、`/api/kanban/:id/git`、`/api/kanban/:id/dispatch` | Worktree 看板与 git 状态检查 |
| GET/POST | `/api/webhook/done`、`/api/webhooks/recent` | 完工回调与最近记录 |

### 流水线（serial queue）要点

- 步骤字段：`workerId` / `role`、`prompt`、`sessionMode`(`new`/`continue`)、`model`、`effort`、`cwd`、`requireApproval`、`gate`
- 变量：`{{prev.reply}}`、`{{step1.reply}}`、`{{stepN.reply}}`
- 验收闸门：`gate: { expectContains, verifyCmd, maxRetries }`
- `requireApproval: true` 的步骤会暂停，等 `/api/queue/:id/approve`

### 完工回调 `/api/webhook/done`

POST JSON：`{ taskId, status: "done"|"failed", summary, reportPath, verifyCmd, cardId, branch, commitId, worktreePath, nextQueueId, dispatchedBy }`

- `reportPath` 只读取前 8KB 存进回执（`.hub/webhooks/`）
- `verifyCmd` 异步执行，结果写回回执
- 带 `cardId` 时同步更新看板卡片（done → review，failed → todo）
- 状态变化弹 Windows 桌面通知（`HUB_WEBHOOK_NO_TOAST=1` 可关闭）

## MCP 接入（让 Antigravity / Claude Code / Codex 反过来调 Hub）

`src/hub-mcp.mjs` 是零依赖 stdio MCP Server，暴露 5 个工具：`hub_status`、`hub_dispatch`、`hub_start_queue`、`hub_queue_control`、`hub_worktree_board`。

在你的 MCP 客户端配置里加一段（路径改成你的解压目录）：

```json
{
  "mcpServers": {
    "multi-agent-hub": {
      "command": "node",
      "args": ["D:\\your\\path\\multi-agent-hub-v1.0.0\\src\\hub-mcp.mjs"],
      "env": { "MULTI_AGENT_HUB_URL": "http://localhost:18900" }
    }
  }
}
```

## 可选：Codex 配额看门狗

`node scripts/codex-quota-watchdog.mjs`：每 3 分钟读一次 Codex 账号额度，状态变化弹桌面通知，状态写到 `data/codex-quota-state.json`。`codex` 不在 PATH 里时用 `set CODEX_BIN=...` 指定。

## 目录结构

```
src/server.mjs          HTTP 服务 + 面板 API
src/queue-runner.mjs    派单、串行队列、降级链、验收闸门、任务落盘
src/cdp-driver.mjs      CDP 驱动桌面客户端（填字/点击/等回复/读回复）
src/cdp-client.mjs      极简 CDP 客户端
src/cli-driver.mjs      无头 CLI 驱动（继承系统代理）
src/launcher.mjs        按需启动/连接客户端
src/webhook-handler.mjs 完工回调、回执、verifyCmd、桌面通知
src/event-bus.mjs       SSE 事件总线 + 实时快照
src/scheduler.mjs       模板 & 定时任务
src/worktree-board.mjs  Worktree 看板 + git 检查
src/hub-mcp.mjs         stdio MCP Server
src/probe.mjs           DOM 选择器探针
src/test-*.mjs          纯本地单测（不连真实客户端、不占 18900）
public/index.html       单文件面板
scripts/                Codex 额度看门狗
.hub/                   运行期数据（任务/队列/回执/看板），已 .gitignore
```

## 排错

| 现象 | 处理 |
|---|---|
| 面板某个桌面端一直 `running_no_cdp` | 点「启动并连接」，它会只重启该 App 并带 `--remote-debugging-port=<cdpPort>` |
| `CDP port :xxxx is not reachable or has no open page` | 确认该 App 没有单实例复用旧进程；确认 `pageUrlIncludes` 能匹配到开着的页面 |
| 派单注入失败 / 找不到输入框 | 客户端 UI 改版，改 `selectors.input` 等；可用 `probe.mjs` 重新探测 |
| 回复被判"没完成"或错抓上一单 | 调 `selectors.messageItems` / `stopButton`，或看 `cdp-driver.mjs` 里的稳定性判定 |
| MCP 客户端连不上 18900 | 先确认 `http://localhost:18900/api/status` 正常；`MULTI_AGENT_HUB_URL` 用 `http://127.0.0.1:18900` 也试一下 |
| 端口 18900 被占 | 改 `hub.config.json` 的 `panelPort`，`launch-panel.ps1` 会自动读取 |
| Node 报 `WebSocket is not defined` | Node 版本 < 22，升级 Node |

## 边界与提醒

- 各客户端登录态、会员/套餐额度由客户端自身管理，本工具不改、不绕；额度上限仍然是各家账号的上限。
- 桌面端驱动靠 UI 自动化 + DOM 选择器，客户端升级可能失效；请只在你自己有权限的账号/机器上使用，并自行确认不违反对应产品的使用条款。
- 不要把 `hub.config.json` 里的本机路径、账号信息直接公开；仓库只跟踪脱敏的 `hub.config.example.json`；本地 `hub.config.json` 已在 `.gitignore` 中排除。
- 许可证：**CC BY-NC-SA 4.0（不可商用）**，全文见 [`LICENSE`](LICENSE)，版权与禁止商用声明见 [`NOTICE.md`](NOTICE.md)；二次分发/修改须保留署名、LICENSE 与非商业声明。
