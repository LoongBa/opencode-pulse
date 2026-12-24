---
title: 驱动与协议 - 开发方案（A2A 取消与孤儿修补）
version: v2.3.3
summary: v2.3.3 取消后不回写状态、旧键按 job 作用域、孤儿任务与配额键清理
last_updated: 2026-12-24
status: 活跃
subsystem: 发布级（V2）
base_arch_version: v3.1 总纲
---

# 驱动与协议 - 开发方案（A2A 取消与孤儿修补）

## 一、目标（patch）

1. `tasks/cancel` 后后台 run 结束不得把 `canceled` 覆盖成 `failed`；
2. 旧格式（纯 messageId）查询不得跨 job 命中；
3. job 删除/任务过期后清理 `a2a_tasks` 与 `a2a_rate:*` 残留。

## 二、范围

| 切片 | 内容 | 验证 |
| :-: | --- | --- |
| S1 取消保护 | 后台完成时若 task 已非 `working`，只补 summary/runId，不改 state | daemon 测试（取消后等后台结束仍 canceled） |
| S2 旧键作用域 | legacy 查询加 `AND job_id = ?` | 单测 |
| S3 孤儿清理 | `pruneOrphanA2aTasks`（job 不存在、非 working、过期）+ 清 `a2a_rate:<job>`；`removeJob` 清配额键 | 单测 |
| S4 版本 | 2.3.3 同步 | 冒烟 |

## 三、不包含

- 新能力（streaming/push/ACL）

## 四、约束

- **R3**：取消是终态，不得被后续结果改写。
- **R4**：同 job 幂等不变。
- **R5**：清理失败不抛错（保留记录待重试）。

## 五、验收

| ID | 条件 | 方式 |
| --- | --- | --- |
| W-01 | cancel 后 1.3s（run 已结束）仍为 canceled | daemon 测试 |
| W-02 | 旧纯 messageId 仅同 job 命中 | 单测 |
| W-03 | 孤儿任务与配额键被清理；删除 job 立即清配额键 | 单测 |

## 变更记录

| 日期 | 版本 | 变更内容 | 关联 ADR |
| --- | --- | --- | --- |
| 2026-12-24 | v2.3.3 | 初始版本（patch） | ADR15 |
