# AGENTS 路由指南（docs）

> 默认上下文入口。遇到下列问题时，去读对应文档。**纪律与红线见根 `AGENTS.md`，本文件只管路由。**

---

## 项目总览

- 产品：**OpenCode Pulse**（发布名 `opencode-pulse`，内核守护 `pulsed`，CLI `pulse`）
- 定位：本地无人值守「调度 · 编排 · 投递」层，统一 cron / once / 事件 / Loop
- 首选宿主：OpenCode v2.4+；多宿主（DSH 等）排期；MCP / A2A 属未来版本
- 技术栈：TypeScript + Bun + 单文件 SQLite

---

## 路由表

| 遇到问题 | 去读 |
| --- | --- |
| 目录怎么组织、版本怎么管、文档放哪 | `docs/目录结构与版本管理规则.md` |
| 产品能力全景、边界、主版本路线 | `docs/OpenCode-Pulse-产品设计方案-v3.1.md` |
| 装到 OpenCode v2、逐项验收 | `docs/OpenCode-v2-安装与逐项验收清单.md` |
| 当前迭代做什么、做到哪、卡在哪 | `docs/3-开发迭代/任务看板.md` |
| 本轮方案、切片、验收标准 | `docs/3-开发迭代/{子系统}/V{major}/{主题}-开发方案.md` |
| 本轮复核结论与遗留缺陷 | `docs/3-开发迭代/{子系统}/V{major}/{主题}-审核报告.md` |
| 近期内容变更 | `docs/3-开发迭代/变更记录.md` |
| 为什么这样设计（取舍理由） | `docs/adr/`（登记表见 README，摘要见总纲 §11.2） |
| 写方案 / 写审核报告 | `docs/模板/` |
| 借鉴来源与采纳对照（Flow / DSH） | 总纲 附录 E |
| 历史归档 | `docs/_Archive/` |

---

## 子系统索引（对应 `packages/`）

| 子系统 | 包 | 主责 |
| --- | --- | --- |
| A-内核 | `packages/core` | 类型与校验、cron、表达式、preGate、pipeline、runners、gate/guards、delivery、store、engine、scheduler |
| B-守护与运维 | `packages/daemon` | 常驻服务、控制面 API、心跳、只读面板（v2.0） |
| C-CLI | `packages/cli` | `pulse list/add/run/logs/status/doctor/explain/retry` |
| D-OC 适配 | `packages/adapter-oc` | `/loop`、`/pulse`、5 个 Agent 工具、会话上下文捕获 |
| E-驱动 | `packages/drivers` | `opencode` / `dsh` / `shell` / `generic-cli`（v3.0） |
| F-MCP | `packages/mcp-server` | v4.0 |

---

## 核心规则（摘要，权威见根 `AGENTS.md`）

- 流程：开发方案 → 独立评审 PASS → 按切片编码 → 独立代码复核 → 审核报告 → 提交（不打 tag）
- 版本：产品语义化 `v1.0.x`；主版本用目录 `V{major}/`，文件名不带版本号
- 收口门禁：`bun test` 全绿 + `bun run typecheck` 通过
- 红线：R1 单一真相源 / R2 无 Token 优先 / R3 不伪造成功 / R4 幂等 / R5 禁静默吞错 / R6 禁绕过护栏 / R7 包边界 / R8 禁凭据入日志 / R9 禁读生成物当契约
