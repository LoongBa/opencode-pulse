# 产品设计方案：OpenCode Pulse（调度 · 编排 · 投递一体的自用无人值守插件）

> **已被取代**：本文为历史版本，最新总纲见 `OpenCode-Pulse-产品设计方案-v3.1.md`。

| 文档属性 | 内容 |
| :--- | :--- |
| **产品名称** | OpenCode Pulse（`opencode-pulse`，内核名 `pulsed`） |
| **宿主** | OpenCode v2.4+（Desktop / TUI / 共享本地服务）；预留 DSH、Claude Code 等多出口 |
| **目标用户** | 重度依赖 OpenCode 做日常开发、巡检与自动化编码的个人开发者 |
| **产品定位** | 统一 **Cron 定时**、**一次性延迟**、**事件触发**、**Loop 自修正循环** 与 **混合流水线** 的本地无人值守「调度 · 编排 · 投递」层 |
| **文档版本** | v2.0（合并 v1.0《OpenCode Pulse》与 v0.1《OpenCode Flow》草案，并补充日常痛点、多宿主架构） |
| **许可** | MIT |
| **输入基线** | v1.0 Pulse 方案 · v0.1 Flow 方案 · DSH 生态调研（附录 A） |

---

## 一、背景与问题定义

### 1.1 原生 automations 的能力缺口

OpenCode v2.4 起 `/automation` 内置了 `at` / `every` / `cron` / `MCP event` 四种触发，动作可选 `prompt` / Code Mode 脚本 / `shell`。周边又衍生出 `opencode-plugin-loop`（会话内轮询）、`opencode2-scheduler`（OS 级调度 + 投递）、`agent-steward`（DAG + 质量门禁）、`opencode-cron`（DLQ + 指标）等，各补一块、形态混杂。

核心矛盾是：**调度权与执行体被焊死** —— 一条任务只能选一种 action，无法表达「shell 采集 → LLM 判断 → 条件式通知」这类按步骤性质组合的流水线。

| 维度 | 原生现状 | 缺口 |
| :--- | :--- | :--- |
| 执行体 | 一条任务只能选 `shell` / `code` / `prompt` 之一 | 不能混合编排，shell 产出无法条件式喂给 LLM |
| 调度耦合 | 挂在 OpenCode server 进程 | server 未起即不跑；无 sleep 补跑（catch-up） |
| 会话绑定 | `prompt` 默认回灌原会话 | 会话清空后行为不明，长任务无稳定上下文锚点 |
| 生命周期 | loop 有 7 天 TTL / automation 无明确过期 | 缺「直到条件满足即自毁」语义 |
| 失败处理 | 无重试 / DLQ / 熔断 | 模型超时或网络抖动即丢一个 tick |
| 可观测 | 仅有 `lastOutput` | 无历史、无 trace、无跨任务视图 |
| 通知 | 无 | 结果只能看面板，无法外推 |
| 门禁 | 无 | 跑完即算成功，无法用 `pnpm test` 判真实成功 |
| 权限模型 | shell 审批一次，改 deny 不拦旧任务 | 存量任务成治理盲区 |
| 并发控制 | 无 | 上轮未完下轮即启，易叠加 |
| 模板复用 | 无 | 每次从零描述 Prompt |

### 1.2 个人高频无人值守的 4 类根本痛点

1. **空转成本高与噪音大**：巡检类任务绝大多数时候“无事发生”，每次到点直接唤醒 LLM 既烧 Token，又在会话列表制造大量无效记录。
2. **Loop 缺乏确定性闭环**：传统 loop 插件只做机械的定时重发 Prompt，无法用确定性命令判断“任务是否真正完成”，多轮报错日志累积导致上下文迅速腐烂或死循环。
3. **无人值守稳定性不足**：关窗/关 Desktop 后会话内定时器失效；长任务撞默认超时；并发重叠抢占 Git / 文件锁；Agent 弹出 `question` 使后台任务永久挂死。
4. **工作区污染与结果失联**：后台改代码直接作用于主工作目录，易与手写代码冲突；完成或报错后缺少外部触达渠道。

### 1.3 补充：还有哪些日常问题（本版新增，P16–P30）

上述 15 条（含 1.1 表）覆盖了“能力缺口”，但真正让人放弃使用自研调度器的，往往是一些更琐碎、更日常的坑。逐条纳入设计范围：

| 编号 | 日常问题 | 真实后果 |
| :--- | :--- | :--- |
| **P16** | **通知疲劳**：同一故障每 15 分钟告警一次、凌晨被吵醒、一个渠道洪水 | 最终把通知全部静音，告警彻底失效 |
| **P17** | **静默丢跑无人知晓**：任务本该跑却没跑（守护进程挂了、时间算错） | 最危险的一类失败——你以为是绿的 |
| **P18** | **仓库级资源争用**：多个任务在同一 repo 并行 `pnpm install` / `build` / `format` | `git index.lock` 冲突、`node_modules` 打架、产物互相覆盖 |
| **P19** | **成本黑盒**：不知道哪个任务烧钱、今天花了多少、哪次跑最贵 | 无节制的静默支出 |
| **P20** | **长任务断点重跑**：跑到第 6 步崩了要整体重跑，带副作用的步骤被重复执行 | 重复发消息、重复提 PR、重复清理 |
| **P21** | **一次 429/超时/额度耗尽就整轮失败** | 网络抖动等于任务失败，重试全靠人 |
| **P22** | **失败要先翻日志才知道为什么** | 每天花 10 分钟做“人肉归因” |
| **P23** | **改 token / 改 `.env` / 换机器后旧任务还带老环境** | 静默 401、连到错误环境 |
| **P24** | **任务越积越多、谁在跑谁也说不清**：僵尸 loop、忘关的临时任务 | 面板全是 `active`，不敢删也不知道能不能删 |
| **P25** | **事件驱动靠人盯**：CI 挂了、PR 来了 review、文件改了才需要跑 | 只能靠定时轮询去“撞”事件，白烧 Token |
| **P26** | **任务之间需要串起来**：A 同步完数据 B 才能算 | 只能把两件事塞进一个巨大 Prompt |
| **P27** | **不会写 cron、也不确定何时会触发** | 写错表达式，任务永不执行或每分钟执行 |
| **P28** | **任务定义散落在 UI 点击里**：不可 review、不可迁移、不可 diff | 换机重建、误删无法恢复 |
| **P29** | **日志/DB 无限膨胀**：`runs` 表和大 stdout 把磁盘吃满 | 磁盘告警、SQLite 变慢 |
| **P30** | **自动改出来的代码越跑越偏**：无人 review 的定时重构 | 仓库逐渐失控（drift） |

### 1.4 产品目标与非目标

**核心目标（Goals）**

* **一套模型统一 Cron / once / 事件 / Loop**：Loop 只是「短周期触发 + 确定性验收 + 迭代上限」的一种组合，不再是独立模块。
* **执行体可声明**：pipeline 每步独立选 runner，步骤间传值、条件分支，彻底拆掉「三选一」。
* **零 Token 优先**：能用本地 Shell/HTTP 探针解决的检查绝不唤醒模型。
* **安全可控的无人值守**：硬超时、防重叠、仓库互斥锁、非交互锁定、成本熔断、工作区隔离、显式授权。
* **可闭环的 Loop Engineering**：硬校验自动停机、错误指纹熔断、周期性上下文压缩。
* **失败可见可恢复**：步骤级重试 + 任务级熔断 + 幂等键 + 归因摘要，杜绝静默丢 tick。

**明确非目标（Non-Goals）**

* 不做多用户/团队级权限管理与云端分布式调度。
* 不替代 CI/CD（如 GitHub Actions），只聚焦本地开发环境与个人工作流。
* MVP 不做低代码画布编排器，交互以自然语言工具 + 斜杠命令 + YAML 为主。
* 不引入 Prometheus/外部指标栈（除非确需大盘，Phase 4 再谈）。

---

## 二、竞品能力位图

> 后续每个设计点都必须能对应回下表某行或 1.3 表某条，避免无目标的功能堆砌。

| 方案 | 调度载体 | 它补了一块 | 不采纳 / 局限 | 本方案对应 |
| :--- | :--- | :--- | :--- | :--- |
| 原生 `/automation` | server 进程 | 开箱即用、cron + shell、Desktop 面板 | 执行体割裂、无历史/门禁/通知 | 兼容其语法，作为迁移入口 |
| `opencode-plugin-loop` | 会话内 ticker | 自适应间隔、短周期轮询 | 会话级、关窗即停 | 吸收为 `schedule.strategy = adaptive` |
| `opencode2-scheduler` | systemd/launchd | OS 级调度、sleep 补跑、Telegram 投递 | Windows 未支持 | 吸收为 OS 级调度适配器 + Delivery Router |
| `agent-steward` | OS 调度器 | DAG、质量门禁、矩阵、仪表盘 | 绑定 OS 调度调试重，DAG 对单步过重 | 参考编排模型（**任选** DAG，默认线性） |
| `opencode-cron` | 自带 daemon | DLQ、Prometheus、Burst、Web GUI | 来源权威低、供应链风险 | 只抄概念（DLQ/Burst）不抄代码 |
| `GooDAnDReaDY/dsh-cron` | croner + tasks.json | 单工具收纳 71 字段、Burn Guard、inspector 失败诊断、IF/ELSE、9 渠道投递 | 与 DSH 强绑 | 吸收：**单工具低 Schema 开销**、Burn Guard、`inspectorModel` |
| `cofy-x/dsh-cron` + `dsh-automation` | 触发/执行解耦 | `occurrenceId` + `idempotencyKey` 幂等对账、多进程 Leader 锁 | 组件分散 | 吸收：幂等键 + Leader 锁（内核内建） |
| `Mappedinfo/dsh-cron-scheduler` | 系统 crontab | 关掉 Web 也能跑、会话回填标记 | 依赖系统 crontab 三套维护 | 吸收：headless 运行 + 会话回填 |
| `CaffeineOddity/dsh-cron-loop` | Cron + 固定会话 | 会话自愈（归档重建 / seq-gap 修复）、重启防积压、任务级权限模式 | Loop 语义仍是机械重发 | 吸收：会话自愈 + 重启不补跑 |
| 系统 cron + `opencode run` | 外部 cron/CI | 调度与执行解耦、最易审计 | 无编排/投递/门禁 | 作为兜底对照（`GenericCliDriver`） |

**结论**：现有方案各补一块，无一补全。Pulse 的定位是把它们的长处收敛进**单一内聚内核**，并补上 1.3 里被普遍忽略的 15 条日常问题。

---

## 三、设计原则

1. **执行体可选**：每步按性质选 runner（`shell` / `http` / `llm` / `code` / `builtin`），单步任务零 DAG 负担。
2. **调度可切换**：内嵌 / OS 级双模，不绑死 server 进程；补齐 catch-up 与休眠重算。
3. **结果可投递**：`session` / `desktop` / `webhook`（飞书/TG/Slack）+ 通知治理（去重/聚合/免打扰）。
4. **默认极简**：默认路径一条 YAML 五行；复杂度只在下沉配置时出现。
5. **兼容优先**：v1 能直接表达原 automation / loop 语法，迁移成本为零，再渐进引入 pipeline 概念。
6. **零 Token 优先**：preGate 命中前绝不起模型。
7. **失败可见可恢复**：步骤重试 + 任务熔断 + 幂等键 + DLQ + 归因摘要。
8. **权限显式可审计**：`grants` 声明式，改规则即时生效，堵死「审批一次永久生效」。
9. **单一实例**：同一台机器只允许一个内核进程持锁调度，多宿主只做薄适配（见第八章）。
10. **声明式可版本化**：任务定义落 YAML（可入 Git）、可 diff、可导入导出。

---

## 四、核心设计理念

### 4.1 三元正交：触发 × 执行 × 交付

把所有能力压到三个正交轴上，任何需求都是三轴组合，而不是新增一种“任务类型”：

```
        ┌─────────────── 触发 (When) ───────────────┐
        │ cron / at / interval / adaptive / event / manual │
        └───────────────────┬───────────────────────┘
                            ×
        ┌─────────────── 执行 (What) ───────────────┐
        │ pipeline: shell → http → llm → code …（可条件分支/传值） │
        └───────────────────┬───────────────────────┘
                            ×
        ┌─────────────── 交付 (Then) ───────────────┐
        │ session / desktop / webhook(飞书/TG/Slack) │
        └───────────────────────────────────────────┘
```

### 4.2 降维：Loop 是特例，不是模块

开发期的 `opencode-plugin-loop` 本质就是一个具备以下特征的调度任务：

* **短周期或空闲触发**：`schedule.strategy = interval | adaptive`
* **绑定上下文**：`llm` 步骤的 `session = inherit | named:<name> | reuse`
* **带确定性退出条件**：pipeline 中标记 `gate: true` 的验收步骤返回 `exit 0`
* **强制生命周期上限**：`guard.maxIterations` + 默认 TTL

因此插件**不再拆分“定时模块”和“循环模块”**，所有任务共享同一套存储、锁机制、熔断器与通知路由。`/loop 3m --verify "pnpm test" --max 8 ...` 只是 `pulse_create` 的一段语法糖。

### 4.3 进程边界：单实例守护内核 + 双向薄适配

> **不要把共享内核做成被各宿主 `import` 的进程内库**，而要做成「单实例本地守护内核（Daemon）+ Inbound 入口 + Outbound 驱动」。

原因：同时开着 OpenCode 与 DSH，各自在进程内跑调度器读同一个 SQLite，会立刻遇到**双倍触发**、**锁竞争**、**关一个就断流**。独立守护进程（参考 `cofy-x/dsh-cron` 的 Leader 锁）才能真正做到“一份任务配置，跨宿主统一调度”。同时它天然解决 P17（守护进程存活即可用心跳自证）。

---

## 五、功能模块设计

### 5.0 模块总览

```
opencode-pulse/
├── packages/
│   ├── core/            # 内核：scheduler / pipeline / preGate / verifier / guards / worktree / delivery
│   ├── drivers/         # 出站驱动：opencode / dsh / shell / generic-cli
│   ├── daemon/          # 常驻服务 pulsed：HTTP/IPC 控制面 + 心跳 + 只读仪表盘
│   ├── mcp-server/      # 通用 MCP 入口（一次覆盖 OC / DSH / Claude Code / Cursor）
│   ├── cli/             # pulse list|add|run|logs|daemon install …
│   ├── adapter-oc/      # OpenCode v2 薄壳：/loop、/pulse、当前 sessionId 捕获
│   └── adapter-dsh/     # DSH 薄壳：侧边栏入口 + headless 会话回填
```

内核内部分层：

```
scheduler/     # cron / at / interval / adaptive / event / manual；catch-up；overlap；leader 锁
orchestrator/  # pipeline(DAG) 解析、条件分支、步骤传值、retry/backoff、超时、资源锁
runners/       # shell / http / llm / code / builtin(echo,sleep,assert)
memory/        # SQLite：jobs / runs / steps / grants / budgets / notifications / kv_state
notify/        # session / desktop / webhook；去重、聚合、免打扰、升级、归因摘要
watchers/      # fs watch / git hook / webhook inbound / MCP event
governance/    # 权限审计、预算上限、并发锁、DLQ、retention、脱敏
ui/            # 可选：TUI 列表 + 127.0.0.1 只读仪表盘
```

### 5.1 统一调度引擎（Scheduler）

**触发种类（`trigger.kind`）**

| kind | 语义 | 说明 |
| :--- | :--- | :--- |
| `cron` | 5 段式表达式 + 时区 | 标准批处理 |
| `at` | 绝对时间（ISO 8601）或相对延迟（`+40m`） | 单次执行后自动 `archived`；过期超宽限期标 `missed` 并通知 |
| `interval` | 固定间隔 `intervalSec` | Loop 基础形态 |
| `adaptive` | 空闲感知：目标会话空闲满 N 秒后触发下一轮 | 吸收 `opencode-plugin-loop` |
| `event` | `fs` / `hook` / `webhook` / `mcp` | 见 5.9（解决 P25） |
| `manual` | 仅 `pulse run` / `pulse_run_now` | 调试与应急 |

**防重叠（`overlap`）**

* `skip`（默认）：上一轮未结束则跳过本次并记日志。
* `queue_one`：绑定前台会话的 Loop 专用；会话忙时最多排队 1 次，后续触发合并（coalesce），空闲后注入，绝不打断用户输入。
* `parallel`：仅当任务声明了独立 worktree 时允许。

**资源锁（解决 P18）**

* `lock: { scope: "repo" | "workdir" | "global", wait: 0 }`：同一 repo 上的写操作任务串行化；拿不到锁按 `overlap` 语义跳过并记录 `blocked_by_lock`。
* 全局并发上限 `maxConcurrentJobs`，超出进队列而非直接失败（Burst 语义）。

**幂等与对账（吸收 cofy-x）**

* 每次触发按 `(job_id, scheduled_at)` 生成确定性 `occurrenceId`，`runs` 表以 `idempotency_key` 唯一索引；重复触发/重启重放自动去重（解决 P20 的一半与“丢 tick 后重复”）。

**双模调度**

* **内嵌模式（默认）**：`pulsed` 自身轮询（30~60s 粒度），开发机常开时调试方便、无跨进程开销。
* **OS 级模式**：注册到 `launchd` / `systemd --user` / Windows 计划任务，只负责“保活 `pulsed` 一个进程”；**不把 cron 规则写进系统 crontab**（避免三平台三套解析）。
* **catch-up**：`catchUp: true` 时按策略补跑（仅补最近一次）；默认 **不集中补跑**，休眠唤醒后重算 `next_due_at`；重启后把遗留 `running` 标为 `error`（不伪造成功）。

**心跳（解决 P17）**

* `pulsed` 每 30s 写 `kv_state.heartbeat`；`/pulse status` 与仪表盘展示心跳年龄；超过 3 个周期未更新则在下次启动时推送 `daemon_gap` 告警。
* 任务级 dead-man switch：`expectRunWithin`（如 `cron` 每 15 分钟的任务允许 45 分钟无 run），超时推 `missed_run` 告警。

### 5.2 执行编排（Orchestrator · Pipeline）

**默认线性，需要时才成 DAG**（避免 `agent-steward` 那种“单步也要画图”的重负担）。

* 步骤间传值走**文件系统 + SQLite**，不塞环境变量（规避长度限制与转义）：shell 步骤读 `$PULSE_STEPS_<ID>_STDOUT` 指向的临时文件；`llm` 步骤渲染 Prompt 时做模板替换。
* `when` 条件分支：表达式求值 `steps.collect.exitCode == 0`、`steps.analyze.output.contains('异常')`。
* `dependsOn`：显式声明依赖（线性任务可省略，按数组顺序）。
* `retry: { max, backoff: fixed|exponential, onFail: continue|abort }`。
* 每步独立 `timeoutSec`；超时先 `SIGTERM` 后宽限期 `SIGKILL` 进程组。
* 步骤级 checkpoint：步骤完成即落 `steps` 行（含产物路径），崩溃恢复时可 `resume` 跳过已完成步骤（解决 P20 的另一半）。

**Runner 能力矩阵**

| runner | 用途 | Token | 备注 |
| :--- | :--- | :--- | :--- |
| `shell` | 采集、构建、脚本 | 0 | 有独立超时与进程组强杀 |
| `http` | 探活、Webhook 拉取 | 0 | 断言状态码 / JSONPath |
| `llm` | 判断、修复、汇总 | 有 | 需指定 `session` 与 `model` |
| `code` | Code Mode 确定性脚本 | 0 | 复用宿主 sandbox |
| `builtin` | `echo` / `sleep` / `assert` | 0 | 调试与占位 |

### 5.3 零 Token 前置探针（Pre-Gate & Silent Rule）

在起模型之前先跑本地命令（默认 30s 超时）：

| `triggerOn` | 放行条件 | 典型场景 |
| :--- | :--- | :--- |
| `non_zero` | 命令失败才唤醒 | 构建挂了、健康检查异常 |
| `zero` | 命令成功才唤醒 | 等远程构建就绪后再跑冒烟 |
| `output_changed` | stdout 的 SHA-256 与 `kv_state` 缓存不一致才唤醒 | 巡检：PR 列表/Issue 数无变化就 0 Token |

命中 `output_changed` 时把 diff 片段注入 Prompt，避免模型重复读全量。

**静默降噪**

* Pre-Gate 未命中 → 不建会话、不发通知。
* Agent 判定无需处理并返回 `[PULSE_NOOP]` → 任务记 `noop`，不通知（可被 `delivery.silentOnNoop: false` 覆盖）。

### 5.4 自修正闭环（Loop Engineering 状态机）

每轮迭代固定五段，专治“失控 + 上下文腐烂”：

1. **Checkpoint（可选）**：`git stash` 或临时 commit 引用，`rollbackOnFail` 时回滚。
2. **Execute**：经 Driver 向目标会话发送指令。
3. **Verify（硬验收）**：跑 `gate: true` 的确定性命令（如 `pnpm typecheck && pnpm test`）。
   * `exit 0` → 完成；`stopOnPass` 时停用任务并推成功通知。
   * 非 `0` → 截取尾部关键报错（默认 80 行）进入下一轮。
   * Verifier 自身独立超时（默认 120s），超时视为校验失败。
4. **Error Fingerprint（死循环熔断）**：剥离时间戳、内存地址、行号抖动后哈希；连续 N 轮（默认 3）指纹一致 → `tripped` 并告警。
5. **Context Compaction（防上下文腐烂）**：每 `compactEveryN` 轮（默认 4）用「原始目标 + `git diff --stat` + 最近一次 Verifier 报错」拼一份干净交接 Prompt，开新会话接力并更新 `execution.sessionId`。**该逻辑做在内核层**，不依赖任何宿主的压缩 API，保证跨宿主一致。

### 5.5 运行时隔离与安全护栏

**会话/工作区策略（`session` 值）**

| 值 | 语义 | 对应 | 备注 |
| :--- | :--- | :--- | :--- |
| `new` | 每次开新会话 | 原生 prompt 动作 | 互不污染 |
| `inherit` | 绑当前会话 | plugin-loop | 适合作战期盯盘 |
| `named:<name>` | 持久命名会话 | Pulse 新增 | 清会话不丢锚点（解决会话锚点不稳） |
| `reuse` | 复用指定 `sessionId` | — | 需开启会话自愈：被归档自动重建、损坏自动修复 |
| `worktree` | 基于当前仓库建临时 `git worktree`（`.opencode/worktrees/<job-id>`） | Pulse 新增 | 绝不弄脏主工作区；通过门槛才保留分支/开 PR（解决 P30） |

**无人值守强约束**

* `nonInteractive: true`：后台任务强制拦截 `question` / 人工确认类工具调用，防止永久挂死。
* 任务级硬超时 `timeoutSec`（默认 300s，重任务可 1800s）。
* 最小权限：`allowedTools` 白名单；晨报类任务禁写文件与危险 Shell。
* 模型分层 + 降级链（解决 P21）：`model: { primary, fallback: [...], onRateLimit: backoff }`；429/额度耗尽先指数退避，再切备用模型，最后才记失败。
* 凭据与 env（解决 P23）：任务级 `env` 从集中 `~/.config/opencode/pulse/env.d/*` 注入；文件变更触发内核热重载；日志与通知统一脱敏（命中 `secret`、`token`、`key` 模式即打码）。

### 5.6 成本与失控熔断（Burn Guard）

* `maxDailyTokens`：按任务、按 repo、全局三级日预算；任一级超限自动 `pause` 并通知。
* **成本账本（解决 P19）**：`runs` 记 `tokens_in/tokens_out/cost`，`/pulse cost --by job|repo|day` 出日报；可选每周一自动推“成本周报”。
* `maxConsecutiveFailures`（默认 3）→ `tripped` + 进 DLQ，等人工 `resume`。
* Loop 默认 TTL 24h；`until` 语义（“条件满足即自毁”）由 `stopOnPass` + `expiresAt` 共同表达。
* 僵尸清理（解决 P24）：长时间 `noop` 的任务标 `dormant` 并建议归档；超过 N 天未命中的 Loop 自动归档。

### 5.7 交付与可观测（Delivery & Observability）

* **工作区会话回填**：后台会话天然可见于 Desktop/TUI 列表，按 `[Pulse] <任务名>` 命名归类，点开可回溯完整工具调用。
* **Delivery Router**：`session_only` / `desktop`（Notification Center、`notify-send`、Windows Toast）/ `webhook`（飞书、Telegram、Slack）。
* **通知治理（解决 P16）**：
  * **去重**：同 `job + fingerprint` 在 `dedupeWindow`（默认 60min）内只发一次，转为计数。
  * **聚合**：多任务同类事件按 `digestEvery`（如 30min）合并成一条摘要。
  * **免打扰**：`quietHours`（如 23:00–08:00）内降级为静默，仅 `critical` 穿透。
  * **升级**：同一问题第 3 次出现升级到更强渠道（desktop → webhook）。
  * **ACK**：`critical` 需回执，未确认则重复提醒。
* **失败归因摘要（解决 P22）**：失败后可选让便宜模型（`inspectorModel`）读“失败步骤 + stderr 尾部 + 最近 diff”输出 3 行结论，随通知推送，避免人肉翻日志。
* **可观测**：`/pulse logs` 展示耗时、Pre-Gate 结果、每步退出码、Token、关联 `sessionId`；本地只读仪表盘（`127.0.0.1`）跨工作区聚合（解决 P24 的可视部分）。

### 5.8 数据治理（解决 P29）

* `retention: { history: "30d", artifacts: "7d" }`；超期 `runs`/`steps` 归档到 `archive/*.ndjson.gz` 后删除。
* stdout/stderr 默认截断（保留头 64KB + 尾 64KB），完整内容落 artifacts 文件并受 `artifacts` TTL 约束。
* `PRAGMA auto_vacuum` 或周期 `VACUUM`；`kv_state` 定期清理无用 hash（避免 `output_changed` 老键堆积）。

### 5.9 事件入口（Watchers · 解决 P25）

| watcher | 触发源 | 用法 |
| :--- | :--- | :--- |
| `fs` | 本地文件变更（debounce） | 改 `docs/**` 后跑文档漂移检查 |
| `hook` | `git` hook（post-commit / pre-push） | push 前自动跑 lint+typecheck |
| `webhook` | 入站 HTTP（内核监听 `127.0.0.1` 路径 + token） | CI 失败、PR review 请求直接触发修复任务 |
| `mcp` | MCP 事件（对齐原生 `MCP event`） | 外部工具事件驱动 |

事件类同样受 `overlap` / 资源锁 / 幂等 / 熔断约束——**只是触发源不同，执行链路完全一致**（这是三元正交设计的直接收益）。

### 5.10 任务间依赖（解决 P26）

* `dependsOnJobs: [id]`：A 成功完成后触发 B（只触发一次，仍走幂等键）。
* 反例防护：禁止跨任务环依赖；依赖深度默认上限 3。

### 5.11 配置、模板与可迁移（解决 P27 / P28）

* **YAML 优先**：`~/.config/opencode/pulse/jobs/*.yaml`（或仓库内 `.pulse/jobs/`），可入 Git、可 diff、可 review；`pulse export/import` 一键迁移。
* **模板库**：`templates/` 内置 `daily-report` / `loop-fix-tests` / `health-check` / `dep-bump`；`pulse new --template loop-fix-tests`。
* **Cron 双向**：自然语言 ↔ cron 互转；`pulse explain "1 12 * * *"` 输出含义与**未来 5 次触发时间**（含时区、夏令时校验）；非法表达式创建即报错。
* **dry-run 预演**：`pulse run <id> --dry` 只算时间与渲染 Prompt、不执行副作用步骤（`sideEffect: true` 的步骤跳过）。
* **schema 校验**：创建/更新时强校验（缺 `guard` 必填项直接拒绝）。

### 5.12 权限与治理（grants）

`grants` 显式声明，任务创建/修改时若 grants 有变更须重新审批 —— 从设计上堵住「改 deny 不拦存量任务」：

```yaml
grants:
  shell:
    - command: "git *"        # glob 匹配
      cwd: /repo
    - command: "pnpm test"
  network:
    - host: api.telegram.org
```

* 规则变更加 `rules_version`，内核每次执行前比对任务声明版本与当前生效版本，不一致即拒绝执行并告警（存量任务治理盲区）。
* 供应链约束：生产/自用机一律锁精确版本号，禁用 `^` 与 `@latest`，规避插件 24h 自动热更带来的破坏性变更。

---

## 六、数据模型

### 6.1 任务声明（`PulseJob`）

```ts
type TriggerKind = "cron" | "at" | "interval" | "adaptive" | "event" | "manual";
type RunnerKind = "shell" | "http" | "llm" | "code" | "builtin";
type JobStatus = "active" | "paused" | "tripped" | "dormant" | "completed" | "archived" | "missed";
type SessionMode = "new" | "inherit" | "named" | "reuse" | "worktree";

interface TriggerSpec {
  kind: TriggerKind;
  cron?: string;
  timezone?: string;
  runAt?: string;
  delay?: string;
  intervalSec?: number;
  idleAware?: boolean;
  event?: PulseEventSpec;
  catchUp: boolean;
  overlap: "skip" | "queue_one" | "parallel";
}

interface StepSpec {
  id: string;
  runner: RunnerKind;
  dependsOn?: string[];
  when?: string;
  gate?: boolean;
  sideEffect?: boolean;
  timeoutSec: number;
  retry?: PulseRetrySpec;
  command?: string;
  http?: PulseHttpSpec;
  prompt?: string;
  model?: PulseModelSpec;
  session?: SessionMode;
  allowedTools?: string[];
}

interface GuardSpec {
  maxIterations?: number;
  expiresAt?: string;
  maxConsecutiveFailures: number;
  maxDailyTokens?: number;
  compactEveryN?: number;
  expectRunWithin?: string;
  lock?: PulseLockSpec;
}

interface PulseJob {
  id: string;
  name: string;
  enabled: boolean;
  rulesVersion: number;
  trigger: TriggerSpec;
  preGate?: PulsePreGateSpec;
  pipeline: StepSpec[];
  guard: GuardSpec;
  delivery: PulseDeliverySpec;
  grants: PulseGrantsSpec;
  retention: PulseRetentionSpec;
}
```

### 6.2 存储（单文件 SQLite `~/.config/opencode/pulse.db`，WAL + 进程级文件锁）

```sql
jobs(id, name, spec, enabled, status, rules_version, next_due_at,
     consecutive_failures, iteration, created_at, updated_at)
runs(id, job_id, occurrence_id, idempotency_key UNIQUE, trigger_kind,
     started_at, finished_at, status, tokens_in, tokens_out, cost, summary)
steps(run_id, step_id, runner, status, exit_code, stdout_ref, stderr_ref,
      tokens, duration_ms, error_fingerprint)
grants(job_id, type, pattern, cwd, approved_at, rules_version)
budgets(scope, scope_key, day, tokens, cost)
notifications(id, job_id, run_id, channel, kind, fingerprint, sent_at, ack_at)
kv_state(key, value, updated_at)          -- preGate hash / heartbeat / 运行时状态
```

历史、Token、失败率一条 SQL 即可查出，除非确需大盘否则不引入 Prometheus。

---

## 七、交互设计

### 7.1 斜杠命令（零 LLM 往返，毫秒级）

```
/loop 3m --verify "pnpm test" --max 8 --model cheap 修复剩余的类型与单测报错
/pulse status                       # 表格：ID/模式/状态/下次执行/今日 Token
/pulse pause|resume|stop|run <id>
/pulse logs <id> [limit]
/pulse cost [--by job|repo|day]
/pulse explain "1 12 * * *"         # 含义 + 未来 5 次触发
/pulse doctor                       # 心跳、锁、DB 体积、失效 grants、僵尸任务自检
```

### 7.2 Agent 工具集（自然语言编排）

工具数量刻意收敛到 **5 个**（对齐 dsh-cron「单工具省 Schema 开销」的经验，避免 71 字段塞满上下文）：

| 工具 | 说明 |
| :--- | :--- |
| `pulse_create` | 由自然语言创建/更新任务，自动补默认护栏并校验 cron |
| `pulse_list` | 列任务与健康状态（含 `tripped`/`dormant` 建议） |
| `pulse_control` | `pause / resume / run / stop / dry-run` 合一 |
| `pulse_logs` | 运行历史与报错摘要（供 Agent 自行诊断） |
| `pulse_doctor` | 环境/心跳/授权/预算自检 |

配套轻量内置 Skill 提示词，引导 Agent 建任务前主动做降本防呆：是否需要 `preGate`、是否指定便宜模型、是否要 `worktree`、是否设 `quietHours`。

### 7.3 CLI

`pulse list|add|run|logs|cost|doctor|export|import|daemon install|daemon status`；脱离任何 AI 界面也能应急启停。

---

## 八、多宿主架构（Inbound / Core / Outbound）

### 8.1 三层切分

```
Inbound  Adapters   →   Core (pulsed)   →   Outbound Drivers
MCP Server              SQLite              OpenCodeDriver
CLI                     Scheduler           DshDriver
adapter-oc (/loop)      PreGate             ShellDriver
adapter-dsh             Verifier            GenericCliDriver
Webhook inbound         Guards/Delivery
```

内核暴露本地 Unix Socket / Named Pipe 或 `127.0.0.1` HTTP JSON-RPC；所有 Inbound 都是薄壳。

| 出口形态 | 覆盖宿主 | 职责 | 成本 |
| :--- | :--- | :--- | :--- |
| MCP Server | OC / DSH / Claude Code / Cursor / WorkBuddy | 5 个精简工具，一次开发全生态通用 | 极低 |
| CLI | 终端、脚本、系统 | 应急启停、迁移导入 | 极低 |
| OpenCode Thin Plugin | OpenCode v2 | 注册 `/loop`、`/pulse`，捕获当前 `sessionId` / `cwd` | 低 |
| DSH Thin Plugin | DeepSeek Harness | 侧边栏入口 + headless 会话回填 | 低 |

### 8.2 Outbound Driver 协议

```ts
interface RunnerCapabilities {
  supportsSessionReuse: boolean;
  supportsBusyCheck: boolean;
  supportsTokenUsage: boolean;
  supportsNonInteractive: boolean;
}

interface RunnerDriver {
  readonly id: string; // "opencode" | "dsh" | "claude-cli" | "shell"
  readonly capabilities: RunnerCapabilities;
  isSessionBusy?(sessionId: string): Promise<boolean>;
  execute(req: RunRequest, signal: AbortSignal): Promise<RunResult>;
}
```

* **`OpenCodeDriver`**：直连 `@opencode/client`，支持 `sessionReuse`、`busyCheck`、权限收口、会话列表可见；服务未启动按配置重试或降级 `opencode run`。
* **`DshDriver`**：全新隔离走 `dsh --profile headless` + `DSH_PERMISSION_MODE` + 回填标记；续聊走固定 UUID `resume` + 损坏自愈。
* **`ShellDriver`**：纯本地、0 Token。
* **`GenericCliDriver`**：命令行模板适配（`claude -p --resume`、Codex CLI、系统 cron 兜底）。

### 8.3 跨宿主三个坑

1. **不要落进“最小公分母陷阱”**：用 `RunnerCapabilities` 声明能力，强宿主启用 `queue_one` / `idleAware` / 精准 Token 熔断；弱宿主自动降级（估算 Token、文件锁防重叠）。
2. **上下文压缩归内核**：不依赖宿主内部 API，行为在 OC / DSH / Claude 上 100% 一致。
3. **守护进程保持极简**：系统层只保活 `pulsed` 一个进程，不往系统 crontab 写规则。

---

## 九、异常与边界处理

| 场景 | 处理策略 |
| :--- | :--- |
| 宿主机休眠/关机恢复 | 重算 `next_due_at`，默认不补跑；`once` 过期超宽限期（1h）标 `missed` 并通知 |
| OpenCode 服务未启动 | 记 `service_unavailable`（不计入连续失败），下一心跳重试；可降级 CLI |
| 绑定会话正忙 | `queue_one` 挂起，空闲满 10s 后注入，不打断输入 |
| 会话被归档 / 损坏 | 自动重建 / 修复（`seq-gap`、`corrupt`），失败则 `fresh` 接力 |
| Worktree 创建/合并冲突 | 仓库 dirty 或分支已存在 → 中止、保留现场、推桌面告警 |
| Verifier 卡死 | 独立 120s 超时，强杀进程组，计失败 |
| 同 repo 并发 | 资源锁阻塞 → `blocked_by_lock`，按 `overlap` 跳过或排队 |
| 模型 429 / 额度耗尽 | 指数退避 → 备用模型 → 才记失败（不计入熔断的“卡死”类） |
| 守护进程崩溃 | 重启后 `running` → `error`；心跳缺口 > 3 周期推 `daemon_gap` |
| DB 锁竞争 | WAL + 进程级文件锁 + 单实例 Leader 锁；失败重试 3 次后报错 |
| 通知风暴 | 去重窗口 + 聚合 + 免打扰 + 升级 |
| 磁盘将满 | 触发 retention 强制归档 + `warn` 通知 |

---

## 十、问题 → 能力映射（覆盖度自检）

| 问题 | 对应能力 | 章节 |
| :--- | :--- | :--- |
| 执行体三选一 | pipeline + runner 矩阵 | 5.2 |
| 调度绑死 server / 无补跑 | 双模调度 + catch-up | 5.1 |
| 关窗即停 | 守护进程 + Leader 锁 | 4.3 / 5.1 |
| 会话锚点不稳 | `named:` / `reuse` + 会话自愈 | 5.5 |
| 无生命周期自毁 | `stopOnPass` + `expiresAt` + `dormant` | 5.4 / 5.6 |
| 无重试/DLQ/熔断 | 步骤 retry + 任务熔断 + DLQ | 5.2 / 5.6 |
| 只有 lastOutput | runs/steps 历史 + 仪表盘 | 5.7 |
| 无通知 | Delivery Router | 5.7 |
| 无质量门禁 | `gate: true` 硬验收 | 5.4 |
| 改 deny 不拦存量 | grants + `rules_version` | 5.12 |
| 无并发控制 | 资源锁 + 全局并发上限 | 5.1 |
| 无模板复用 | 模板库 + YAML | 5.11 |
| 空转烧 Token | Pre-Gate + NOOP + 静默 | 5.3 |
| 上下文腐烂 | 内核层压缩接力 | 5.4 |
| 工作区污染 | worktree 隔离 + 门槛合回 | 5.5 |
| **P16 通知疲劳** | 去重/聚合/免打扰/升级/ACK | 5.7 |
| **P17 静默丢跑** | 心跳 + dead-man switch | 5.1 |
| **P18 仓库争用** | 仓库级互斥锁 | 5.1 |
| **P19 成本黑盒** | 成本账本 + `/pulse cost` | 5.6 |
| **P20 断点重跑** | 幂等键 + 步骤 checkpoint | 5.1 / 5.2 |
| **P21 429/超时** | 模型降级链 + 退避 | 5.5 |
| **P22 失败翻日志** | inspector 归因摘要 | 5.7 |
| **P23 环境漂移** | env.d 集中注入 + 热重载 + 脱敏 | 5.5 |
| **P24 僵尸任务** | `dormant` 建议 + 仪表盘 | 5.6 / 5.7 |
| **P25 事件靠人盯** | fs / hook / webhook / mcp watcher | 5.9 |
| **P26 任务串联** | `dependsOnJobs` | 5.10 |
| **P27 cron 不会写** | 互转 + 预览 + dry-run | 5.11 |
| **P28 不可 review/迁移** | YAML + Git + export/import | 5.11 |
| **P29 DB 膨胀** | retention + 截断 + vacuum | 5.8 |
| **P30 代码越跑越偏** | worktree + 通过才合回 | 5.5 |

---

## 十一、落地路线

### Phase 1：MVP 最小闭环（1–2 天）

* **交付**：`core` + `daemon` + `adapter-oc`（或纯 MCP），`cron` / `at` / `interval` 三触发，`shell` / `llm` 两 runner。
* **能力**：SQLite（jobs/runs/steps/kv_state）、`@opencode/client` 通道、Pre-Gate 三模式、`gate` 硬验收、`maxIterations` + TTL、`/loop` 与 `/pulse` 命令、5 个 Agent 工具、桌面通知、幂等键。
* **兼容**：可直接表达原 automation / loop 语法，迁移成本为零。
* **验收**：`/loop 2m --verify "pnpm test" --max 5` 完整跑通“修错→测过→停机→通知”；巡检任务无变更时 0 Token。

### Phase 2：可靠性与隔离（1–2 天）

* **交付**：OS 级守护安装器（`launchd` / `systemd --user` / Windows 计划任务）+ worktree 引擎。
* **能力**：Leader 锁、仓库资源锁、休眠重算与重启不补跑、`nonInteractive` 拦截、硬超时强杀、心跳与 `daemon_gap`、会话自愈。
* **验收**：关闭所有终端与 OpenCode 窗口后，定时保洁任务仍能在独立分支按时完成且主工作区干净；同 repo 两任务不冲突。

### Phase 3：编排与事件（3–5 天）

* **交付**：pipeline 条件分支 + 步骤传值 + retry/backoff + 步骤 checkpoint；`adaptive` 日程；watchers（fs / hook / webhook / mcp）；grants 显式化与 `rules_version`。
* **验收**：一条任务完成「shell 采集 → LLM 判断 → 条件通知」；CI 失败 webhook 能直接触发修复 Loop。

### Phase 4：治理与降本（按需）

* **交付**：Burn Guard 三级预算 + 成本日报、Error Fingerprint、`compactEveryN` 接力、Delivery 治理（去重/聚合/免打扰/ACK）、inspector 归因、DLQ、retention、本地只读仪表盘、`dependsOnJobs`。
* **验收**：死循环第 3 轮精准熔断；长 Loop 跑满 8 轮上下文体积平稳；连续告警 1 小时内只收到 1 条 + 计数。

### Phase 5：多宿主扩散（按需）

* **交付**：`mcp-server`、`cli`、`adapter-dsh`、`GenericCliDriver`。
* **验收**：同一份任务配置在 OpenCode 与 DSH 上共享队列与熔断，不出现双触发。

---

## 十二、风险与取舍

| 风险 | 说明 | 应对 |
| :--- | :--- | :--- |
| 调度器双开 | Pulse 与原生 automations 抢同一份活 | 启用 Pulse 时设 `"automations": false`；`pulse doctor` 检测并提示 |
| DSL 过度设计 | 一上来搞复杂 schema 会卡在解析器 | Phase 1 只做兼容层 + 线性 pipeline，DAG 渐进引入 |
| OS 调度跨平台 | systemd / launchd / 计划任务差异大 | 先内嵌跑通，OS 适配器后置且只负责保活 |
| 供应链 | 自动热更引入破坏性改动 | 锁精确版本 + 内部镜像校验 |
| 复用现成插件 | agent-steward 绑定重、opencode-cron 权威低 | 抄概念不抄代码，内核自研 |
| 通知反而成噪音 | 治理不当等于没通知 | 默认静默 + 去重窗口 + 免打扰，只让 `critical` 穿透 |
| 单实例成为单点 | `pulsed` 挂了全停 | 心跳自检 + OS 保活 + 重启不补跑（安全侧偏保守） |

---

## 附录 A：DSH 生态调研（多宿主可行性）

| 插件 | 核心定位 | 机制 | 借鉴点 |
| :--- | :--- | :--- | :--- |
| `GooDAnDReaDY/dsh-cron` | 全功能自动化中枢 | crestor 调度 + 原子写 `tasks.json` + 多运行时 | 单工具收口 71 字段；引导式建任务；Token/Cost Burn Guard；`inspectorModel`；IF/ELSE；9 渠道投递 |
| `cofy-x/dsh-cron` + `dsh-automation` | 高可靠分层标杆 | 触发与执行彻底解耦 | `occurrenceId` + `idempotencyKey` 对账；多进程 Leader 锁 |
| `Mappedinfo/dsh-cron-scheduler` | 系统级 crontab 离线执行 | crontab → wrapper → `dsh --profile headless` | 关 Web 也能跑；`[dsh-cron:task=]` 会话回填 |
| `CaffeineOddity/dsh-cron-loop` | 固定会话复用与自愈 | Cron + 固定 UUID `resume` | 会话自愈；重启防积压；任务级权限模式 |
| `dsh-cron-panel` / `dsh-smart-reminder` / `dsh-message-gateway` | 生态拆分组件 | UI 面板 / 提醒 / 消息网关 | UI 与推送网关独立，不硬编码进调度器 |

**结论**：复杂部分（Cron 解析、防重叠、休眠重算、Pre-Gate、Verifier、指纹熔断、Worktree、预算、投递）90% 与宿主无关，因此「单内核 + 双向薄适配」可行，且比写两套插件更省维护成本。

---

*OpenCode Pulse · 统一设计方案 v2.0 · 面向个人自用的 OpenCode v2 调度编排插件 · 内容基于原生 automations、周边插件与 DSH 生态能力分析整理而成*
