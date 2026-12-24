# AGENTS — ShellPulse 开发规则（常驻层）

> 本仓库的**开发规则**。所有 Agent 与人工开发者在本仓库执行开发、文档、版本操作时必须遵守。
> 纪律来源：借鉴 `F:\LoongBa_Git\EduPlatform` 仓（`Agents_Use_TKWF.md` + `docs/目录结构与版本管理规则.md`），按本仓（TypeScript / Bun / 插件）形态裁剪。
> 分层：本文件只写「每次任务都必须生效」的内容——红线禁令、路由触发器、版本/提交/tag 纪律。**红线只在 §6 定义一次（R1..R9）**，其他文档只引用编号。

---

## 1. 仓库定位

- 产品：**OpenCode Pulse**（品牌 `Pulse`，发布名 `opencode-pulse`，内核守护 `pulsed`，CLI `pulse`）
- 目标：本地无人值守的「调度 · 编排 · 投递」层，统一 cron / once / 事件 / Loop 自修正循环
- 首选宿主：OpenCode v2.4+；其他 harness 排期；MCP / A2A 属未来版本
- 运行时：TypeScript + Bun；存储：单文件 SQLite（`bun:sqlite`）
- 方案权威源：`docs/OpenCode-Pulse-产品设计方案-v3.0.md`（总纲）

## 2. 版本体系

- **产品版本**：语义化 `v{major}.{minor}.{patch}`；**能力扩展走次版本，架构拐点才升主版本（ADR14）**——当前 `v1.2.x` 已含常驻守护/事件/治理/worktree；引入第二宿主或对外 MCP/A2A 时才升主版本
- **文档版本**：文件名中**不出现文档自身版本号**；主版本由目录 `V{major}/` 表达，次版本写在 frontmatter `version`
- 大版本升级（`V1 → V2`）：新建子目录，旧目录完整保留，不删不改
- 小版本：同目录新增 `{主题}-开发方案.md`

## 3. 迭代开发流程（强制顺序）

1. 每个迭代先写 `docs/3-开发迭代/{子系统}/V{major}/{主题}-开发方案.md`
2. 方案交**独立评审**（只读评审通道，复查 → 推翻 → 最优解），输出 `PASS / PASS WITH CONDITIONS / FAIL` 与 `file:line` 依据；**未通过不进入编码**
3. 按通过方案编码；切片按方案顺序推进，每片验证通过再进下一片
4. 编码完成 → **独立代码复核**（只读、只捉虫、不写补丁但必须给修复方向）→ 主代理修复 → 写 `{主题}-审核报告.md`
5. 有内容变更 → 追加 `docs/3-开发迭代/变更记录.md`（保持瘦身，历史归档到 `docs/_Archive/`）
6. **push 但不打 tag**；`git tag` 必须事先征求用户同意

### 提交纪律

- 不频繁提交：一个逻辑单元（feature / fix / docs）完成后才提交，一次迭代收敛为少量提交（通常 1–4 个）
- 提交语义完整：同一主题的探索性/失败尝试合并为单条有意义的提交
- 禁止提交调试噪音、未验证半成品、`node_modules`、本地 DB、临时产物

### 构建与验证纪律

- 迭代收口必须全绿：`bun test` + `bun run typecheck`（`tsc --noEmit`）
- 禁止用「本地手动跑过一次」替代自动化测试；新增能力必须带测试
- 依赖只增必要项，锁精确版本；禁止 `^` / `latest` 引入行为不可控的升级

## 4. Tag 纪律

- 任何 `git tag`（创建/推送）必须事先征求用户同意
- 日常迭代完成 → 只提交，不自动打 tag

## 5. 文档编码纪律

- 全部文件 UTF-8 **without BOM**，换行 **LF**（`.ps1` 同样无 BOM）
- 门禁命令：`bun run check:encoding`（`scripts/check-encoding.ts`，CI 同款，单一权威）
- 批量改写先探测换行/BOM，写回沿用原格式；改完自查 diff 无整文件伪变更
- 不使用 emoji 装饰文档（除非用户明确要求）

## 6. 代码纪律与红线（唯一权威源，违反即失败）

| # | 红线 | 边界与正确路径 |
| :-: | --- | --- |
| **R1** | 单一真相源 | 任务定义以 YAML 文件为准，DB 只是物化索引；运行状态以 SQLite 为准。两处都写 = 违规 |
| **R2** | 无 Token 优先 | 新增「到点就起模型」的路径必须先用 `preGate` 证明无法本地判定；不得绕过 preGate |
| **R3** | 不伪造成功 | 任何失败/超时/中断只能记 `failed` / `timeout` / `skipped`；禁止以「没报错」推定 `succeeded` |
| **R4** | 幂等 | 有副作用的步骤（提 PR、发消息、清理）必须可由 `run_id` / `attempt_no` 去重；无幂等保证不得标 `sideEffect: true` |
| **R5** | 禁静默吞错 | `catch` 必须分类落 `failure_class` 并进日志；禁止空 catch、禁止只 `console.log` 不落库 |
| **R6** | 禁绕过护栏 | 硬超时、`nonInteractive`、`grants`、预算熔断不得因「调试方便」临时关闭后合入 |
| **R7** | 边界清晰 | `core` 不得 import `adapter-*`；宿主差异只允许出现在 `drivers` / `adapter`。反向依赖即违规 |
| **R8** | 禁凭据入日志 | 日志、通知、Prompt 中禁止出现 token / secret / 连接串；统一经脱敏出口 |
| **R9** | 禁读生成物当契约 | 本仓无代码生成；但 `node_modules`、构建产物、`*.db` 不得作为接口依据，接口以 `src/**/types.ts` 与文档为准 |

**项目特有纪律（P#）**

- **P1 时间可注入**：所有与时间相关的逻辑接受 `now()` 注入，禁止直接 `Date.now()` 散落在业务里（否则无法测 cron / TTL / 熔断）。
- **P2 执行器可替换**：`shell` / `http` / `llm` 一律经 `Runner` 接口；测试用 fake，不允许在测试里真的跑 `git push`。
- **P3 规格先行**：新增 job 字段必须先改 `docs/` 方案与 `PulseJob` 类型 + 校验，再写执行逻辑；禁止只在执行器里加「暗字段」。
- **P4 文档瘦身**：`任务看板.md` 是任务/状态唯一入口；看板与变更记录只留当前与近期，历史归档 `docs/_Archive/` 并保留索引。
- **P5 单实例**：跨进程只允许一个调度者（`pulsed` 或内嵌调度器），禁止并行两个调度循环读同一 DB。

## 7. 强制路由（先读再动手）

| 任务 | 必读 |
| --- | --- |
| 目录/版本/文档放哪 | `docs/目录结构与版本管理规则.md` |
| 当前迭代做什么、做到哪 | `docs/3-开发迭代/任务看板.md` |
| 本轮方案与验收 | `docs/3-开发迭代/{子系统}/V{major}/{主题}-开发方案.md` |
| 产品能力与边界 | `docs/OpenCode-Pulse-产品设计方案-v3.0.md` |
| 架构取舍理由 | `docs/adr/` |
| 文档模板 | `docs/模板/` |
| 子系统怎么划分 | `docs/AGENTS.md` |

## 8. 子系统（对应 packages/）

| 子系统 | 包 | 职责 |
| --- | --- | --- |
| A-内核 | `packages/core` | 类型/规格校验、cron、受限表达式、preGate、pipeline、runners、gate、guards、delivery、store、engine、scheduler |
| B-守护与运维 | `packages/daemon` | 常驻服务、控制面 API、心跳、只读仪表盘（v2.0） |
| C-CLI | `packages/cli` | `pulse list/add/run/logs/status/doctor/explain/retry` |
| D-OC 适配 | `packages/adapter-oc` | 斜杠命令 `/loop` `/pulse`、Agent 工具、会话上下文捕获（薄壳） |
| E-驱动 | `packages/drivers` | `opencode` / `dsh` / `generic-cli` Driver + 能力降级（V2 起） |
| F-MCP | `packages/mcp-server` | 换行 JSON-RPC stdio，5 工具（V2 起） |

## 9. ADR 规则

- 存放 `docs/adr/ADR{NN}-{title}.md`，独立编号，永久记录，不修改正文，仅状态变更（活跃 → 已废弃 → 被 `ADR{NN}` 替代）
- 何时必须写：架构风格切换、关键取舍、外部依赖变更、跨模块协议变更
- 不必写：单文件修复、纯内部重构、测试调整
- 三问必填：`## 目的与目标` / `## 问题` / `## 使用场景`，缺一视为不完整
