---
title: 驱动与协议 - 审核报告（A2A 协议面）
version: v2.1.0
summary: v2.1.0 A2A 子集：agent card / message/send / tasks get|cancel，暴露与准入
date: 2026-12-24
status: 活跃
subsystem: 发布级（V2）
dev_version: v2.1.0
auditor: oracle（方案评审 FAIL → 修订）
---

# 驱动与协议 - 审核报告（A2A 协议面）

## 一、范围

- 方案：`docs/3-开发迭代/V2/A2A协议面-开发方案.md`（评审后按 3 BLOCKER 修订）
- 代码：`packages/daemon/src/{a2a,server}.ts`、`packages/core/src/{types,spec,store,engine,scheduler}.ts`
- 测试：`packages/daemon/test/daemon.test.ts`（A2A 3 组）

## 二、结论

**总评**：附条件通过（PASS WITH CONDITIONS）

- 方案评审 **FAIL**（3 BLOCKER：cancel 不可真取消、task id 借 run id 产生幻影、A2A 绕过准入闸；另 4 MAJOR：无幂等、暴露 fail-open、规格未透传、triggerKind 混用）。
- 修订后实施：`bun test` **213 通过 / 0 失败**；`tsc --noEmit` 0 error。
- **rc 限制**：真实 A2A 客户端未联调（ADR15）。

## 三、BLOCKER 落实

| 问题 | 解决 |
| --- | --- |
| cancel 不可真取消 | `message/send` 异步返回 `working`；daemon 持 `Map<taskId, AbortController>`；`tasks/cancel` abort + `store.cancelRunsByOccurrence`；engine 将 abort 映射 `status="canceled"`（不再记 failed） |
| task id 幻影 | 新增 `a2a_tasks` 表（迁移 v6），task id = `jobId:hash(messageId)`，`tasks/get` 读表；skip/blocked 也落 task 终态 |
| 绕过准入闸 | A2A 走 `Scheduler.dispatchEvent`（含 enabled/status active/overlap/maxConcurrent/频率），并新增 `triggerKind:"a2a"` 独立口径 |
| 无幂等 | `messageId` 为必填幂等键，重复发送返回既有 task |
| 暴露 fail-open | `a2a=true` 必须同时提供显式 `grants.shell` 或 `grants.network`（校验期拒绝） |
| 规格透传 | `PulseJob.a2a` 进入 `validateJob` 重建链路与 YAML 序列化 |
| Agent Card | 标准路径 `/.well-known/agent-card.json`；环回免 token（只读），非环回强制 token |

## 四、验收

| ID | 条件 | 状态 |
| --- | --- | --- |
| R-01 | 未暴露 `-32004`；暴露任务 completed 且 artifact 含 summary | 完成 |
| R-02 | `tasks/get` 同 task；unknown `-32602` | 完成 |
| R-03 | 运行中 cancel → canceled（真实 abort + 落库） | 完成 |
| R-04 | Agent Card 只列暴露任务；环回免 token | 完成 |
| R-05 | 未知 method `-32601` | 完成 |

## 五、遗留

| 项 | 状态 |
| --- | --- |
| A2A 完整规范（streaming / push / exposures 表 / 独立限流） | 后续版本（已在 ADR15 登记裁剪） |
| 真实 A2A 客户端互通 | 依赖阻塞 |
| `a2a` 暴露任务的独立配额 | 沿用 daemon 并发/预算 |

## 六、结论

- 可进入下一阶段：**是（rc）**；完整 A2A 与稳定 2.x 仍需真实客户端证据
