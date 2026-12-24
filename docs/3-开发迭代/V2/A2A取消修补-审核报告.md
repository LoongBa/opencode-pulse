---
title: 驱动与协议 - 审核报告（A2A 取消与孤儿修补）
version: v2.3.3
summary: v2.3.3 取消终态保护、旧键作用域、孤儿清理
date: 2026-12-24
status: 活跃
subsystem: 发布级（V2）
dev_version: v2.3.3
auditor: 实施自检（patch）
---

# 驱动与协议 - 审核报告（A2A 取消与孤儿修补）

## 一、范围

- 方案：`docs/3-开发迭代/V2/A2A取消修补-开发方案.md`
- 代码：`packages/core/src/{store,scheduler}.ts`、`packages/daemon/src/a2a.ts`、`packages/cli/src/main.ts`
- 测试：`packages/core/test/v233.test.ts`、`packages/daemon/test/daemon.test.ts`

## 二、结论

**总评**：通过（PASS，patch）

- `bun test` **229 通过 / 0 失败**；`tsc --noEmit` 0 error；`check:encoding` 通过。

## 三、修补与验证

| 问题 | 修补 | 验证 |
| --- | --- | --- |
| 取消后被后台结果覆盖为 failed | 后台完成时检查 task.state；非 `working` 只补 summary/runId | daemon 测试：cancel 后 1.3s（run 已结束）仍 canceled |
| 旧纯 messageId 跨 job 命中 | legacy 查询加 `AND job_id = ?` | 单测（job-a 不命中 job-b 的旧记录） |
| 孤儿任务与配额键残留 | `pruneOrphanA2aTasks`（job 不存在/非 working/过期）+ 清 `a2a_rate:<job>`；`removeJob` 清配额键 | 单测 |

## 四、约束核对

- **R3**：取消为终态，不被覆盖。
- **R4**：同 job 幂等语义不变。
- **R5**：清理仅删除可判定孤儿，不抛错。

## 五、结论

- 可进入下一阶段：**是**
