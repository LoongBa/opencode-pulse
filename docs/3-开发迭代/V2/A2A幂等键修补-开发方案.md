---
title: 驱动与协议 - 开发方案（A2A 幂等键与统计修补）
version: v2.3.2
summary: v2.3.2 跨任务 messageId 隔离、stale 统计下推、24h 语义别名
last_updated: 2026-12-24
status: 活跃
subsystem: 发布级（V2）
base_arch_version: v3.1 总纲
---

# 驱动与协议 - 开发方案（A2A 幂等键与统计修补）

## 一、目标（patch）

1. 修 **messageId 跨任务冲突**：两个 job 使用同一 `messageId` 时，当前会返回对方任务（全局 UNIQUE）；
2. doctor 的 stale 判定不再只扫最近 200 条（改 SQL 计数）；
3. `stats` 字段语义更正：滚动 24h 指标同时给出 `tokens24h`，保留 `todayTokens` 兼容。

## 二、范围

| 切片 | 内容 | 验证 |
| :-: | --- | --- |
| S1 复合幂等 | `a2a_tasks.message_id` 存 `${jobId}|${messageId}`；查询按复合键；旧数据（无前缀）仍可按纯 messageId 命中一次 | 单测 |
| S2 stale 计数 | `store.countStaleRuns(cutoff)`；doctor 用它替代 `listRecentRuns(200)` 过滤 | 单测 |
| S3 统计别名 | `statsSnapshot` 增 `tokens24h`（与 `todayTokens` 同值） | 单测 |
| S4 文档/版本 | 方案/报告/看板/变更记录/README → 2.3.2 | 冒烟 |

## 三、不包含

- 新协议能力（streaming/push）、A2A 语义扩展

## 四、约束

- **R4**：同一 job 同一 messageId 重放仍返回同一 task；不同 job 同 messageId 互不影响。
- **R5**：旧数据兼容不抛错。
- 迁移：不改表结构（复合键以字符串前缀表达，无需 v8）。

## 五、验收

| ID | 条件 | 方式 |
| --- | --- | --- |
| V-01 | jobA/jobB 同 messageId 各自创建独立 task；jobA 重放仍命中自身 | 单测 |
| V-02 | `countStaleRuns` 与 SQL 一致，doctor 用它 | 单测 + 冒烟 |
| V-03 | `stats` 同时含 `tokens24h` 与 `todayTokens` | 单测 |

## 变更记录

| 日期 | 版本 | 变更内容 | 关联 ADR |
| --- | --- | --- | --- |
| 2026-12-24 | v2.3.2 | 初始版本（patch） | ADR15 |
