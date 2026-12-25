---
title: 驱动与协议 - 开发方案（A2A 回调持久队列与任务级 ACL）
version: v2.7.0
summary: v2.7.0 A2A 完成回调持久 outbox（at-least-once）+ job 级任务访问控制
last_updated: 2026-12-25
status: 活跃
subsystem: 发布级（V2）
base_arch_version: v3.1 总纲
---

# 驱动与协议 - 开发方案（A2A 回调持久队列与任务级 ACL）

> 评审修订：初版 FAIL（3 项 BLOCKER），本版按评审意见重写 S2/S3/S4/S5/S6 与验收表。

## 一、目标（minor）

1. A2A 完成回调改为**持久 outbox**：终态落库与入队同事务；崩溃后重启可补投，保证 at-least-once。
2. `tasks/get` / `tasks/cancel` 增加**job 级调用方校验**，与 `message/send` 的 `a2aCallers` 语义一致。

## 二、范围

| 切片 | 内容 | 验证 |
| :-: | --- | --- |
| S1 迁移 v10 | `a2a_callbacks(task_id PK, state, attempts, next_attempt_at, last_error, created_at, updated_at)`；**不存 url**，投递地址唯一来源 `a2a_tasks.callback_url`；`state ∈ pending|delivered|failed` | 迁移断言 `[1..10]` + 新表列集 |
| S2 原子入队 | Store 新增 `finalizeA2aTaskAndEnqueue(id, patch, now)`：`db.transaction` 内完成「`working → terminal` 置态 + 若 `callback_url` 非空且未 delivered 则 upsert outbox」；**已终态只补 summary/runId，不覆盖 state、不重复入队**；`failStaleA2aTasks` 保留「所有 working → failed」不变；同事务仅对 `callback_url IS NOT NULL` 的行入队；**删除 `a2a.ts` 的 `deliverCallback` 与 `finally` fire-and-forget**，完成/异常/取消与 `handleA2aStream` 全走 finalize；`ON CONFLICT DO UPDATE ... WHERE state NOT IN ('delivered','failed')` | CB-01/CB-04/CB-05 |
| S3 认领与投递 | `claimDueCallbacks(now, limit, leaseMs=120_000)`：`UPDATE ... SET next_attempt_at = now + <leaseMs> WHERE state='pending' AND next_attempt_at<=now RETURNING task_id, attempts`（投递前回查 `a2a_tasks.callback_url`）；daemon `runDueCallbacks(ctx)` 每轮最多 30 行、并发 4、**在跑互斥**；POST 保留 `{event:"a2a.task", task}` 与 `x-pulse-signature: sha256=…`，新增 `Idempotency-Key: <task_id>`；投递前**复验白名单**（失败置 failed，不发请求） | 并发两路只 POST 一次 + 断言幂等头 |
| S4 退避/失败 | 成功 → `delivered`；失败 → `attempts+1`，`next_attempt_at = now + min(300_000, 1000 * 2^attempts)`；`attempts >= 10` → `failed` 并记 `error` 日志（带 taskId，R5 可观测）；daemon 层对 url 仅用 `maskWebhookUrl`/host，对 `last_error` 用 `redactKnown(text, ctx.secrets)` 再截断 200 字符；`A2AContext` 新增 `secrets: string[]` 并在 `a2aContext()` 注入 | CB-02/CB-03 |
| S5 投递生命周期 | daemon 启动立即跑一次；之后每 15s；`stop()` 清理定时器并中止在途投递（中止行保持 `pending`，不标 delivered）；扫描前用**独立租约键 `a2a_callbacks`** + 稳定 holder `a2a-callbacks-${pid}` 每轮续租（`acquireLease("a2a_callbacks", holder, 120, now)`，与 `scheduler` 租约不冲突），拿不到则跳过本轮；`DaemonHandle` 暴露 `runDueCallbacksOnce()` 供确定性测试；更新 Y-05 测试改走该接缝并保留 body/签名断言 | 代码 + 冒烟 |
| S6 清理 | **先删 outbox 再删 task**（不声明 FK/CASCADE，避免误删 pending）；`pruneA2aTasks` 仅删除**无 pending outbox**的任务；`pruneOrphanA2aTasks` 对 pending outbox 置 `failed`（不静默删）、仅删除非 pending 行；扫描遇到「任务已不存在」的 pending 行置 `failed`，避免空转 | 单测 |
| S7 job 级 ACL | `tasks/get|cancel`：数据源与 send 一致（YAML `ctx.jobs()`）；`a2aCallers` 为空 → 任意已认证 caller；非空 → owner 或命中名单；job 不存在/已禁用 → 视同非名单（owner 可访问）；**鉴权失败与不存在统一返回 `-32602`**（不泄露存在性，保持既有测试；与 send 的 `-32004` 不对称属有意取舍） | CB-06 |
| S8 文档 | 验收清单 V-30/V-31；README 安全段与迁移 v1–v10；ADR16（登记 `docs/adr/README.md`）；`types.ts` 增补 `A2aCallbackState`；版本号 2.7.0（7 个 package.json、`a2a.ts` agent card、`/health`、mcp handler 默认值） | 冒烟 |

## 三、不包含

- exactly-once（接收端以 `Idempotency-Key: <task_id>` + `task.id + status.state` 去重，忽略 `timestamp`）
- A2A push notification config 协议
- 回调历史查询 API

## 四、约束

- **R1/R9**：任务/outbox 均以 SQLite 为运行态真相；接口以 `src/**/types.ts` 为准。
- **R3**：回调失败不改任务终态。
- **R4**：`task_id` 唯一；`delivered` 行不回退；重复终态写入不产生重复投递。
- **R5**：失败分类落 `last_error`（脱敏、截断），日志带 `taskId/attempt`。
- **R6**：白名单为空仍拒绝 callbackUrl；出队投递前复验白名单。
- **R8**：`callback_url` 原值落库仅供投递，永不进日志/通知/`last_error`；日志仅记 taskId/host，secret 与 userinfo 不入日志。
- **P1**：所有 `next_attempt_at` 计算与比较使用注入 `now`。
- **P5**：投递器仅 daemon 内运行，扫描前持调度租约。

## 五、验收

| ID | 条件 | 方式 |
| --- | --- | --- |
| CB-01 | 终态任务（有 callbackUrl）在同一事务写入 outbox `pending/attempts=0`；无 callbackUrl 不入队 | core 单测（含事务失败注入） |
| CB-02 | 首次投递 5xx → `attempts=1`、`pending`、`next_attempt_at = now + 2000ms`；推进 now 后重试成功 → `delivered` | daemon 测试（fake fetch + 注入 now） |
| CB-03 | 连续失败 10 次 → `failed`，`last_error` 非空且脱敏；第 9 次仍 `pending` | core 单测（注入 now） |
| CB-04 | 关闭重开 Store 后 pending 行仍在；`failStaleA2aTasks` 仍把所有 working 置 failed，仅有 callbackUrl 的行入队并可补投；无 callbackUrl 的 working 行同样置 failed 且不入队 | core/daemon 测试 |
| CB-05 | 同任务重复入队仅 1 行；`delivered` 后再入队不变状态、不再 POST | core 测试 |
| CB-06 | 非白名单 caller 调 `tasks/get|cancel` → `-32602`；owner/白名单 caller 正常；空名单放行任意已认证 caller | daemon 测试 |
| CB-07 | 两路并发 `claimDueCallbacks` 只投递一次（lease 认领） | core/daemon 测试 |
| CB-08 | 白名单后继被清空：已入队 pending 行投递前置 failed，不发请求 | daemon 测试 |
| CB-09 | 迁移 v10：更新 `packages/core/test/v2-regression.test.ts` 为 `[1..10]`，`a2a_callbacks` 列集符合 S1 | core 测试 |
| CB-10 | 经 `runDueCallbacksOnce` 投递：body 含 `a2a.task`、`x-pulse-signature: sha256=`、`Idempotency-Key = taskId`；Y-05 原断言迁移后仍成立 | daemon 测试 |

## 六、变更记录

| 日期 | 版本 | 变更内容 | 关联 ADR |
| --- | --- | --- | --- |
| 2026-12-25 | v2.7.0 | 初版（minor） | ADR16 |
| 2026-12-25 | v2.7.0-r2 | 按评审修订：原子入队/崩溃对账/认领/清理/ACL 错误码/退避与可观测 | ADR16 |
| 2026-12-25 | v2.7.0-r3 | 二轮修订：独立回调租约、删除旧内联投递、终态保护、幂等头、清理顺序、ADR 统一、迁移断言与 types 契约 | ADR16 |
| 2026-12-25 | v2.7.0-r4 | 三轮修订：保留全部 working→failed、R8 落库口径、确定性测试接缝、HMAC 保留、secrets 注入、lease TTL 与批次 | ADR16 |
| 2026-12-25 | v2.7.0-r5 | 终审条件：CB-10 交付契约断言、Y-05 接缝迁移、secrets 注入、last_error 脱敏口径、稳定 holder、orphan pending 处理、claim 返回 attempts | ADR16 |
