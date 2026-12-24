# ADR15: 多宿主与 MCP 提前到 V2 分支（取代 ADR-8 的排期）

> **版本**：v2.0.0-rc.1
> **状态**：活跃（取代 ADR-8 中「MCP/A2A 放 v4.0」的排期结论）
> **关联**：`docs/3-开发迭代/V2/多宿主与协议面-开发方案.md`

## 目的与目标

在 V2 分支上提前实现「多宿主 Driver」与「MCP 协议面」的**可替换接口与本地可验证实现**，同时保留「真实互通才算发布」的判据：版本以 `2.0.0-rc` 交付，稳定 2.0.0 需真实宿主 + 真实 MCP 客户端联调证据。

## 问题

1. ADR-8 把 MCP/A2A 排到 v4.0，导致内核/驱动接口长期没有第二宿主压力测试；但代码里已出现 `RunnerDriver`/`RunnerCapabilities` 的占位设计（总纲 §8.2），继续拖延会让接口僵化。
2. 本机没有 DSH / `@opencode/client` / MCP 客户端，无法按「先做完再验」的方式推进；需要一个**可回滚的分支策略**（V2 分支 + rc 版本）。
3. ADR14 要求「引入第二宿主或对外 MCP/A2A 才升主版本」，而这两项的**接口**在 V2 已落地，但**真实互通**尚未验证——需要明确 2.0.0 的准入线。

## 使用场景

- 需要把任务下发到非 OC 宿主（DSH / Claude Code / 通用 CLI）：通过 `RunnerDriver` + `RunnerCapabilities` 接入。
- 需要让外部 Agent 通过 MCP 管理任务：`packages/mcp-server` 暴露 5 个工具（复用同一 tool-core）。
- 需要 worktree 产物直接出 PR / 合并：`onPass: pr|merge`。
- 不适用：A2A（留待 v2.1）、公网暴露、多租户。

## 决策

- **分支与版本**：工作落在 `V2` 分支；版本 `2.0.0-rc.1`（prerelease），**不得**在未完成真实联调时宣称 2.0.0 稳定版。
- **准入门槛（稳定 2.0.0）**：
  1. 至少一个真实第二宿主（DSH 或 Claude Code）跑通「创建 → 执行 → 结果回填」；
  2. 一个真实 MCP 客户端完成 `initialize → tools/list → tools/call`；
  3. `onPass=pr` 在真实远端仓库产出 PR，重复 occurrence 不重复开 PR。
- **实现口径**：Driver 通过可注入 `exec` 做单元验证；MCP 用**换行分隔 JSON-RPC**（MCP stdio 规范），工具执行失败返回 `result.isError=true`；MCP 工具经 daemon HTTP（token）走同一护栏路径。
- **取代关系**：ADR-8 的「MCP/A2A 放 v4.0」排期由本 ADR 取代；A2A 已于 v2.1.0 落地子集（`a2a:true` 暴露 + agent card + message/send + tasks/get + tasks/cancel），完整规范（streaming/push/exposures 表/限流）留待后续。

## 备选方案

| 方案 | 放弃原因 |
| --- | --- |
| 继续等宿主就绪再动工 | 接口无第二压力源，后续重构成本更高 |
| 直接宣称 2.0.0 稳定并发布 | 违反「不伪造成功」：无真实互通证据 |
| 把 MCP 做成 SDK 依赖 | 供应链与离线环境限制；换行帧实现简单且可测 |

## 后果

- 正面：接口与协议面提前成形，可用 fake 完成回归；真实联调只补证据不改架构。
- 负面：`2.0.0-rc` 期间 API 可能微调；用户需知晓 prerelease。
- 缓解：V2 分支隔离；稳定 2.0.0 的准入线写入本 ADR 与看板。
