# ADR16: A2A 完成回调采用持久 outbox（at-least-once）

> **版本**：v2.7.0
> **状态**：活跃
> **关联**：`docs/3-开发迭代/V2/A2A回调持久队列-开发方案.md`

## 目的与目标

A2A 完成回调必须在 daemon 重启/崩溃后仍可补投，保证 **at-least-once**，同时不新增对外暴露面、不破坏 R3（回调失败不改任务终态）与 R8（secret/URL 凭据不入日志）。

## 问题

1. v2.5.0 的回调是进程内 3 次重试（`deliverCallback` fire-and-forget），进程退出即丢失，且无跨重启恢复。
2. 终态落库与回调入队若分两次写，崩溃窗口内任务已终态但回调永久丢失。
3. 并发扫描若不做认领，会重复 POST；`delivered` 行若可被重新入队同样会重复投递。
4. exactly-once 需要接收端配合，本仓无法单方面保证。

## 使用场景

- 外部 Agent 提交 `message/send` 并带 `metadata.callbackUrl`，不要长轮询即可收到终态。
- daemon 在回调投递前崩溃，重启后自动补投。
- 接收端按 `Idempotency-Key: <task_id>` + `task.id + status.state` 去重（忽略 `timestamp`）。

## 决策

- 新增 SQLite outbox 表 `a2a_callbacks`（迁移 v10），`task_id` 唯一；投递地址唯一来源 `a2a_tasks.callback_url`。
- 终态写与入队由 `finalizeA2aTaskAndEnqueue` 在**同一事务**完成；`failStaleA2aTasks` 同样对遗留 `working` 任务入队（仅 `callback_url` 非空）。
- 扫描用 `claimDueCallbacks` 原子认领（`next_attempt_at` 前移作租约），`delivered/failed` 不回退。
- 退避 `min(300s, 2^attempts)`，10 次后置 `failed` 并可观测；投递前复验白名单。
- 不做 exactly-once（需接收端幂等），不做 A2A push notification config。

## 被否方案

- **保留进程内重试**：无法跨重启，已证实会丢回调。
- **exactly-once（含两阶段确认）**：需要接收端协议配合，超出 A2A 子集范围且复杂度高。
- **outbox 存 URL**：与 `a2a_tasks.callback_url` 双写会发散，改为单源。
