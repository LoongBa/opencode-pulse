---
title: 驱动与协议 - 开发方案（A2A 协议面）
version: v2.1.0
summary: v2.1.0 A2A 子集：agent card、message/send、tasks/get、tasks/cancel（仅暴露任务）
last_updated: 2026-12-24
status: 活跃
subsystem: 发布级（V2）
base_arch_version: v3.0 总纲
---

# 驱动与协议 - 开发方案（A2A 协议面）

## 一、目标

在 daemon 上提供**最小可互操作**的 A2A 子集：任务卡发现、发起、查询、取消；只允许**显式暴露**（`a2a: true`）的任务被外部调用，鉴权与护栏沿用 daemon token。

## 二、范围

| 切片 | 内容 | 验证 |
| :-: | --- | --- |
| S1 暴露开关 | `PulseJob.a2a?: boolean`（默认 false）；校验布尔；agent card 的 skills 只列 `a2a:true` 且 enabled 的任务 | 单测 |
| S2 Agent Card | `GET /a2a/agent-card`（需 token）：name/description/version/url/capabilities/skills（每任务 id+name+description+触发类型） | daemon 测试 |
| S3 JSON-RPC 子集 | `POST /a2a`：`message/send`（`metadata.jobId` 或 `message.metadata.jobId`）、`tasks/get {id}`、`tasks/cancel {id}`；错误码 `-32600/-32601/-32602/-32603` | daemon 测试 |
| S4 任务映射 | A2A task id = run id；`message/send` 走 `executeJob`（`triggerKind:"event"`，仅暴露任务）；状态映射 succeeded→completed、failed→failed、skipped/blocked→canceled；artifact 文本=run summary | daemon 测试 |
| S5 版本与文档 | `2.1.0`；README A2A 段；看板/变更记录 | 冒烟 |

## 三、不包含

- A2A 完整规范（streaming、push notifications、multi-turn artifacts、agent-to-agent 认证链）→ 后续按需
- 真实 A2A 客户端联调（依赖阻塞；本版 fake/HTTP 自测）
- `a2a` 暴露的独立限流（沿用 daemon 并发/预算/熔断）

## 四、约束

- **R6**：只有 `a2a:true` 且 `enabled` 的任务可被调用；未暴露一律 `-32602`。
- **R3**：task 状态只由 run 结果映射，不得伪造 completed。
- **R8**：artifact 文本经 `redactKnown`。
- **R1**：A2A 不修改任务定义，只触发执行。
- **P1**：时间戳用注入 `now()`。

## 五、验收

| ID | 条件 | 方式 |
| --- | --- | --- |
| R-01 | 未暴露任务 `message/send` 返回 `-32602`；暴露任务返回 `completed` 且 artifact 含 summary | daemon 测试 |
| R-02 | `tasks/get` 返回同 task；不存在的 id 返回 `-32602` | daemon 测试 |
| R-03 | `tasks/cancel` 对已结束任务返回原状态；对 `working`（构造）返回 `canceled` | 单测 |
| R-04 | Agent Card 只列暴露任务，且需 token | daemon 测试 |
| R-05 | 未知 method 返回 `-32601` | daemon 测试 |

## 变更记录

| 日期 | 版本 | 变更内容 | 关联 ADR |
| --- | --- | --- | --- |
| 2026-12-24 | v2.1.0 | 初始版本 | ADR15 |
