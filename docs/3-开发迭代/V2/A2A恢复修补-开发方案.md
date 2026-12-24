---
title: 驱动与协议 - 开发方案（A2A 恢复与兼容修补）
version: v2.3.1
summary: v2.3.1 重启遗留 working 任务对账、删除任务清 exposure、旧库只读兼容
last_updated: 2026-12-24
status: 活跃
subsystem: 发布级（V2）
base_arch_version: v3.1 总纲
---

# 驱动与协议 - 开发方案（A2A 恢复与兼容修补）

## 一、目标（patch，不新增能力）

修补 v2.3.0 暴露的三个运行期问题，不改变协议与字段：

1. **daemon 重启后 `a2a_tasks` 的 `working` 永久悬挂**（控制器在内存，重启即失联）；
2. **DELETE job 后 `exposures` 残留**（要等下一 tick 对账）；
3. **旧库（1.4.0，无 `a2a_tasks`/`exposures`）上 `pulse stats`/`doctor` 只读查询会抛错**。

## 二、范围

| 切片 | 内容 | 验证 |
| :-: | --- | --- |
| S1 启动对账 | `store.failStaleA2aTasks(now)`：启动时把所有 `working` 标 `failed`（附 summary `interrupted`）；daemon 启动调用 | 单测 |
| S2 exposure 清理 | `store.deleteExposure(jobId)`；daemon DELETE job 后立即调用；reconcile 仍兜底 | daemon 测试 |
| S3 旧库兼容 | `statsSnapshot` 每条查询 `try/catch`，表缺失返回 0；doctor/stats 不崩 | 单测（旧 schema 只读） |
| S4 文档 | 看板/变更记录/README 版本 2.3.1 | 冒烟 |

## 三、不包含

- 新协议面（streaming/push）、新字段、新命令
- master（1.4.0）变更

## 四、约束

- **R3**：重启后无控制器的 `working` 只能记 `failed`，不得假装仍在运行。
- **R5**：旧库兼容失败要降级为 0 并保留可见性，不静默抛错。
- 语义不变：messageId 幂等、配额、卡片格式不动。

## 五、验收

| ID | 条件 | 方式 |
| --- | --- | --- |
| U-01 | 启动后此前 `working` 任务变 `failed` 且 summary 含 interrupted；已完成任务不受影响 | 单测 |
| U-02 | DELETE job 后 `exposures` 立即消失 | daemon 测试 |
| U-03 | 仅含 v1 表的旧库上 `statsSnapshot` 返回 0 而非抛错 | 单测 |

## 变更记录

| 日期 | 版本 | 变更内容 | 关联 ADR |
| --- | --- | --- | --- |
| 2026-12-24 | v2.3.1 | 初始版本（patch） | ADR15 |
