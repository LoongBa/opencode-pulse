# OpenCode v2 安装与逐项验收清单

> 目标：把 OpenCode Pulse 装到本机 OpenCode v2，并按表格**逐项**验证主要功能。
> 适用版本：`V2` 分支 `v2.4.0`（推荐，含 MCP/A2A/Driver）；`master` `v1.4.0`（稳定线，仅 CLI/Daemon/OC 插件）。
> 诚实边界：**MCP / CLI / Daemon / A2A 已本地可验证**；OC 斜杠命令与原生工具需 OC 插件契约，当前标记 `beta`（ADR15 真实联调未完成）。

---

## 一、主要功能清单

| 域 | 功能 | 状态 | 验证项 |
| --- | --- | --- | --- |
| 调度 | cron（IANA 时区 + DST 春跳跳过/秋重取早） | 稳定 | V-09 / V-10 |
| 调度 | `at` / `interval` / `adaptive` / `event` / `manual` | 稳定 | V-03 / V-05 |
| 调度 | 防重叠（skip / queue_one）、仓库资源锁、频次护栏 | 稳定 | V-05 / V-11 |
| 零 Token | `preGate` 三模式（non_zero / zero / output_changed）+ `[PULSE_NOOP]` | 稳定 | V-06 |
| 条件 | 四层条件：触发期 `onlyIf/skipIf/maintenanceWindow` → preGate → 步骤 `when` → `gate` | 稳定 | V-06 / V-07 |
| 执行 | pipeline（传值、条件分支、重试、断点续跑、硬超时强杀） | 稳定 | V-05 / V-08 |
| 执行 | runner：shell / http / llm / builtin / code | 稳定 | V-05 |
| 执行 | Driver：opencode / dsh / generic-cli（能力降级） | 预发布 | V-25 |
| 闭环 | `gate` 硬验收、`stopOnPass`、`maxIterations`、TTL、错误指纹熔断 | 稳定 | V-07 / V-08 |
| 重试 | 步骤重试（R1）/ 整轮重试（R2）/ 手动 `retry --from`（R3） | 稳定 | V-08 |
| 隔离 | `workspace: worktree` + `onPass: keep/discard/pr/merge` | 稳定 | V-17 / V-18 |
| 会话 | `session: new/inherit/named/reuse` | 稳定 | V-22 |
| 治理 | grants 白名单、预算熔断、连续失败熔断、DLQ | 稳定 | V-12 / V-24 |
| 通知 | 去重 / 免打扰 / 升级 / ACK / 提醒 / digest / webhook | 稳定 | V-13 |
| 运维 | `pulsed` 控制面（127.0.0.1 + token）、心跳、只读面板 | 稳定 | V-11 / V-12 |
| 运维 | `doctor` / `stats` / `maintenance` / `export` / `import` | 稳定 | V-01 / V-12 / V-14 / V-15 |
| 集成 | MCP stdio（5 工具，换行 JSON-RPC） | 预发布 | V-19 |
| 集成 | A2A 子集（agent card / send / stream / get / cancel / 配额） | 预发布 | V-20 – V-24 |
| 集成 | OC 斜杠命令 `/loop` `/pulse` + 5 个原生工具 | beta（契约待联调） | V-26 |
| 工程 | CI（encoding / typecheck / test） | 稳定 | V-27 |

---

## 二、安装（两条路径，任选）

### 路径 A：MCP 接入（推荐，无需 OC 插件契约）

**前提**：Bun ≥ 1.1（本项目在 1.4.5 验证）、OpenCode v2.4+。

```bash
# 1) 取代码与依赖
git clone https://github.com/LoongBa/opencode-pulse.git
cd opencode-pulse
git checkout V2
bun install

# 2) 自检（任一失败先别继续）
bun run check:encoding
bun run typecheck
bun test
```

```bash
# 3) 起守护（前台；验证时建议单开一个终端）
#    Windows PowerShell: $env:PULSE_PORT="8787"; bun run pulse daemon start
PULSE_PORT=8787 bun run pulse daemon start
```

另开终端确认：

```bash
bun run pulse daemon status      # 期望 {"ok":true,...,"version":"2.4.0"}
bun run pulse doctor             # 期望「自检通过」
```

**4) 在 OpenCode v2 里注册 MCP Server**（配置文件路径与字段以 OC v2 官方为准，下面是常见形态；`PULSE_HOME` 用于让 MCP 读同一个 `token`）：

```jsonc
// ~/.config/opencode/opencode.json（或项目 .opencode/opencode.json）
{
  "mcp": {
    "pulse": {
      "type": "local",
      "command": ["bun", "/绝对路径/opencode-pulse/packages/mcp-server/src/main.ts"],
      "environment": {
        "PULSE_HOME": "/绝对路径/.config/opencode/pulse",
        "PULSE_DAEMON_URL": "http://127.0.0.1:8787"
      }
    }
  }
}
```

> 不确定路径时先看 `bun run pulse doctor` 输出的 `PULSE_HOME`。
> 也可不写 `environment`，改为在启动 OC 的环境里导出 `PULSE_HOME` / `PULSE_DAEMON_URL` / `PULSE_TOKEN`。

**5) 重启 OpenCode，让 Agent 调用 `pulse_list`**（见 V-19）。

### 路径 B：OC 原生插件薄壳（beta）

```bash
# 在目标仓库（你要跑定时任务的项目）里放一个插件文件
mkdir -p .opencode/plugin
```

```ts
// .opencode/plugin/pulse.ts
import { createPulseRuntime, registerPulsePlugin } from "file:///绝对路径/opencode-pulse/packages/adapter-oc/src/index.ts";

export default function register(api: unknown) {
  const runtime = createPulseRuntime({});
  registerPulsePlugin(api as never, runtime);
}
```

> `beta` 说明：`packages/adapter-oc` 定义的是本项目的最小 `OcPluginApi`（`command` / `tool`）。OC v2 真实插件 API 尚未在本仓完成联调（ADR15），若签名不一致需要按官方文档改这一层薄壳；内核与数据不受影响。

---

## 三、逐项验收清单

> 约定：`PULSE_HOME` 默认 `~/.config/opencode/pulse`（Windows：`C:\Users\<你>\.config\opencode\pulse`）。
> 「证据」列给出可用命令查到的落点，避免「跑完看着像成功」。

### 基础

| ID | 操作 | 期望 | 证据 |
| --- | --- | --- | --- |
| **V-01** 安装自检 | `bun run check:encoding && bun run typecheck && bun test` | encoding 通过；0 error；`N pass / 0 fail`（2.4.0 为 234） | 终端输出 |
| **V-02** doctor | `bun run pulse doctor` | 显示 DB 体积（主库+WAL）、心跳/调度年龄、A2A 任务/暴露技能、缺失依赖 WARN；「自检通过」 | 终端输出 |

### 任务与执行

| ID | 操作 | 期望 | 证据 |
| --- | --- | --- | --- |
| **V-03** 模板建任务 | `bun run pulse new --list` → `bun run pulse new health-check --id hc` | 列出 5 个模板；生成 `jobs/hc.yaml` | `pulse list` 出现 `hc` |
| **V-04** dry-run | `bun run pulse run hc --dry` | `status=skipped reason=dry_run`；**不落库、不执行副作用**、不写 artifacts | `pulse logs hc 5` 无新 run |
| **V-05** 真实执行 + 步骤 | 自建 shell 任务（下方 YAML）→ `pulse run` | `succeeded`，两步 `exit=0` | `pulse logs <id>` 显示 `collect/verify` |
| **V-06** preGate 0 Token | 用 `output_changed` 任务连跑两次 | 第一次 `succeeded`；第二次 `skipped reason=pregate_output_unchanged`，0 token | `pulse logs` 两次记录 + `/stats` 的 tokens 不变 |
| **V-07** 硬验收 | 把 verify 命令改成必然失败 → `pulse run` | `failed`、`reason=gate_failed`（gate 已执行）；若 gate 被 `when` 跳过则为 `gate_not_evaluated` | `pulse logs` + `pulse list` 状态 |
| **V-08** 三种重试 | ① 步骤重试（`retry`）② `retry <run> --from verify` ③ `pulse retry --rerun` | ① 同一步多次尝试 ② 只重跑 verify ③ 全量重跑；attempt 递增 | `pulse logs` 的 attempt 与 `resumed` 标记 |
| **V-09** cron 解释 | `bun run pulse explain "0 12 * * *" --tz Asia/Shanghai` | 输出「12:00」+ 未来 5 次（本地时间） | 终端输出 |
| **V-10** 时区/DST | `pulse explain "0 12 * * *" --tz Asia/Shanghai`；DST 语义以单测为准（`cron-tz.test.ts` G-03/G-04） | explain 输出目标时区墙钟 + 未来 5 次；DST 春跳跳过/秋重取早由单测锁定（CLI 不支持指定起始日） | 终端输出 + `bun test` |

`V-05` 用 YAML（存到 repo 的 `.pulse/jobs/` 或 `PULSE_HOME/jobs/` 后 `pulse add`）：

```yaml
specVersion: 1
id: demo-shell
name: demo-shell
trigger: { kind: manual, catchUp: false, overlap: skip }
pipeline:
  - id: collect
    runner: shell
    command: "echo hello-pulse"
    timeoutSec: 20
  - id: verify
    runner: builtin
    command: "assert steps.collect.exitCode == 0"
    dependsOn: [collect]
    gate: true
    timeoutSec: 10
guard: { maxConsecutiveFailures: 3 }
delivery: { silentOnNoop: true, channels: [session_only] }
retention: { history: 30d, artifacts: 7d }
```

### 守护与运维

| ID | 操作 | 期望 | 证据 |
| --- | --- | --- | --- |
| **V-11** 守护控制面 | `PULSE_PORT=8787 bun run pulse daemon start`；另开终端 `curl http://127.0.0.1:8787/health` | `{"ok":true,"version":"2.4.0","heartbeatAgeSec":N,"tickAgeSec":N}` | curl 输出 |
| **V-12** status/stats 一致 | `pulse status`、`pulse stats`、`curl -H "x-pulse-token: <token>" .../status` 与 `/stats` | `stats.a2aTasks/exposuresTotal/runsTotal` 与 `/status.summary` 相同 | 两个 JSON 对比 |
| **V-13** 通知与 ACK | 制造一次失败任务 → `pulse notifications`；`pulse notifications --ack <id>` | 列表含记录；ACK 后 `--unacked` 不再显示 | `pulse notifications unacked` |
| **V-14** 维护 | `pulse maintenance`；停 daemon 后 `pulse maintenance --vacuum` | 打印清理计数与前后体积；`--vacuum` 在 daemon 运行时会被拒绝（退出码 3），停 daemon 后成功 | 终端输出 |
| **V-15** 导入导出 | `pulse export --out ./exp` → 新 `PULSE_HOME` 下 `pulse import ./exp` | 脱敏导出提示不可回灌；`--raw` 导出可回灌，同 id 跳过 | `pulse list` 数量 |
| **V-16** git hook | `pulse hook install --hook pre-push --job demo-shell` | 钩子块内是**绝对路径**的 `bun <cli 入口> run <job>`（不依赖 PATH 上的 `pulse`）；remove 后消失 | `cat .git/hooks/pre-push` |
| **V-17** worktree 隔离 | 任务加 `workspace: worktree`、`onPass: discard` 跑一次 | 主工作区无产物文件；`.pulse/worktrees` 归零 | `git status` 干净；目录为空 |
| **V-18** PR 出口（需 gh + 远端） | `workspace: worktree` + `onPass: pr`，在测试远端仓库跑 | 生成分支并开 PR；重复同 occurrence 不重复开 PR；缺 gh 时 `failed(config)` 且保留 worktree | `gh pr list` / `pulse logs` |

### MCP（Agent 工具）

| ID | 操作 | 期望 | 证据 |
| --- | --- | --- | --- |
| **V-19** MCP 握手与工具 | 重启 OC 后让 Agent 调 `pulse_list`；或手工（每行一条 JSON）：`printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' '{"jsonrpc":"2.0","method":"notifications/initialized"}' '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \| bun packages/mcp-server/src/main.ts` | initialize 返回 `protocolVersion`；tools 列表 5 个：`pulse_create / pulse_list / pulse_control / pulse_logs / pulse_doctor` | 终端 JSON |

### A2A（外部 Agent）

> 需要任务声明 `a2a: true` 且带显式 `grants`（否则创建期拒绝）。

| ID | 操作 | 期望 | 证据 |
| --- | --- | --- | --- |
| **V-20** Agent Card | `curl http://127.0.0.1:8787/.well-known/agent-card.json` | `skills` 仅含暴露任务；含 `a2aSkill` 的描述/schema | JSON |
| **V-21** 发起与查询 | `message/send`（`messageId` + `metadata.jobId`）→ `tasks/get` | 首返回 `working`；随后 `completed`，artifact 含 summary | 两次 JSON |
| **V-22** 拒绝未暴露 | 对 `a2a:false` 任务 `message/send` | `error.code = -32004` | JSON |
| **V-23** 流式 | `message/stream`（同参数） | `text/event-stream`，先 `working` 后 `completed` 并结束 | `curl -N` 输出 |
| **V-24** 取消与配额 | 长任务 `tasks/cancel`；连续调用触发 `a2aLimitPerHour`（默认 30；小时桶，验证时用全新 `PULSE_HOME` 或调高上限） | cancel 后 `canceled` 且不被后台覆盖；超限 `-32005` | JSON |
| **V-28** 完成回调 | 设 `PULSE_A2A_CALLBACK_ALLOWLIST=127.0.0.1`、`PULSE_A2A_CALLBACK_SECRET=test`；`message/send` 带 `metadata.callbackUrl=http://127.0.0.1:<端口>/hook` | 回调收到 `{event:"a2a.task",...}`，头含 `x-pulse-signature: sha256=…`；白名单外 URL 在 send 阶段 `-32602` | 接收端日志 + JSON |
| **V-29** 调用方 ACL | 任务设 `a2aCallers: [agent-a]`；设 `PULSE_A2A_TOKENS="agent-a:tokA,agent-b:tokB"`；分别用 `tokA`、`tokB`、未知 token 调 `message/send` | `tokA` 正常建任务；`tokB` 返回 `-32004` 且不建 task、不扣配额；未知 token 401；daemon token（owner）始终允许 | 三次 JSON + `pulse status` |
| **V-30** 回调持久补投 | 设 `PULSE_A2A_CALLBACK_ALLOWLIST=127.0.0.1`；收端首次返回 503，之后成功；回调入队后重启 daemon | daemon 重启后自动补投；收端共收到 2 次（第二成功），带 `Idempotency-Key`；`/a2a` 任务终态不变 | 收端日志 + 两次请求头 |
| **V-31** 任务级 ACL | 用 `agent-a` 创建任务后，用 `agent-b` 调 `tasks/get` / `tasks/cancel`；再用 owner 调用 | `agent-b` 返回 `-32602`（与不存在任务同码）；owner 与 `agent-a` 正常读取/取消 | 三次 JSON |
| **V-32** `/pulse` 向导 | 重启 OC 后输入 `/pulse` | 打开对话框；填 cron/id/命令，非法 id 报错不落库，合法创建后 `pulse list` 可见 | 截图 + `pulse list` |
| **V-33** LLM 前置 | 任务设 `preGate.kind=llm` + prompt“只输出 PASS/FAIL”；分别让 LLM 输出 PASS/FAIL | PASS 执行；FAIL 记 skipped(pregate)；无可用 LLM 时明确失败 | `pulse logs` |
| **V-34** bg 自动回传 | `PULSE_BG_ENABLED=1` 启动 daemon；主会话调 `bg_spawn`（prompt 要求最后输出 `[pulse:done] 摘要`） | 主会话不主动查询即收到 `[bg-result] ... status=completed`；`pulse bg receipts <id>` 可见台账 created/terminal/accepted | 主会话输出 + receipts |
| **V-35** bg 失败终态 | `bg_spawn` 指定不存在的模型 / 让子会话报错 | 收到 `status=failed` 且 `failure_class` 非空；不会停在 running | 主会话输出 + receipts |
| **V-36** bg 断电补投 | 终态产生后立即 `pulse daemon stop`，再启动 | 重启后自动补投一次；`bg_reports` 中 `accept_attempts` 有记录 | receipts + 主会话输出 |
| **V-37** bg 不 steer | 主会话正在跑长任务时产生 bg 结果 | 结果以 `delivery=queue` 排队，等主会话当前轮结束才被处理，不插入当前推理 | receipts `accept_ref` + 观察时序 |
| **V-39** bg 状态 toast | 停掉 OC 或让能力握手失败后启动 daemon；再恢复 OC | 状态切换时各弹一次 toast（warning/success），60s 重探期间不重复弹 | 截图 + `/health` 的 `bg` 字段 |
| **V-38** 定时入口复用 | 按方案 §十三 YAML 建任务，shell 步骤调 `pulse bg spawn --key "$PULSE_OCCURRENCE_ID"` | 到点创建 bg 任务；同一 occurrence 重复执行不重复建任务 | `pulse bg list` + receipts |

### 宿主与工程

| ID | 操作 | 期望 | 证据 |
| --- | --- | --- | --- |
| **V-25** Driver | 任务设 `driver: generic-cli` + `driverCommand: ["bun","-e","console.log('driver-ok')"]`（prompt 走 stdin）跑一次；再把首项改成不存在的命令 | 成功时输出含 `driver-ok`；缺可执行 → `failed(config)` 且不重试 | `pulse logs` |
| **V-26** OC 薄壳（beta） | 路径 B 安装后重启 OC，输入 `/pulse status` | 返回任务表文本；`/loop 2m --verify "echo ok" 修复报错` 能创建任务 | OC 会话输出 + `pulse list` |
| **V-27** CI | push 到 `master` / `V2` | GitHub Actions：encoding → typecheck → test 全绿 | `gh run list` |

---

## 四、常见问题

| 现象 | 排查 |
| --- | --- |
| `pulse` 命令找不到 | 用 `bun run pulse ...`（仓库内）；全局安装：在 `packages/cli` 下 `bun link` |
| MCP 连不上 | 确认 daemon 在跑、端口一致（`PULSE_DAEMON_URL`）、`PULSE_HOME/token` 存在且大小写一致 |
| `401 unauthorized` | 请求头用 `x-pulse-token: <token>` 或 `Authorization: Bearer <token>` |
| 任务不执行 / 立即 skipped | 先看 `pulse logs`：`paused`（频次护栏/预算）、`tripped`（熔断）、`skipped:condition|pregate|overlap` |
| 后台任务卡住 | `pulse doctor` 看 stale running；重启 daemon 会把遗留 `running` 标 `failed:interrupted`（A2A `working` → `failed`） |
| Windows 上 `daemon install` | 只打印 `schtasks` 方案（需管理员执行），不自动注册 |
| 旧库升级报错 | 迁移 v1–v7 自动执行；只读命令对缺表降级 0 |

## 五、安全与卸载

- 控制面只绑 `127.0.0.1`；token 在 `PULSE_HOME/token`（0600；Windows 需自行确认 ACL）。
- `a2a:true` 必须配置 `grants.shell`/`grants.network`；MCP/A2A 均走 daemon 同一护栏。
- 卸载：停 daemon（`pulse daemon stop`）→ 删除 `PULSE_HOME`（含 DB/jobs/artifacts/token）→ 删除 OC 的 MCP 配置或 `.opencode/plugin/pulse.ts`。

---

*对应版本：V2 `v2.4.0`（master `v1.4.0` 为稳定线，无 A2A/MCP/Driver）。验收发现的问题请记录「V-ID + 命令 + 实际输出」。*
> Windows 提示：A2A 请求体建议写入文件后 `curl -d "@body.json"`（避免 PowerShell 引号转义）；V-19 的手工管道可用 PowerShell 逐行写入（`@("...","...") | ForEach-Object { $_ } | bun packages/mcp-server/src/main.ts`，确保每条消息一行）；V-16/V-17 的 `cat` 换成 `Get-Content`。
---

## 六、本地验收结果（V2 `v2.4.0`，2026-12-24）

| 项 | 结果 | 说明 |
| --- | --- | --- |
| V-01 安装自检 | 通过 | encoding 154 文件 / tsc 0 error / 234 tests |
| V-02 doctor | 通过 | 修复了 builtin 命令被当成外部依赖的误报（v2.4.1） |
| V-03 模板 | 通过 | 5 个模板可列出并创建 |
| V-04 dry-run | 通过 | `skipped/dry_run`；`pulse logs` 无运行记录 |
| V-05 shell + 断言 | 通过 | collect/verify 均 exit 0 |
| V-06 preGate 0 Token | 通过 | 第二次 `skipped/pregate_output_unchanged` |
| V-07 硬验收 | 通过 | 修复 reason 为 `gate_failed`（此前误标 `gate_not_evaluated`，v2.4.1） |
| V-08 三种重试 | 通过 | `retry --from verify` 跳过 fix（resumed），attempt=2 |
| V-09 explain | 通过 | 未来 5 次为本地 12:00 |
| V-10 DST | 单测通过 | CLI 仅展示未来 5 次；DST 由 G-03/G-04 锁定 |
| V-11 /health | 通过 | `version=2.4.0`、心跳与 tick 年龄 |
| V-12 status/stats | 通过 | `summary` 与 `/stats` 计数一致（含 `exposuresTotal`） |
| V-13 通知/ACK | 通过 | 列表可读、ACK 后从未 ACK 列表消失 |
| V-14 maintenance | 通过 | VACUUM 后主库 0.85MB→0.13MB |
| V-15 导入导出 | 通过 | 脱敏导出提示；新 home 导入 5 个任务 |
| V-16 git hook | 通过 | 标记块安装/移除正确 |
| V-17 worktree discard | 通过 | 主仓无 `dist.txt`、worktrees 归零、`git status` 干净 |
| V-18 PR 出口 | 未验 | 需 `gh` + 测试远端仓库（依赖阻塞） |
| V-19 MCP | 通过 | initialize + tools/list（5 工具） |
| V-20 Agent Card | 通过 | skills 仅暴露任务 |
| V-21 send/get | 通过 | working → completed + artifact |
| V-22 未暴露 | 通过 | `-32004` |
| V-23 stream | 通过 | working → completed 两帧后结束 |
| V-24 取消/配额 | 通过 | cancel 后 3s 仍 canceled；超限 `-32005` |
| V-25 Driver | 通过（实跑） | `driver=generic-cli` + `driverCommand:["bun","-e","…"]` CLI 实跑 succeeded；命令拼装/降级/失败分类由 `drivers.test.ts` + `v2-driver-wiring.test.ts` 覆盖 |
| V-26 OC 薄壳 | 未验 | 需真实 OC 插件契约（ADR15 beta） |
| V-27 CI | 通过 | GitHub Actions success |

**验收发现并已修复**
1. `doctor` 把 shell/builtin 内建命令（`echo` 等）误判为缺失外部依赖 → 增加内建命令排除表，并补 Windows 内建与绝对路径处理（v2.4.1 / v2.4.2）。
2. `gate` 已执行且失败却标记 `gate_not_evaluated` → 区分 `gate_failed` / `gate_not_evaluated`，并覆盖 `onFail=continue` 不伪造成功（v2.4.1）。
3. `git hook` 只写 `pulse run …`，未全局安装时静默失效 → 改为绝对路径 `bun <cli> run <job>`，并对不存在的 job 给出 WARN（v2.4.2）。
4. `maintenance --vacuum` 可能在有 daemon 时执行 → 运行期检测 `/health` 并拒绝，需先停 daemon（v2.4.2）。
5. daemon 前台退出留下空 pid 文件 → 改为删除文件（v2.4.2）。
