---
title: 驱动与协议 - 开发方案（A2A 流式）
version: v2.4.0
summary: v2.4.0 A2A message/stream（SSE 增量任务状态）
last_updated: 2026-12-24
status: 活跃
subsystem: 发布级（V2）
base_arch_version: v3.1 总纲
---

# 驱动与协议 - 开发方案（A2A 流式）

## 一、目标（minor：新增能力）

提供 A2A `message/stream`：以 Server-Sent Events 返回任务状态增量（`working` → `completed|failed|canceled`），使客户端无需轮询 `tasks/get`。

## 二、范围

| 切片 | 内容 | 验证 |
| :-: | --- | --- |
| S1 启动复用 | 抽出 `startTask()`（messageId 幂等、配额、准入、后台执行），`message/send` 与 `message/stream` 共用 | 既有 A2A 测试全绿 + 单测 |
| S2 SSE | `message/stream` 返回 `text/event-stream`：首帧 `working`，终态帧后关闭；`data: <JSON-RPC result>`；客户端断开即停止轮询 | daemon 测试（读流到 completed） |
| S3 错误语义 | 校验/配额/未暴露错误与 send 一致：SSE 首帧返回 error 后关闭 | 单测 |
| S4 版本/文档 | `2.4.0`；README/看板/变更记录/报告 | 冒烟 |

## 三、不包含

- push notifications（回调）——下一版本再评估（SSRF/授权面）
- 多路复用与断点续传（Last-Event-ID）

## 四、约束

- **R3**：流只反映真实状态，不伪造 completed。
- **R4**：同 messageId 的 stream 重放：若已终态，直接返回终态帧并关闭。
- **R8**：流内只含任务状态/summary（已脱敏），不含 token。
- 轮询间隔 200ms、上限 10 分钟，超时关闭且不改变任务状态。

## 五、验收

| ID | 条件 | 方式 |
| --- | --- | --- |
| Y-01 | `message/stream` 首帧 `working`，随后收到 `completed` 并结束 | daemon 测试 |
| Y-02 | 已终态 messageId 重放 stream 立即终态关闭 | 单测/daemon 测试 |
| Y-03 | 未暴露任务 stream 返回 error 帧并关闭 | daemon 测试 |
| Y-04 | `message/send` 行为与 v2.3.4 完全一致 | 既有测试 |

## 变更记录

| 日期 | 版本 | 变更内容 | 关联 ADR |
| --- | --- | --- | --- |
| 2026-12-24 | v2.4.0 | 初始版本（minor） | ADR15 |
