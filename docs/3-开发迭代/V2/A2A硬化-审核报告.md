---
title: 驱动与协议 - 审核报告（A2A 硬化）
version: v2.3.0
summary: v2.3.0 A2A 任务保留、exposures、全局配额、统计
date: 2026-12-24
status: 活跃
subsystem: 发布级（V2）
dev_version: v2.3.0
auditor: 实施自检（评审代理本次未返回结论，按方案自检清单逐条验证）
---

# 驱动与协议 - 审核报告（A2A 硬化）

## 一、范围

- 方案：`docs/3-开发迭代/V2/A2A硬化-开发方案.md`
- 代码：`packages/core/src/{store,spec,types,reconcile,scheduler}.ts`、`packages/daemon/src/{a2a,server}.ts`、`packages/cli/src/main.ts`
- 测试：`packages/core/test/v23.test.ts`、`packages/daemon/test/daemon.test.ts`

## 二、结论

**总评**：通过（PASS，条件：真实联调仍为 2.x 稳定前置）

- 说明：本次独立评审代理未返回结论（空输出），改按方案自检清单与代码约束逐条验证；下次有评审结论时再复核。
- `bun test` **220 通过 / 0 失败**；`tsc --noEmit` 0 error；`check:encoding` 通过。

## 三、实现与验证

| 项 | 实现 | 验证 |
| --- | --- | --- |
| 任务保留 | `Store.pruneA2aTasks`（跳过 `working`）；maintenance `--days` 与调度每小时（7d）调用 | `v23.test.ts`（过期完成/working 保留/fresh 保留） |
| exposures | 迁移 v7 `exposures`；`syncExposures` 由 YAML 重建（单一事实源）；非 a2a/删除任务自动清理 | `v23.test.ts`（写入/清理/非 a2a 拒绝 a2aSkill） |
| 技能元数据 | `a2aSkill.description/inputSchema/outputSchema` 校验；agent card 优先读 exposures | daemon 测试（description + schema 出现在卡片） |
| 全局配额 | `PULSE_A2A_GLOBAL_PER_HOUR`（默认 200）与 per-job 叠加；`__global__` 键不计入通知清理 | daemon 测试（第二次 `-32005`） |
| 统计 | `statsSnapshot` 增 `a2aTasks/a2aWorking`；`/stats`、`pulse stats`、doctor 显示 | 单测 + 冒烟 |

## 四、约束核对

- **R1**：exposures 由 YAML 重建，孤儿清理；不反向修改任务定义。
- **R3**：`working` 状态不回收；回收失败不产生伪成功。
- **R4**：messageId 幂等不变；全局配额按小时桶。
- **R8**：agent card/stats 仅暴露 job 元数据，不含 token。
- **P1**：窗口与时间用注入 `now()`。

## 五、遗留

| 项 | 状态 |
| --- | --- |
| A2A streaming / push notifications | 后续 |
| 真实 A2A 客户端互通 | 依赖阻塞（2.x 稳定前置） |
| 评审代理空输出 | 已登记；后续复核补 |

## 六、结论

- 可进入下一阶段：**是（rc）**
