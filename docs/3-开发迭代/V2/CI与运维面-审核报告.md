---
title: 工程治理 - 审核报告（CI 与运维面）
version: v2.2.0
summary: v2.2.0 CI、编码门禁、A2A 限流、stats
date: 2026-12-24
status: 活跃
subsystem: 发布级（V2）
dev_version: v2.2.0
auditor: oracle（方案评审 PASS WITH CONDITIONS）
---

# 工程治理 - 审核报告（CI 与运维面）

## 一、范围

- 方案：`docs/3-开发迭代/V2/CI与运维面-开发方案.md`（含评审修订）
- 代码：`.github/workflows/ci.yml`、`scripts/check-encoding.ts`、`package.json`、`packages/core/src/{store,types,spec}.ts`、`packages/daemon/src/{a2a,server}.ts`、`packages/cli/src/main.ts`
- 测试：`packages/daemon/test/daemon.test.ts`（限流 + 轮询收敛）

## 二、结论

**总评**：通过（PASS）

- 方案评审 **PASS WITH CONDITIONS**（5 项条件全部并入并实施）
- `bun test` **214 通过 / 0 失败**；`tsc --noEmit` 0 error；`bun run check:encoding` 通过（135 文件）

## 三、条件落实

| 条件 | 落实 |
| --- | --- |
| 编码门禁单一权威 | `scripts/check-encoding.ts`（BOM 硬错 + 混合行尾）；AGENTS §5 引用 `bun run check:encoding`；CI 同命令 |
| A2A 限流定层去重 | `a2aLimitPerHour`（默认 30）per-job 第二层；调度 `frequencyGuardPerHour` 仍为全局兜底；方案记录层级 |
| 限流原子 + 有界 + 顺序 | `Store.bumpA2aWindow` 事务 + 单行 `{w,c}`；检查在幂等命中后、建 task 前；`-32005` 带 `data.retryAfterMs/resetAt` |
| stats 单一事实源 | `Store.statsSnapshot` 共用；daemon `/stats`；CLI `pulse stats`（daemon 优先，离线 readonly Store）；离线 `degradedWatchers=null` |
| doctor 只读复用 | doctor 改用 `Store(readonly)`（移除裸 Database 读写路径） |
| CI 可靠性 | `bun-version: 1.4.5`；`bun install --frozen-lockfile`；daemon 测试 sleep→轮询 |
| 版本同步 | 7 个 package.json + `/health.version` + A2A card + MCP handler 默认版本 |

## 四、验收

| ID | 条件 | 状态 |
| --- | --- | --- |
| S-01 | 编码门禁：BOM/混行尾失败；正常仓通过 | 完成（真实修复 4 个混行尾文件后通过） |
| S-02 | 超 `a2aLimitPerHour` → `-32005`；幂等重放不计数；默认 30 | 完成（单测） |
| S-03 | `/stats` 与 `pulse stats` 计数一致；离线 degradedWatchers=null | 完成（冒烟） |
| S-04 | CI 四步在本地同命令全绿 | 完成（encoding/typecheck/test/install） |

### CI 实跑

- 首次 Actions（V2 push）**失败**：3 个用例在无 `opencode` 的 Ubuntu 上把「driver 不可用」误施加到非 llm 任务。
- 修复：`engine` 只在任务**包含 llm 步骤**时才要求 driver；非 llm 任务不受影响。
- 复跑：`gh run 51481282410` **success**（211 → 214 pass 全绿）。

## 五、遗留

| 项 | 状态 |
| --- | --- |
| A2A streaming / push notifications / exposures 表 | 后续 |
| 真实宿主 / MCP / A2A 客户端联调 | 依赖阻塞 |
| CI 首次 Actions 实跑证据 | 待 push 后观察 |

## 六、结论

- 可进入下一阶段：**是（rc）**
