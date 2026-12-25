# A2A 回调持久队列与任务级 ACL - 审核报告

- 版本：v2.7.0（minor）
- 日期：2026-12-25
- 复核方式：方案三轮独立评审（oracle，终审 PASS WITH CONDITIONS）→ 编码 → 独立代码复核（code-reviewer，PASS WITH CONDITIONS）→ 条件项修复 → 全量门禁复跑
- 结论：**PASS**（条件项已全部闭环）

## 0. 范围

- `packages/core/src/store.ts`：迁移 v10 `a2a_callbacks`、`finalizeA2aTaskAndEnqueue` 同事务入队、`failStaleA2aTasks` 补投、claim/退避/清理
- `packages/core/src/types.ts`：`A2aCallbackState` / `A2aCallbackRow`
- `packages/daemon/src/a2a.ts`：删除内联 `deliverCallback`；`runDueCallbacks`（认领、批量/并发、白名单复验、HMAC、`Idempotency-Key`、退避）；`tasks/get|cancel` job 级 ACL
- `packages/daemon/src/server.ts`：独立 `a2a_callbacks` 租约、15s 扫描、`runDueCallbacksOnce`、停机清理/中止、secrets 注入
- 测试：`packages/core/test/v27.test.ts`、`packages/daemon/test/daemon.test.ts`、`packages/core/test/v2-regression.test.ts`
- 文档：ADR16、README、验收清单 V-30/V-31、看板、变更记录

## 1. 方案评审结论

初版 FAIL（终态与入队非原子、`failStale` 不入队、`delivered` 复活、并发无认领）；r2/r3/r4/r5 修订后终审 **PASS WITH CONDITIONS**，条件项（CB-10 交付契约、Y-05 接缝、secrets 注入、脱敏口径、稳定 holder、orphan 处理、claim 返回 attempts）全部落入实现。

## 2. 代码复核结论与闭环

初评 **PASS WITH CONDITIONS**，无 BLOCKER；条件/建议项处理如下：

| # | 级别 | 问题 | 处理 |
|:-:|:-:|:--|:--|
| 1 | MAJOR | owner 对 disabled/missing job 被误拒 | `callerAllowed` 改为 owner 恒放行；补 disabled-job owner 用例 |
| 2 | MAJOR | CB-01 无事务失败注入 | 新增 drop outbox 表注入用例，断言 task 状态回滚为 working |
| 3 | MINOR | 孤儿 failed 回调行泄漏 | `pruneOrphanA2aTasks` 删任务前显式删其 outbox |
| 4 | MINOR | 停机上中止消耗重试预算 | 捕获 `callbackSignal.aborted`：不增 attempts，仅保持 pending |
| 5 | MINOR | 终态摘要被覆盖 | 终态分支改 `current.summary ?? patch.summary`（只补不覆盖） |
| 6 | MINOR | CB-09 未验证列集 | 新增 `PRAGMA table_info(a2a_callbacks)` 断言 |
| 7/8/9/10 | INFO | 死方法、事务外快照、测试 sleep、计数低估 | 登记为遗留风险，不阻塞 |

## 3. 双向有效性

| 验收 | 证据 |
|:--|:--|
| CB-01 同事务 / 无 url 不入队 / 回滚 | v27：pending/attempts=0、`getA2aCallback===null`、DROP 表后状态 working |
| CB-02 5xx → attempts=1 → 重试成功 | daemon：pending→delivered、calls=2、幂等头=taskId |
| CB-03 9 次 pending / 10 次 failed | v27 阈值断言 |
| CB-04 重开补投 / failStale 全量 failed | v27 文件库重开 + t6/t7 断言 |
| CB-05 重复入队 1 行 / delivered 不复活 | v27 updatedAt 保持 4000 |
| CB-06 非白名单 -32602 / owner / disabled | daemon：agent-b 拒绝、owner/agent-a 正常、disabled owner 可读 |
| CB-07 并发认领只一次 | v27 claim 两次为空、租约到期后命中 |
| CB-08 白名单清空不发网 | daemon：calls=0、state failed |
| CB-09 迁移 10 + 列集 | v2-regression 版本与列集断言 |
| CB-10 body/签名/幂等头 + Y-05 | daemon Y-05 走 `runDueCallbacksOnce` |

## 4. 红线核对

- R3：回调失败只更新 outbox，不改任务终态。
- R4：`task_id` 主键 + delivered/failed 不回退 + 幂等头。
- R5：`last_error` 脱敏截断；failed 有 error 日志。
- R6：send 与出队前双重白名单复验。
- R8：日志仅 taskId，url/secret 不入日志。
- P1：`ctx.now()` 贯穿；P5：独立租约 + 进程内互斥 + claim 行级租约。

## 5. 遗留风险

- `message/stream` 与 send 共享 `startTask`，终态已统一走 finalize；无第二条投递路径。
- `updateA2aTask` 保留为潜在旁路（INFO），后续可删除或标注 deprecated。
- CB-02 测试使用真实 2s 退避等待（余量 100ms），后续可注入时钟消除抖动。
- 接收端仍需按 `Idempotency-Key`/`task.id+state` 去重（at-least-once 语义）。

## 6. 门禁结果

- `bun run typecheck`：通过
- `bun test`：252 pass / 0 fail（新增 13 条用例）
- `bun run check:encoding`：166 文件通过
