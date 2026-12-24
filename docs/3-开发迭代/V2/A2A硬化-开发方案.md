---
title: 驱动与协议 - 开发方案（A2A 硬化）
version: v2.3.0
summary: v2.3.0 A2A 任务保留、exposures 元数据、全局配额、统计
last_updated: 2026-12-24
status: 活跃
subsystem: 发布级（V2）
base_arch_version: v3.1 总纲
---

# 驱动与协议 - 开发方案（A2A 硬化）

## 一、目标

把 v2.1/2.2 的 A2A 子集从「能跑」推到「可运营」：任务表可回收、技能元数据可声明、全局配额受限、统计可见。

## 二、范围

| 切片 | 内容 | 验证 |
| :-: | --- | --- |
| S1 任务保留 | `a2a_tasks` 按 `created_at` 回收：maintenance `--days`（默认 30）与 daemon 每小时 prune（7 天）；保留 `working` | 单测 |
| S2 exposures 元数据 | job 增 `a2aSkill?: { description?, inputSchema?, outputSchema? }`；迁移 v7 `exposures` 表；同步 jobs→exposures；agent card 优先用 exposures | 单测（card 含描述/schema） |
| S3 全局配额 | `PULSE_A2A_GLOBAL_PER_HOUR`（默认 200）与 per-job 限额叠加；超限 `-32005` | 单测 |
| S4 统计/自检 | `statsSnapshot` 增 `a2aTasks`/`a2aWorking`；doctor 显示 A2A 任务数 | 冒烟 |
| S5 清理 | 删除过期 exposures（job 不存在或非 a2a） | 单测 |

## 三、不包含

- A2A streaming / push notifications（后续）
- 真实 A2A 客户端联调（依赖阻塞）

## 四、约束

- **R1**：exposures 是索引，任务定义仍以 YAML 为准；对账后清理孤儿 exposure。
- **R3**：回收不得删除 `working` 任务（可能仍在执行）。
- **R4**：messageId 幂等不变；全局配额按小时桶。
- **R8**：agent card / stats 输出经脱敏（不含 token）。
- **P1**：时间与窗口可注入。

## 五、验收

| ID | 条件 | 方式 |
| --- | --- | --- |
| T-01 | 过期已完成 task 被清理；`working` 保留 | 单测 |
| T-02 | `a2aSkill` 出现在 agent card（description/inputSchema）；非 a2a 任务不出现 | 单测 |
| T-03 | 全局配额用尽 → `-32005`（即使 per-job 未超） | 单测 |
| T-04 | stats 含 `a2aTasks`/`a2aWorking`；doctor 显示 A2A 任务数 | 冒烟 |

## 变更记录

| 日期 | 版本 | 变更内容 | 关联 ADR |
| --- | --- | --- | --- |
| 2026-12-24 | v2.3.0 | 初始版本 | ADR15 |
