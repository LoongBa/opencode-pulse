---
title: 驱动与协议 - 审核报告（A2A 幂等键与统计修补）
version: v2.3.2
summary: v2.3.2 复合 messageId、stale 计数下推、tokens24h
date: 2026-12-24
status: 活跃
subsystem: 发布级（V2）
dev_version: v2.3.2
auditor: 实施自检（patch）
---

# 驱动与协议 - 审核报告（A2A 幂等键与统计修补）

## 一、范围

- 方案：`docs/3-开发迭代/V2/A2A幂等键修补-开发方案.md`
- 代码：`packages/core/src/store.ts`、`packages/daemon/src/a2a.ts`、`packages/cli/src/main.ts`
- 测试：`packages/core/test/v232.test.ts`、`packages/daemon/test/daemon.test.ts`

## 二、结论

**总评**：通过（PASS，patch）

- `bun test` **227 通过 / 0 失败**；`tsc --noEmit` 0 error；`check:encoding` 通过。

## 三、修补与验证

| 问题 | 修补 | 验证 |
| --- | --- | --- |
| 跨 job `messageId` 冲突（全局 UNIQUE 会返回对方任务） | message_id 存 `${jobId}|${messageId}`；查询按复合键，兼容旧纯键一次 | store 单测 + daemon 用例（同 messageId 两个任务互不冲突，重放命中自身） |
| doctor stale 只扫最近 200 条 | `store.countStaleRuns(cutoff)` SQL 计数 | 单测 + doctor 调用 |
| `todayTokens` 实际为滚动 24h | `statsSnapshot` 增 `tokens24h`（与 `todayTokens` 同值，保持兼容） | 单测 |

## 四、约束核对

- **R4**：同 job 同 messageId 幂等；不同 job 同 messageId 独立。
- **R5**：旧数据纯 messageId 仍可命中，不抛错。
- 无表结构变更（无需迁移 v8）；协议与配额不变。

## 五、结论

- 可进入下一阶段：**是**
