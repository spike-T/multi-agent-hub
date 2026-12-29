# 派单契约（通用模板）

> 用法：派单 prompt 或任务卡里按此模板填写，填完再发给 worker。
> 本文件只是模板示例，可自由改写。

## 任务头

- 任务编号：<TASK-001>
- 任务标题：<一句话说明要做什么>
- 派单方：Antigravity / Gemini / Codex（或人工）
- 承接方：<workerId 或角色名>
- 关联分支 / worktree：<branch 或路径，没有可留空>
- 关联看板卡片：<cardId，没有可留空>

## 一、目标

用 1–3 句话说明要达成的最终结果。

## 二、范围与约束

- 允许改动的目录 / 文件白名单：
- 禁止触碰：
- 技术约束（依赖、版本、风格）：

## 三、验收标准

1. 可执行的验收命令：
2. 预期结果：
3. 需要附带的证据（命令输出 / 报告路径 / commit）：

## 四、完工回传

完工后调用 `POST http://localhost:18900/api/webhook/done`，至少带：

```json
{
  "taskId": "<TASK-001>",
  "status": "done",
  "summary": "<一段话结论>",
  "reportPath": "<本地报告文件路径，可留空>",
  "verifyCmd": "<验收命令，可留空>"
}
```

失败时 `status` 填 `"failed"`，并在 `summary` 里写清失败原因。
