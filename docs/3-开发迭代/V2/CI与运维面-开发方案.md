---
title: 工程治理 - 开发方案（CI 与运维面）
version: v2.2.0
summary: v2.2.0 GitHub Actions CI、编码门禁脚本、A2A 限流、stats 端点
last_updated: 2026-12-24
status: 活跃
subsystem: 发布级（V2）
base_arch_version: v3.0 总纲
---

# 工程治理 - 开发方案（CI 与运维面）

## 一、目标

给公开仓装上自动门禁，并补齐 A2A 的滥用防护与运行概览：任何人 push 都能验证「测试 + 类型 + 编码」，A2A 调用有任务级限额，daemon 提供只读统计。

## 二、范围

| 切片 | 内容 | 验证 |
| :-: | --- | --- |
| S1 CI | `.github/workflows/ci.yml`：`ubuntu-latest` + `oven-sh/setup-bun`；`bun install --frozen-lockfile`、`bun run check:encoding`、`bun test`、`bun run typecheck` | 本地复跑同样命令 |
| S2 编码门禁 | `scripts/check-encoding.ts`：检测 BOM 与混用换行（跳过 node_modules/.git/.homegraph/artifacts 与二进制）；`package.json` 增 `check:encoding` | 单测/脚本自检（构造临时坏文件） |
| S3 A2A 限流 | `PulseJob.a2aLimitPerHour?: number`（默认 30，范围 1–600）；`message/send` 按 `kv_state` 小时桶计数，超限返回 `-32005`；校验期校验范围 | daemon 单测（超限被拒） |
| S4 stats | daemon `GET /stats`（只读）：jobs 按状态、24h runs 按状态、未 ACK、今日 tokens、degraded watchers；CLI `pulse stats`（读 daemon，未运行则本地只读 DB） | 冒烟 |
| S5 版本 | `2.2.0` 全量同步 | 冒烟 `/health` |

## 三、不包含

- 真实宿主/MCP/A2A 客户端联调（依赖阻塞）
- A2A streaming / push notifications（后续）
- 引入 ESLint/Prettier 等新工具链（避免新依赖）

## 四、约束

- **R5**：限流拒绝要落日志（含 jobId/bucket），不静默。
- **R8**：stats 输出经 `redactKnown`。
- **P1**：小时桶用注入 `now()`。
- **R1**：stats 只读，不改任何状态。
- CI 不引入 secrets；仅公开命令。

## 五、验收

| ID | 条件 | 方式 |
| --- | --- | --- |
| S-01 | 含 BOM / 混用换行时 `check:encoding` 退出码非 0；正常仓通过 | 脚本自检 |
| S-02 | A2A 超过 `a2aLimitPerHour` 返回 `-32005` 并落日志；默认 30 | daemon 单测 |
| S-03 | `/stats` 与 `pulse stats` 输出计数与 DB 一致；不含 secret | 冒烟 |
| S-04 | CI 三步（encoding/test/typecheck）在本地同命令全绿 | 本地执行 |

## 评审修订（定稿）

1. **编码门禁单一权威**：`scripts/check-encoding.ts` 为唯一门禁（BOM 硬错 + 混用行尾报错），`bun run check:encoding` 入 CI；AGENTS §5 改为引用该命令，不再并存 pwsh 双口径。
2. **A2A 限流定层**：`a2aLimitPerHour`（默认 30，1–600）是**第二层、更严**的 per-job 限额；`Scheduler.frequencyGuardPerHour`（默认 60）仍为全局兜底。计数用 SQLite 事务 + 单行窗口（`{w,c}`），检查位于幂等命中后、建 task 前，超限 `-32005` 带 `data.retryAfterMs/resetAt`。
3. **stats 单一事实源**：聚合下沉 `Store.statsSnapshot`；daemon `/stats` 与 CLI `pulse stats` 共用；CLI/doctor 共用 `Store(readonly)`；离线 `degradedWatchers=null`（不伪造 0）。
4. **CI 可靠性**：钉 `bun-version: 1.4.5`；发布前重生成 lock；daemon 测试固定 sleep 改轮询。
5. **版本同步**：7 个 package.json + `/health.version` + A2A card + MCP handler 默认版本 + 文档。

## 变更记录

| 日期 | 版本 | 变更内容 | 关联 ADR |
| --- | --- | --- | --- |
| 2026-12-24 | v2.2.0 | 初始版本 | ADR15 |
