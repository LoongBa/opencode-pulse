# 产品设计方案：OpenCode Pulse（自用定时与自修正循环插件）

> **已被取代**：本文为历史版本，最新总纲见 `OpenCode-Pulse-产品设计方案-v3.1.md`。

| 文档属性 | 内容 |
| :--- | :--- |
| **产品名称** | OpenCode Pulse（`opencode-pulse`） |
| **适用平台** | OpenCode v2（Desktop / TUI / 共享本地服务） |
| **目标用户** | 重度依赖 OpenCode 进行日常开发、巡检与自动化编码的个人开发者 |
| **产品定位** | 统一 **Cron 定时任务**、**一次性延迟跟进** 与 **Loop 自修正循环** 的本地无人值守调度插件 |
| **文档版本** | v1.0（MVP 及演进规划） |

---

## 一、背景与问题定义

OpenCode v2 原生内置了 Automations，社区也有 `opencode-tasks`、`opencode-loop` 等插件，但在个人高频无人值守场景下仍存在 4 类核心痛点：

1. **空转成本高与噪音大**：巡检类任务绝大多数时候“无事发生”，每次到点直接唤醒 LLM 既消耗 Token，又在会话列表中制造大量无效记录。
2. **Loop 缺乏确定性闭环**：传统 `opencode-plugin-loop` 类方案只做机械的定时重发 Prompt，无法用确定性命令判断“任务是否真正完成”，且多轮报错日志不断累积，导致上下文迅速腐烂或陷入死循环。
3. **无人值守稳定性不足**：关闭终端/Desktop 后会话内定时器失效；长任务易撞默认超时；并发重叠触发可能抢占 Git 锁或文件锁；Agent 弹出交互确认（`question`）会导致后台任务永久挂死。
4. **工作区污染与结果失联**：后台改代码直接作用于主工作目录容易与手写代码冲突；任务执行完成或报错后缺少外部触达渠道，用户无法及时感知。

### 产品目标与非目标

* **核心目标（Goals）**
  * **一套模型统一 Cron 与 Loop**：用单一任务抽象覆盖定时批处理、一次性延迟任务与开发期自修正循环。
  * **零 Token 优先**：能用本地 Shell/HTTP 探针解决的检查绝不唤醒模型。
  * **安全可控的无人值守**：具备硬超时、防重叠、非交互锁定、成本熔断与工作区隔离能力。
  * **可闭环的 Loop Engineering**：支持硬校验自动停机、错误指纹熔断与周期性上下文压缩。
* **明确非目标（Non-Goals）**
  * 不做多用户/团队级权限管理与云端分布式调度。
  * 不替代 CI/CD（如 GitHub Actions），仅聚焦本地开发环境与个人工作流增强。
  * MVP 阶段不做复杂的前端低代码编排器，交互以自然语言工具与斜杠命令为主。

---

## 二、核心设计理念

**将 Loop 降维为一种特殊的定时任务。**
本质上，开发期的 `opencode-plugin-loop` 只是具备以下特征的调度任务：
* **短周期或空闲触发**（`interval` / `idleAware`）
* **绑定上下文**（复用当前会话或独立 `git worktree`）
* **带确定性退出条件**（Verifier 返回 `exit 0` 或特定退出标记）
* **强制生命周期上限**（最大轮数 `maxIterations` + 默认 TTL 过期时间）

基于这一抽象，插件不再拆分“定时模块”和“循环模块”，所有任务共享同一套存储、锁机制、熔断器与通知路由。

---

## 三、核心使用场景与功能映射

| 场景编号 | 场景名称 | 典型用例 | 触发模式 | 会话与隔离策略 | 核心依赖能力 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **S1** | **开发期自修正循环** | 大重构后循环「修报错 → 跑 `pnpm test`」，直到全绿 | `loop`（间隔或空闲触发） | `reuse`（复用当前会话 + 定期压缩） | Verifier 硬验收、错误指纹熔断、上下文接力 |
| **S2** | **零成本状态巡检** | 每 15 分钟检查线上健康接口、PR 状态或 Issue 变更 | `cron` / `loop` | `fresh`（仅命中时新建） | Pre-Gate 本地探针、输出哈希比对、静默规则 |
| **S3** | **周期性代码库保洁** | 每天 07:00 检查文档漂移、每周升级小版本依赖 | `cron` | `worktree`（独立 Git 工作树） | Git Worktree 隔离、非交互模式、通过测试才提分支/PR |
| **S4** | **定时信息简报** | 每天早上汇总昨日 Commits、Open PR 与失败 CI | `cron` | `fresh`（只读权限） | 工具权限收口、便宜模型路由、外部通知推送 |
| **S5** | **一次性延迟跟进** | 40 分钟后检查镜像构建是否完成，完成后跑冒烟测试 | `once` | `reuse` 或 `fresh` | 定时单次执行、执行完毕自动归档 |

---

## 四、核心功能模块设计

### 4.1 统一调度引擎（Scheduler Engine）
* **三种触发模式**：
  * `cron`：标准 5 段式 Cron 表达式（支持时区）。
  * `once`：支持绝对时间（ISO 8601）或相对延迟（如 `+40m`），执行后自动标记为 `archived`。
  * `loop`：固定间隔（`intervalSec`）或空闲感知（`idleAware`，目标会话空闲满 N 秒后触发下一轮）。
* **防重叠与队列控制（Overlap Policy）**：
  * `skip`（默认）：上一次执行尚未结束时，直接跳过本次触发并记录日志。
  * `queue_one`：适用于绑定前台会话的 Loop；若会话正忙，最多排队 1 次，后续重复触发合并（coalesce），等会话空闲后注入。
* **离线守护与重启恢复**：
  * 提供一键安装命令，将极简调度器注册至 `launchd`（macOS）或 `systemd --user`（Linux），按 30~60 秒粒度轮询到期任务，脱离终端与 Desktop 稳定运行。
  * 宿主机休眠或重启后，直接重算下次触发时间，**不集中补跑**休眠期间错过的历史任务。

### 4.2 零 Token 前置探针（Pre-Gate & Silent Rule）
* **前置门控（Pre-Gate）**：在调用 LLM 之前先执行本地 Shell 命令（默认 30 秒超时）。支持三种放行条件：
  * `non_zero`：命令失败（如构建挂了、健康检查异常）才唤醒 Agent。
  * `zero`：命令成功（如等待某个远程构建就绪）才唤醒 Agent。
  * `output_changed`：对标准输出做 SHA-256 哈希，与上次缓存在 `kv_state` 中的哈希比对，仅在内容变化时唤醒 Agent，并将 diff 片段注入 Prompt。
* **静默降噪（Silent Rule）**：当 Pre-Gate 未命中，或 Agent 判定无需处理并返回约定标记 `[PULSE_NOOP]` 时，不发送桌面/IM 通知，避免打扰。

### 4.3 自修正闭环引擎（Loop Engineering）
专为解决 `opencode-plugin-loop` 类插件的失控与退化问题，按固定状态机执行每轮迭代：

1. **Checkpoint（可选）**：每轮修改前记录当前工作区快照（轻量 `git stash` 或临时 commit 引用）。
2. **Execute**：通过 `@opencode/client` 向目标会话发送指令，驱动 Agent 执行修改。
3. **Verify（硬验收）**：执行预设的确定性校验命令（如 `pnpm typecheck && pnpm test`）。
   * 返回 `exit 0`：判定任务完成，若开启 `stopOnPass`，自动停用该 Loop 并发送成功通知。
   * 返回非 `0`：截取 stderr/stdout 尾部关键报错（如最后 80 行），准备进入下一轮。
4. **Error Fingerprint（死循环熔断）**：对报错文本剥离时间戳、内存地址与行号抖动后生成指纹。若连续 N 轮（默认 3 轮）指纹完全一致，判定模型卡死，立即暂停任务并弹窗告警。
5. **Context Compaction（防上下文腐烂）**：每隔 `compactEveryN` 轮（默认 4 轮），自动提取「原始目标 + 当前 `git diff --stat` + 最近一次 Verifier 报错」，创建干净的新会话接力，并将任务绑定更新为新 `sessionId`。

### 4.4 运行时隔离与安全护栏（Isolation & Burn Guard）
* **三种工作区与会话策略**：
  * `fresh`：每次运行新建独立会话，互不污染。
  * `reuse`：复用指定 `sessionId`，适合持续对话与盯盘。
  * `worktree`：基于当前仓库自动创建临时 `git worktree`（目录如 `.opencode/worktrees/<job-id>`），写操作类后台任务在隔离分支中完成，绝不弄脏主工作区；验证通过后保留分支或自动发起 PR。
* **无人值守强约束**：
  * **非交互锁（`nonInteractive: true`）**：后台任务强制拦截 `question` / 人工确认类工具调用，防止进程无限挂起。
  * **任务级硬超时**：按任务独立配置 `timeoutSec`（默认 300s，重任务可设 1800s），超时先发取消信号，宽限期后强杀子进程。
  * **最小权限与模型分层**：支持按任务配置 `allowedTools`（如晨报类任务禁用文件写与危险 Shell）及独立 `model`（巡检/摘要走低成本快模型，编码走主力模型）。
* **成本与失控熔断（Burn Guard）**：
  * **单任务日 Token 上限（`maxDailyTokens`）**：每次运行累加实际 Token 消耗，超限自动 `pause`。
  * **连续失败熔断（`maxConsecutiveFailures`）**：连续执行异常（超时、API 报错、校验卡死）达阈值自动 `pause`。
  * **默认过期时间（TTL）**：所有 `loop` 任务强制设置默认过期时间（如 24 小时），防止忘记关闭导致长期空转。

### 4.5 结果路由与可观测性（Delivery & Observability）
* **工作区会话回填**：通过 `@opencode/client` 发起的后台会话天然可见于 OpenCode Desktop/TUI 会话列表，支持按 `[Pulse] <任务名>` 命名规范归类，点击即可回溯完整工具调用与思考过程。
* **多渠道通知路由（Delivery Router）**：
  * `session_only`：仅写入会话记录。
  * `desktop`：调用系统原生通知（macOS Notification Center / Linux `notify-send`）。
  * `webhook`：支持将精简摘要（任务名、状态、耗时、Token 消耗、关键结论）推送至飞书、Telegram 或 Slack。

---

## 五、交互设计

### 5.1 快捷斜杠命令（面向高频手动控制）
所有状态查询类命令采用**零 LLM 往返**（直接返回插件合成通知），确保毫秒级响应：

* **快速启动自修正 Loop**：
  `/loop 3m --verify "pnpm test" --max 8 修复剩余的类型与单测报错`
* **查看任务面板**：
  `/pulse status` —— 输出表格：任务 ID、模式、状态（Running / Paused / Guard-Tripped）、下次执行时间、今日 Token 消耗。
* **启停与手动触发**：
  `/pulse pause <id>` | `/pulse resume <id>` | `/pulse run <id>` | `/pulse stop <id>`
* **查看最近执行记录**：
  `/pulse logs <id> [limit]` —— 展示最近 N 次的耗时、Pre-Gate 结果、Verifier 退出码及关联 `sessionId`。

### 5.2 Agent 工具集（面向自然语言编排）
向 OpenCode Agent 暴露 5 个结构化工具，并配套一段轻量内置 Skill 提示词，引导 Agent 在创建任务前主动帮用户做降本防呆（例如询问是否需要加 `preGate`、是否指定便宜模型、是否需要 `worktree` 隔离）：

| 工具名称 | 功能说明 |
| :--- | :--- |
| `pulse_create` | 根据自然语言需求创建 `cron` / `once` / `loop` 任务，自动校验 Cron 表达式与必填护栏 |
| `pulse_list` | 列出当前工作区或全局的任务配置与健康状态 |
| `pulse_update` | 修改触发频率、Prompt、熔断阈值或启停状态 |
| `pulse_run_now` | 立即异步触发一次试运行（Dry-run / Test-run） |
| `pulse_logs` | 读取某任务的执行历史与报错摘要，方便让 Agent 诊断失败原因 |

---

## 六、数据模型与技术架构

### 6.1 核心任务配置 Schema（`PulseJob`）

```ts
type JobMode = "cron" | "once" | "loop";
type JobStatus = "active" | "paused" | "completed" | "archived" | "tripped";

interface PulseJob {
  id: string;
  name: string;
  mode: JobMode;
  status: JobStatus;

  trigger: {
    cron?: string;                       // mode = "cron"
    runAt?: string;                      // mode = "once" (ISO 8601)
    intervalSec?: number;                // mode = "loop"
    idleAware?: boolean;                 // 等待绑定会话空闲后触发
    overlapPolicy: "skip" | "queue_one";
  };

  preGate?: {
    command: string;
    triggerOn: "non_zero" | "zero" | "output_changed";
    timeoutSec?: number;                 // 默认 30
  };

  execution: {
    workdir: string;
    sessionStrategy: "fresh" | "reuse" | "worktree";
    sessionId?: string;
    agent?: string;
    model?: string;
    prompt: string;
    timeoutSec: number;                  // 默认 300
    nonInteractive: true;
    allowedTools?: string[];
  };

  verifier?: {
    command: string;
    stopOnPass: boolean;
    rollbackOnFail?: boolean;
    injectOutputOnFail: boolean;
    tailLines?: number;                  // 默认 80
  };

  guard: {
    maxIterations?: number;              // Loop 默认 10
    expiresAt?: string;                  // Loop 默认创建后 +24h
    maxConsecutiveFailures: number;      // 默认 3
    maxDailyTokens?: number;             // 可选日预算熔断
    compactEveryN?: number;              // Loop 默认 4
  };

  delivery: {
    silentOnNoop: boolean;
    channels: Array<"session_only" | "desktop" | "webhook">;
    webhookUrl?: string;
  };
}
```

### 6.2 技术栈与存储设计
* **运行环境**：TypeScript + Bun（与 OpenCode v2 插件生态原生契合，零额外运行时依赖）。
* **核心通信**：通过 `@opencode/client` 直连本机 OpenCode 共享服务，复用会话状态与工具链，不重复冷启动 CLI。
* **本地持久化**：单文件 SQLite（`~/.config/opencode/pulse.db`，开启 `WAL` 模式 + 进程级文件锁），包含 3 张核心表：
  1. `jobs`：任务定义、当前状态、下次触发时间戳（`next_run_at`）、连续失败计数、当前迭代次数。
  2. `runs`：每次执行的审计流水（`run_id`、`job_id`、`session_id`、起止时间、`pre_gate_status`、`verifier_exit_code`、`error_fingerprint`、`tokens_used`、结果摘要）。
  3. `kv_state`：轻量键值表，存储 `preGate` 上次输出哈希、当日各任务 Token 聚合值等运行时状态。

---

## 七、异常与边界场景处理

| 异常场景 | 预期处理策略 |
| :--- | :--- |
| **宿主机休眠/关机后恢复** | 守护进程唤醒后检测到多个已过期的 `next_run_at`，仅按当前时间重算下一次触发点，不补跑历史欠账；`once` 任务若过期超过宽限期（如 1 小时）标记为 `missed` 并发通知。 |
| **OpenCode 本地服务未启动** | 守护进程检测到 `@opencode/client` 连接失败时，记录为 `service_unavailable`（不计入模型连续失败熔断），等待下一个心跳周期重试。 |
| **绑定会话正在前台对话（Busy）** | 若 `overlapPolicy = "queue_one"`，将本次触发挂起，监听到会话空闲满 10 秒后再注入，绝不打断用户当前输入。 |
| **Worktree 合并/创建冲突** | 若目标分支已存在或仓库处于 dirty 状态无法创建 worktree，直接中止本次执行、保留现场并推送桌面告警。 |
| **Verifier 自身卡死** | Verifier 拥有独立超时（默认 120s），超时强杀进程组，视为校验失败并计入 `maxConsecutiveFailures`。 |

---

## 八、分阶段实施路线图（Roadmap）

### Phase 1：MVP 核心闭环（预计 1~2 天）
* **交付物**：本地插件包（`.opencode/plugins/pulse/`），支持 `cron` / `once` / `loop` 三种模式。
* **核心能力**：SQLite 存储、`@opencode/client` 执行通道、`preGate` 零 Token 探针、`verifier` 自动停机、`maxIterations` + TTL 保护、`/loop` 与 `/pulse` 斜杠命令、Agent 5 件套工具、系统桌面通知。
* **验收标准**：能用 `/loop 2m --verify "pnpm test" --max 5` 自动完成一轮“修错→测过→自动停机→弹窗通知”；巡检任务在无变更时消耗 0 Token。

### Phase 2：离线守护与工作区隔离（预计 1 天）
* **交付物**：`bunx opencode-pulse --install` 守护进程安装器 + `worktree` 隔离引擎。
* **核心能力**：`launchd` / `systemd` 后台常驻、进程锁防并发踩踏、休眠重算逻辑、`nonInteractive` 强拦截、硬超时强杀、独立 `git worktree` 创建与清理。
* **验收标准**：关闭所有终端和 OpenCode 窗口后，定时保洁任务仍能在独立分支按时完成并保持主工作区完全干净。

### Phase 3：降本熔断与深度可观测（按需演进）
* **交付物**：Burn Guard 熔断器 + 上下文自动压缩 + 外部 Webhook 路由。
* **核心能力**：单任务日 Token 预算统计与自动熔断、Error Fingerprint 死循环识别、`compactEveryN` 跨会话无损接力、飞书/Telegram Webhook 推送、本地只读状态页（`127.0.0.1`）。
* **验收标准**：模拟死循环报错在第 3 轮精准熔断暂停；长 Loop 跑满 8 轮上下文体积保持平稳可控。

---

## 附录 A：多宿主（DSH 生态）调研与多出口架构评估

> 目标：评估将来在 OpenCode 之外支持更多 AI 工具（当前以 OC 为主）的可行性。

### A.1 DSH（DeepSeek Harness）生态的同类定时 / 循环插件

DSH 社区在定时任务与自动化方向已经演化出几条非常清晰的技术路线，各自解决了不同层面的工程问题：

| 插件 | 核心定位 | 调度与执行机制 | 最值得借鉴的设计亮点 |
| :--- | :--- | :--- | :--- |
| **`GooDAnDReaDY/dsh-cron`** | **全功能自动化中枢** | 内置 `croner` 调度 + 原子写 `tasks.json` + 多运行时（Agent / Shell / Node / Python / HTTP / SSH / Docker / Swarm） | 1. **统一单工具 `cron`**：把原先占 ~2.3k token 上下文的 71 个字段收口为单个 `cron` 工具，大幅降低 LLM Schema 开销。<br>2. **“Create with DSH”引导式建任务**：先澄清是否需要 LLM、选便宜模型、是否开静默规则。<br>3. **Token & Cost Burn Guard** 自动熔断 + 失败诊断模型（`inspectorModel`） + 条件分支（IF/ELSE） + 9 渠道 Delivery Router + 外部 REST API。 |
| **`cofy-x/dsh-cron` + `cofy-x/dsh-automation`** | **高可靠分层架构标杆** | **触发与执行彻底解耦**：`dsh-cron` 只是日历触发适配器，从不亲自跑 Agent；所有队列、并发、重试、崩溃恢复由 `dsh-automation` 统一托管 | 1. **幂等与对账（Durable Reconciliation）**：每次触发生成确定性 `occurrenceId` 与 `idempotencyKey`，避免重复执行。<br>2. **多进程 Leader 锁**：同一 Harness home 下只有持锁进程负责触发，其余进程自动退化为管理面代理，持锁者退出后可接管。 |
| **`Mappedinfo/dsh-cron-scheduler`** | **系统级 Crontab 离线执行** | 系统 `crontab` → Wrapper（注入 `DSH_PERMISSION_MODE` 沙箱）→ `dsh --profile headless` | 1. **关掉 Web 也能跑**：完全脱离宿主前端进程。<br>2. **会话回填**：首条消息打 `[dsh-cron:task=]` 标记，Web 端监听器自动把 headless 跑出的结果会话 attach 回对应工作区。<br>3. 零配置自动解析 `dsh` 路径并生成 shim。 |
| **`CaffeineOddity/dsh-cron-loop`** | **固定会话复用与自愈** | 5 段 Cron 绑定固定会话 UUID，每次 `resume` 复用 | 1. **会话自愈**：绑定会话被归档自动重建、出现 `corrupt/seq-gap` 损坏自动修复。<br>2. **重启防积压**：重启后把遗留 `running` 标为 `error`，仅重算下次时间不补跑历史欠账。<br>3. 每任务独立权限模式（`read-only` / `workspace-write` / `danger-full-access`）。 |
| **`dsh-cron-panel` / `dsh-smart-reminder` / `dsh-message-gateway`** | **生态拆分组件**（同作者 `a792883583`） | 分别负责侧边栏管理 UI、本地日历/节假日提醒、通用消息网关 | 把 **UI 面板** 和 **消息推送网关**（微信/企微/QQ/Telegram/Discord/Webhook）拆成独立能力，不把通知逻辑硬编码进调度器。 |

### A.2 可行性评估：做成“相同内核 + 多出口”架构怎么样？

**非常可行，而且比分别写两套插件更干净、更省维护成本。**

从上面 DSH 和 OpenCode 的插件对比可以看到，真正复杂且容易出 Bug 的部分（Cron 解析、防重叠、休眠重算、Pre-Gate 零 Token 探针、Verifier 硬验收、错误指纹熔断、Worktree 隔离、Token 预算统计、外部通知）**90% 以上都与具体 Harness 无关**；而真正绑定 OpenCode 或 DSH 的部分，其实只有薄薄的两层接口。

不过，要避免把这种设计做成“四不像”，必须明确一个核心前提：

> **不要把共享内核做成被 OC 和 DSH 各自 `import` 运行的进程内库，而要做成“单实例本地守护内核（Daemon）+ 双向薄适配层（Inbound 入口 + Outbound 驱动）”。**

原因很现实：如果你同时开着 OpenCode 和 DSH，各自在进程内跑一套调度器读同一个 SQLite，很快就会遇到**双倍触发**、**锁竞争**和**关闭其中一个软件就断流**的问题。采用独立守护进程（或参考 `cofy-x/dsh-cron` 的单 Leader 锁机制），才能真正实现“一份任务配置，跨宿主统一调度”。

### A.3 架构设计：单一内核 + 双向多出口

多宿主支持不只是“暴露多个控制入口”，定时任务到期后内核还要**反过来调用不同宿主执行 Agent**。因此架构应当按 **“控制面入口（Inbound） → 统一内核（Core） → 执行面驱动（Outbound）”** 三层切分：

#### 1. 共享内核层（`pulse-core` / `pulsed`）

完全独立于任何 AI 工具，作为一个轻量常驻进程运行（暴露本地 Unix Socket / Named Pipe 或 `127.0.0.1` HTTP JSON-RPC）：

* **任务与审计存储**：单文件 SQLite（WAL 模式），存储 `jobs`、`runs`、`kv_state`、`idempotency_keys`。
* **统一调度器**：支持 `cron` / `once` / `loop`，处理时区、休眠重算、`overlapPolicy`（`skip` / `queue_one`）与确定性 `occurrenceId`。
* **零 Token 前置引擎（Pre-Gate）**：本地执行 Shell/HTTP 探针、输出哈希比对、`[PULSE_NOOP]` 静默过滤。
* **Loop Engineering 状态机**：`Checkpoint` → 调用 Driver 执行 → `Verifier` 硬验收 → `Error Fingerprint` 死循环熔断 → 达到 `compactEveryN` 时生成交接摘要。
* **工作区与安全治理**：`git worktree` 生命周期管理、硬超时强杀、日 Token 预算熔断（Burn Guard）、Loop 默认 TTL。
* **结果路由（Delivery Router）**：统一处理系统桌面通知、飞书/Telegram/Webhook 推送，以及一个极简的本地只读状态页（所有宿主共享同一个 Dashboard）。

#### 2. 控制面入口层（Inbound Adapters：人 & Agent 如何管理任务）

把内核的本地 API 包装成各宿主最顺手的入口：

| 出口形态 | 覆盖宿主 | 职责边界 | 开发成本 |
| :--- | :--- | :--- | :--- |
| **MCP Server（通用最大公约数）** | OpenCode、DSH、Claude Code、Cursor、WorkBuddy 等所有 MCP 宿主 | 暴露极简的统一工具（参考 `GooDAnDReaDY/dsh-cron` 的单工具 `pulse` 或 4~5 个精简工具），一次开发全生态通用 | 极低（只需写一次） |
| **CLI（`pulse`）** | 终端、脚本、系统级操作 | `pulse list / add / run / logs / daemon install`，脱离任何 AI 界面也能应急启停 | 极低 |
| **OpenCode Thin Plugin** | OpenCode v2 | 仅 ~200 行薄壳：注册 `/loop`、`/pulse` 斜杠命令（零 LLM 往返），自动捕获当前 `sessionId` 和 `cwd` 传给内核 | 低 |
| **DSH Thin Plugin** | DeepSeek Harness | 仅 ~200 行薄壳：通过 `dsh.client` manifest 挂侧边栏快捷入口，监听并回填 headless 运行结果到对应工作区 | 低 |

#### 3. 执行面驱动层（Outbound Drivers：到期后由谁执行）

每个 `PulseJob` 增加一个 `execution.runner` 字段（如 `"opencode"` | `"dsh"` | `"claude"` | `"shell"`），内核通过统一接口 `RunnerDriver` 调度：

```ts
interface RunnerCapabilities {
  supportsSessionReuse: boolean;   // 是否支持复用/resume 既有会话
  supportsBusyCheck: boolean;      // 能否感知目标会话正在前台对话
  supportsTokenUsage: boolean;     // 能否回传精准 Token 消耗
  supportsNonInteractive: boolean; // 是否支持原生禁止交互提问
}

interface RunnerDriver {
  readonly id: string; // "opencode" | "dsh" | "claude-cli" | "shell"
  readonly capabilities: RunnerCapabilities;

  isSessionBusy?(sessionId: string): Promise<boolean>;
  execute(req: RunRequest, signal: AbortSignal): Promise<RunResult>;
}
```

不同 Driver 的具体落地方式：

* **`OpenCodeDriver`**：直连本机 `@opencode/client` 共享服务，完整支持 `sessionReuse`、`busyCheck`、权限收口和会话列表自动可见；服务未启动时按配置等待重试或降级 `opencode run`。
* **`DshDriver`**：支持两种子策略——需要全新隔离时走 `dsh --profile headless` + `DSH_PERMISSION_MODE` 沙箱并带回填标记（参考 `dsh-cron-scheduler`）；需要循环续聊时走固定 UUID `resume` + 损坏自愈（参考 `dsh-cron-loop`）。
* **`ShellDriver`（无 LLM）**：纯本地脚本/HTTP 执行，0 Token，不依赖任何 Harness。
* **`GenericCliDriver`（面向更多宿主）**：通过可配置模板适配 Claude Code（`claude -p --resume ...`）、Codex CLI 等，只需填命令行模板和输出解析规则，几分钟就能扩一个新出口。

### A.4 跨宿主设计必须避开的 3 个坑

1. **避免“最小公分母陷阱”**
   不同宿主的能力天生不对等（例如 OpenCode 的 `@opencode/client` 能精确查会话是否 busy，而纯 CLI 驱动做不到）。不要为了兼容最弱的宿主而砍掉强能力——用上面的 **`RunnerCapabilities` 能力声明**，在支持时启用 `queue_one` / `idleAware` / 精准 Token 熔断，不支持时在内核层自动降级（例如退化为按输出长度估算 Token，或改用文件锁防重叠）。
2. **明确“谁负责会话上下文压缩”**
   不要依赖宿主的内部压缩 API（各家格式经常变）。把 `compactEveryN` 做在**内核层**：内核直接通过 `git diff --stat` + 最近一次 Verifier 报错 + 任务原始 Prompt 拼装出一份干净的交接 Prompt，让 Driver 开一个新会话接力并更新 `job.execution.sessionId`——这样在 OC、DSH 还是 Claude Code 上行为 100% 一致。
3. **跨平台守护进程保持极简**
   内核自身做成单一常驻进程（配合系统的 `launchd` / `systemd --user` / Windows Task Scheduler 或后台服务保活），不要把 Cron 规则散落写进系统 `crontab` 里——否则在 Windows、macOS、Linux 上维护三套 crontab 解析和清理逻辑会非常痛苦。系统层只负责“保活 `pulsed` 这一个进程”，所有调度、锁、重试都在 `pulsed` 内部闭环。

### A.5 推荐的仓库结构与演进顺序

用一个简单的 Monorepo 结构就能把边界锁死：

```text
opencode-pulse/
├── packages/
│   ├── core/            # 共享内核：SQLite、Scheduler、Pre-Gate、Verifier、Worktree、BurnGuard、Delivery
│   ├── drivers/         # 出站驱动：opencode-driver / dsh-driver / shell-driver / cli-driver
│   ├── daemon/          # 本地常驻服务（HTTP/IPC 控制面 + 极简只读状态页）
│   ├── mcp-server/      # 通用 MCP 入口（一次搞定 OC、DSH、Claude Code 等）
│   ├── cli/             # 终端管理命令
│   ├── adapter-oc/      # OpenCode v2 薄壳插件（/loop、/pulse、当前会话捕获）
│   └── adapter-dsh/     # DSH 薄壳插件（侧边栏入口、headless 会话回填）
```

**最高性价比的落地节奏：**

1. **先打通 `core` + `daemon` + `mcp-server` + `shell/opencode/dsh` 三个 Driver**：这一步做完，**不需要写任何一行宿主专属 UI 插件**，你在 OpenCode 和 DSH 里挂上同一个 MCP Server，就能用自然语言跨宿主建 Cron 和自修正 Loop，而且两边共享同一份任务队列和熔断保护。
2. **再按日常高频痛点补薄壳**：在 OpenCode 里最常用的是 `/loop` 快捷命令和绑定当前会话，就先补 `adapter-oc`；在 DSH 里最在意的是 Web 侧边栏可视化和结果会话自动挂回工作区，再补 `adapter-dsh`。
