# OpenCode Pulse

本地无人值守的「调度 · 编排 · 投递」层：统一 cron / once / 事件触发 / Loop 自修正循环，零 Token 优先。

- 方案总纲：`docs/OpenCode-Pulse-产品设计方案-v3.0.md`
- 开发纪律：`AGENTS.md`
- 当前迭代：`docs/3-开发迭代/任务看板.md`

## 快速开始

```bash
bun install
bun test
bun run typecheck
bun run pulse explain "1 12 * * *"
```

## 包

| 包 | 说明 |
| --- | --- |
| `packages/core` | 内核：规格校验、cron、表达式、preGate、pipeline、runners、guards、delivery、store、engine、scheduler |
| `packages/cli` | `pulse` 命令行 |
| `packages/adapter-oc` | OpenCode 薄壳：`/loop`、`/pulse`、5 个 Agent 工具 |

## 状态（v1.2.2）

已实现：规格与校验、cron/at/interval/adaptive、L1 条件、preGate 三模式、pipeline（when/传值/重试/超时）、shell/builtin/http runner + LLM 桥、gate 验收、熔断与预算、SQLite 存储与幂等、调度 tick 与资源锁、CLI、OC 薄壳。

已实现 v1.2：常驻 `pulsed` 控制面、心跳/对账、fs 事件（轮询兜底）、通知治理与 digest、worktree 隔离与回收、并发策略（queue_one/parallel）。未实现：多宿主 Driver（v2.0，依赖宿主契约）、MCP / A2A（v3.0）。
