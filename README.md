# OpenCode Pulse

本地无人值守的「调度 · 编排 · 投递」层：统一 cron / once / 事件触发 / Loop 自修正循环，零 Token 优先。

- 方案总纲：`docs/OpenCode-Pulse-产品设计方案-v3.0.md`
- 开发纪律：`AGENTS.md`（方案 → 独立评审 → 编码 → 独立复核 → 审核报告）
- 当前迭代：`docs/3-开发迭代/任务看板.md`
- 版本节奏：`docs/adr/ADR14-版本节奏.md`（当前分支 V2：`2.2.0`）

## 快速开始

```bash
bun install
bun test            # 214 tests
bun run typecheck   # tsc --noEmit
bun run check:encoding
```

```bash
# 1) 用模板建一个任务
bun run pulse new --list
bun run pulse new daily-report --id my-daily

# 2) 手动跑一次 / 预演（不产生副作用）
bun run pulse run my-daily --dry
bun run pulse run my-daily

# 3) 常驻守护（前台；Ctrl+C 停止）
PULSE_PORT=8787 bun run pulse daemon start
bun run pulse daemon status          # 读 /health
```

后台保活：

```bash
bun run pulse daemon install          # 只打印 launchd/systemd/schtasks 内容
bun run pulse daemon install --apply  # 写入模板文件（仍需按提示注册到系统）
```

> `daemon start` 为前台运行；后台常驻请用 `daemon install` + 系统服务（Bun 退出会回收子进程，故不提供 spawn 后台化）。

## 常用命令

```bash
pulse list | status | doctor
pulse run <id> [--dry]
pulse logs <id> [limit]
pulse retry <run-id> [--from step] [--rerun]
pulse explain "<cron>" [--tz Asia/Shanghai]
pulse usage [--by job|day] [--days 7] [--tz <zone>] [--json]
pulse export --out <dir> [--raw]      # 默认脱敏导出，不可回灌
pulse import <dir>                    # 同 id 跳过
pulse hook install --hook pre-push --job <id>
```

## 包

| 包 | 说明 |
| --- | --- |
| `packages/core` | 规格校验、cron(时区/DST)、preGate、pipeline、runners、gate/guards、store、engine、scheduler、通知治理、worktree |
| `packages/daemon` | `pulsed`：控制面 API（127.0.0.1 + token）、心跳、事件、面板 |
| `packages/cli` | `pulse` 命令行（含 daemon / hook / 模板 / 导入导出） |
| `packages/adapter-oc` | OpenCode 薄壳：`/loop`、`/pulse`、5 个 Agent 工具 |

## 状态

已实现 v1.4.0：内核闭环、时区/DST、整轮重试、用量报表、常驻 `pulsed` 控制面、心跳与对账、事件（fs 轮询兜底 / webhook / hook）、通知治理（去重/免打扰/升级/ACK/提醒/digest）、worktree 隔离与回收、并发策略、任务模板与导入导出、只读面板。

未实现（依赖阻塞）：多宿主 Driver、MCP / A2A、`onPass=merge/pr`、`mcp` 事件源。
## V2 预览（分支 V2）

```bash
pulse mcp                      # stdio MCP 服务（需 daemon 运行）
PULSE_DAEMON_URL=http://127.0.0.1:8787 PULSE_TOKEN=... pulse mcp
```

- `onPass: pr | merge` 需 `workspace: worktree`；PR 幂等（同 occurrence 复用分支）；`gh` 缺失时保留现场并记 `failed(config)`。
- Driver：`opencode` / `dsh` / `generic-cli`，能力不足自动降级并记日志。
- 稳定 2.0.0 需真实宿主 + 真实 MCP 客户端联调（ADR15），当前为 rc。
### A2A（v2.1）

```bash
# 仅暴露 a2a: true 且带 grants 白名单的任务
curl http://127.0.0.1:8787/.well-known/agent-card.json
curl -X POST http://127.0.0.1:8787/a2a -H "x-pulse-token: $TOKEN" -H "content-type: application/json" -d '
{"jsonrpc":"2.0","id":1,"method":"message/send","params":{"message":{"role":"user","messageId":"m-1","metadata":{"jobId":"daily"},"parts":[{"type":"text","text":"run"}]}}}'
```

`tasks/get` / `tasks/cancel` 用返回的 task id；`messageId` 是幂等键。
### CI 与运维（v2.2）

- push 到 `master` / `V2` 自动跑：`check:encoding` → `typecheck` → `test`（bun 1.4.5）
- `pulse stats`：daemon 在线读 `/stats`，离线读本地只读库（`degradedWatchers=null`）
- A2A 任务可用 `a2aLimitPerHour`（默认 30）限流，超限返回 `-32005`
