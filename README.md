# OpenCode Pulse

本地无人值守的「调度 · 编排 · 投递」层：统一 **cron / once / 事件 / Loop 自修正循环**，零 Token 优先，单文件 SQLite，无外部服务依赖。

- 方案总纲：`docs/OpenCode-Pulse-产品设计方案-v3.1.md`
- 开发纪律：`AGENTS.md`（方案 → 独立评审 → 编码 → 独立复核 → 审核报告）
- 当前迭代与阻塞：`docs/3-开发迭代/任务看板.md`
- 版本节奏：`docs/adr/ADR14-版本节奏.md`；多宿主/MCP 排期：`docs/adr/ADR15-多宿主与MCP提前.md`

## 版本与分支

| 分支 / 版本 | 内容 | 状态 |
| --- | --- | --- |
| `master` · **v1.4.0** | 内核闭环、时区/DST、整轮重试、用量、常驻 `pulsed`、事件、通知治理、worktree 隔离、模板与导入导出、配置对账与维护 | 稳定线（tag：`v1.2.2` / `v1.3.1` / `v1.4.0`） |
| `V2` · **v2.9.7** | 多宿主 Driver、MCP stdio、A2A 子集、**会话后台任务回传（bg）**、跨会话通知、CI 与运维面 | 预发布线（`2.x`；**稳定 2.0 需真实联调**，见 ADR15） |

> 发版纪律（ADR14）：能力扩展走次版本，只有引入第二宿主或对外 MCP/A2A 才升主版本。
> ADR15 准入门槛：真实第二宿主（DSH/Claude）、真实 MCP 客户端、真实 PR 各跑通一次，才可宣称稳定 `2.x`。

## 快速开始

```bash
bun install
bun run check:encoding    # UTF-8 无 BOM / LF（CI 同款）
bun run typecheck         # tsc --noEmit
bun test                  # 333 tests
bun run test:bg           # 仅 bg 相关回归（含 fake OC 端到端）
```

```bash
# 1) 用模板建任务
bun run pulse new --list
bun run pulse new daily-report --id my-daily

# 2) 手动执行 / 预演（dry-run 不产生副作用）
bun run pulse run my-daily --dry
bun run pulse run my-daily

# 3) 前台守护（Ctrl+C 停止）
PULSE_PORT=8787 bun run pulse daemon start
bun run pulse daemon status
```

后台常驻（只打印/写入系统服务模板，需按提示注册）：

```bash
bun run pulse daemon install            # 打印 launchd / systemd / schtasks
bun run pulse daemon install --apply    # 写入模板文件
```

## 安装到 OpenCode v2

**逐步安装 + 逐项验收清单**：[`docs/OpenCode-v2-安装与逐项验收清单.md`](docs/OpenCode-v2-安装与逐项验收清单.md)

- **路径 A（推荐）**：`pulse daemon start` + 在 OC 注册 MCP Server（5 个工具：`pulse_create/list/control/logs/doctor`）。不需要 OC 插件契约，今天即可验证。
- **路径 B（beta）**：`.opencode/plugin/pulse.ts` 薄壳，提供 `/loop`、`/pulse` 斜杠命令与 Agent 原生工具；OC v2 插件 API 尚未完成联调（ADR15），按官方文档调整这一层即可。

```bash
# 最小启动（路径 A）
bun install
PULSE_PORT=8787 bun run pulse daemon start
bun run pulse daemon status          # {"ok":true,"version":"2.4.1",...}
```

## 跨会话工具选择矩阵（V2 · bg）

> 详细用法与参数见 [`docs/3-开发迭代/V2/后台任务回传-使用说明.md`](docs/3-开发迭代/V2/后台任务回传-使用说明.md)；设计见 `docs/3-开发迭代/V2/后台任务回传-开发方案.md` 与 `docs/adr/ADR17-会话后台任务薄回调.md`。

| 场景 | 工具 | 备注 |
| --- | --- | --- |
| 结果马上要参与当前推理；小范围检索/多文件查找/单点修订/校对 | `subagent`（explore / deep / quick 等） | 不新开会话；只读/单点最省 |
| 同仓可并行的长任务、要终态必达 | `bg_spawn`（`cwd` 指向目标仓、`mode:single/multi`、`deadlineMin`） | 平台自动 `[bg-result]` 注入，无需人工追回传；prompt 要求最后一行 `[pulse:done]` 摘要 |
| 同一后台任务追加下一批 | `bg_send(taskId, prompt)` | 上下文连续、deadline 重置；不新建会话 |
| 需要某个已有会话立即回应/继续下一步 | `tools.opencode.session.prompt`（`{sessionID, queue:true}`） | 只用于 HUB ↔ 执行/上游；会触发对方 turn |
| 执行会话/上游向 HUB 上报 | `bg_notify(HUB, msg, noReply:true)` | 落 `bg_notices` 台账、失败重试；紧急用 `noReply:false` |
| 为**已存在**会话登记回传（非 bg_spawn 派生） | `bg_attach(childSessionId, ownerSessionId?)` | watch 模式：空闲即把最终回复回传 owner，不要求 `[pulse:done]` |
| 盘点是否有重复/孤儿任务 | `bg_list()` | 只读：id/状态/owner/标题/更新时间，不含内容 |
| 怀疑 daemon 没起/连不上 | `bg_health()` | 返回 daemon 版本、bg capability、队列计数；连不上自动尝试拉起 daemon（60s 一次）并给排查清单 |
| 怀疑漏收终态 | `bg_inbox()` | 仅补收，禁止轮询 |
| 取消过期/误派任务 | `bg_cancel(taskId)` | 会 `abortSession`，释放资源 |

拓扑约定（`/pm`）：**星型** —— 执行会话只与主协调会话（HUB）通信，跨分支协调由 HUB 裁决后转发，不做 peer 直连。

> 注意：实测 OC v2.6.7 中 `prompt(noReply:true)` **仍会触发目标会话一轮回复**（只是"不等待"）。因此 `bg_notify` / 进度的默认值是"不阻塞、但不是零成本"；需要零成本请改落文件 + 只回传路径。
## 常用命令

```bash
pulse list | status | doctor | stats
pulse run <id> [--dry]
pulse logs <id> [limit]
pulse retry <run-id> [--from step] [--rerun]
pulse explain "<cron>" [--tz Asia/Shanghai]
pulse usage [--by job|day] [--days 7] [--tz <zone>] [--json]
pulse notifications [unacked] [--ack <id>]
pulse maintenance [--vacuum] [--days 30]
pulse export --out <dir> [--raw]        # 默认脱敏导出，不可回灌
pulse import <dir>                      # 同 id 跳过
pulse hook install --hook pre-push --job <id>
pulse mcp                               # stdio MCP 服务（V2，需 daemon 运行）
```

## 核心能力

**调度**：`cron`（IANA 时区 + DST：春跳跳过/秋重取早，ADR13）、`at`、`interval`、`adaptive`、`event`（fs / hook / webhook / mcp）、`manual`；`overlap`（skip / queue_one / parallel 需 worktree）、资源锁、频次护栏、休眠重算不补跑。

**零 Token**：`preGate` 三模式（`non_zero` / `zero` / `output_changed`）+ `[PULSE_NOOP]` 静默；条件四层（触发期 `onlyIf/skipIf/maintenanceWindow` → preGate → 步骤 `when` → `gate`）。

**执行**：pipeline（线性/DAG、传值、重试、断点续跑、硬超时、进程组强杀）；runner：`shell` / `http` / `llm` / `builtin` / `code`；Driver（V2）：`opencode` / `dsh` / `generic-cli`，能力不足自动降级。

**闭环**：`gate` 硬验收、`stopOnPass`、`maxIterations`、TTL、错误指纹熔断、三层重试（步骤 / 整轮 / 手动 `--from`）。

**隔离**：`workspace: worktree`（稳定分支名、`onPass: keep|discard|pr|merge`、`gh` 缺失保留现场）、`session: new|inherit|named|reuse`（`inherit` 仅 opencode）。

**治理**：grants（shell/network 白名单）、预算（job/repo/global）、连续失败熔断、DLQ、通知治理（去重/免打扰/升级/ACK 提醒/digest）、存储即脱敏。

**协议面（V2）**：MCP stdio（换行 JSON-RPC，5 工具，`isError`）；A2A 子集（agent card + `a2aSkill`、`message/send` 幂等、`message/stream` SSE、完成回调（持久 outbox/白名单+HMAC）、调用方 ACL（`a2aCallers`，含 `tasks/get|cancel`）、per-job/全局配额、任务保留）。

## 包

| 包 | 说明 |
| --- | --- |
| `packages/core` | 规格校验、cron/时区、preGate、pipeline、runners、gate/guards、store、engine、scheduler、通知治理、worktree、tool-api |
| `packages/daemon` | `pulsed` 控制面（127.0.0.1 + token）、心跳/对账、事件、面板、`/stats`、A2A |
| `packages/cli` | `pulse` 命令行（任务/守护/hook/模板/导入导出/维护/stats/mcp） |
| `packages/adapter-oc` | OpenCode 薄壳：`/loop`、`/pulse`、5 个 Agent 工具 |
| `packages/drivers` | `RunnerDriver` + 能力降级 + `buildDriverForJob`（V2） |
| `packages/mcp-server` | MCP stdio 服务（V2） |

## 架构要点

- **三元正交**：触发 × 执行 × 交付；Loop 是「短周期触发 + 门禁步骤」的组合。
- **单实例内核 + 双向薄适配**：`pulsed` 单进程调度；Inbound（CLI/MCP/A2A/OC 薄壳）与 Outbound（Driver）都只是适配层。
- **单一真相源**：任务定义 = YAML；运行状态 = SQLite（迁移 v1–v10）；YAML 删除按 `source_path` 作用域对账。
- **失败诚实**：任何失败/超时/中断只记 `failed|timeout|canceled|skipped`，不伪造成功。

## 安全

- 控制面只绑 `127.0.0.1`，token（`PULSE_HOME/token`）恒定时间比较；A2A agent card 环回免 token。
- `a2a=true` 必须显式 grants 白名单；MCP/A2A 调用经 daemon 同一护栏。
- 日志/通知/steps/artifacts/导入导出全链路脱敏；`--raw` 拒绝写入 git 工作树。
- A2A 回调采用持久 outbox（迁移 v10）：终态同事务入队、原子认领、退避重试、重启补投；接收端按 `Idempotency-Key` 去重。
- A2A 调用方 ACL：`a2aCallers` 按 token 身份校验；调用方 token 经 `PULSE_A2A_TOKENS="agent-a:tokA,agent-b:tokB"` 配置；daemon token 视为 `owner`，owner 始终允许。
- A2A 完成回调默认禁用；启用需 `PULSE_A2A_CALLBACK_ALLOWLIST`，建议同时设 `PULSE_A2A_CALLBACK_SECRET`（HMAC 签名）。

## 工程

- CI（`.github/workflows/ci.yml`）：bun 1.4.5 → `check:encoding` → `typecheck` → `test`。
- 编码门禁：`bun run check:encoding`（BOM 硬错 / 混合行尾）。
- 迁移：`schema_migrations` v1–v10（jobs/runs/steps/kv/leases → notifications → runs.slot → notifications.summary → jobs.paused_reason → a2a_tasks → exposures → a2a_tasks.callback_url → exposures.allowed_callers → a2a_callbacks）。

## 文档

```text
docs/
├── OpenCode-Pulse-产品设计方案-v3.1.md   # 总纲
├── adr/                                  # ADR13/14/15 等
├── 3-开发迭代/
│   ├── 任务看板.md / 变更记录.md
│   ├── A-内核/V1/   B-守护与运维/V1/    # 1.x 迭代方案与审核报告
│   └── V2/                                # 2.x（多宿主/MCP/A2A/CI）
└── 模板/                                  # 开发方案 / 审核报告模板
```

## 许可

MIT，见 `LICENSE`。
