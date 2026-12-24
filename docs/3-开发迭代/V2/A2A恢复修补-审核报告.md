---
title: 驱动与协议 - 审核报告（A2A 恢复与兼容修补）
version: v2.3.1
summary: v2.3.1 重启对账、exposure 清理、旧库只读兼容
date: 2026-12-24
status: 活跃
subsystem: 发布级（V2）
dev_version: v2.3.1
auditor: 实施自检（patch）
---

# 驱动与协议 - 审核报告（A2A 恢复与兼容修补）

## 一、范围

- 方案：`docs/3-开发迭代/V2/A2A恢复修补-开发方案.md`
- 代码：`packages/core/src/store.ts`、`packages/daemon/src/server.ts`
- 测试：`packages/core/test/v231.test.ts`、`packages/daemon/test/daemon.test.ts`

## 二、结论

**总评**：通过（PASS，patch）

- `bun test` **223 通过 / 0 失败**；`tsc --noEmit` 0 error；`check:encoding` 通过。

## 三、修补与验证

| 问题 | 修补 | 验证 |
| --- | --- | --- |
| 重启后 `working` 悬挂 | `store.failStaleA2aTasks(now)`；daemon 启动调用并记 `startup.a2a_reconciled` | 单测：working→failed/interrupted，completed 不动 |
| DELETE job 后 exposure 残留 | `store.deleteExposure(jobId)`；daemon DELETE 立即调用（reconcile 仍兜底） | daemon 测试：删除后 exposures=0 |
| 旧库（无 a2a_tasks/exposures）只读查询抛错 | `statsSnapshot` 每条查询 `try/catch` 降级 0 | 单测：仅 v1 表旧库返回 0 |

## 四、约束核对

- **R3**：无控制器的 `working` 只能记 `failed`，不假装运行。
- **R5**：旧库查询失败降级可见（返回 0），不崩。
- 语义未变：messageId 幂等、配额、卡片格式、迁移版本（仍 v1–v7）。

## 五、结论

- 可进入下一阶段：**是**
