---
title: 驱动与协议 - 开发方案（A2A 完成回调）
version: v2.5.0
summary: v2.5.0 A2A 完成回调（白名单 + HMAC + 重试）
last_updated: 2026-12-25
status: 活跃
subsystem: 发布级（V2）
base_arch_version: v3.1 总纲
---

# 驱动与协议 - 开发方案（A2A 完成回调）

## 一、目标（minor）

`message/send|stream` 支持 `metadata.callbackUrl`：任务进入终态后主动 POST 结果，避免外部 Agent 长轮询。

## 二、范围

| 切片 | 内容 | 验证 |
| :-: | --- | --- |
| S1 白名单 | `PULSE_A2A_CALLBACK_ALLOWLIST`（逗号分隔 host/hostname，默认空=禁用）；协议仅 `http(s)`；不在白名单 → `-32602` | 单测（拒绝 evil.example.org） |
| S2 持久化 | 迁移 v8：`a2a_tasks.callback_url`；随任务保存 | 单测/冒烟 |
| S3 投递 | 终态后 POST `{event:"a2a.task", task}`；`PULSE_A2A_CALLBACK_SECRET` 存在时加 `x-pulse-signature: sha256=<HMAC>`；5s 超时、3 次退避（1s/2s/4s）；失败只记日志，不改任务终态 | daemon 测试（fake fetch 断言 URL/签名/body） |
| S4 文档 | 验收清单新增 V-28；README 安全段补两个环境变量 | 冒烟 |

## 三、不包含

- 回调重放保证（at-least-once 已足够；不做持久队列）
- push 到内网任意地址（默认关闭，白名单显式开启）

## 四、约束

- **R3**：回调失败不影响任务终态。
- **R8**：签名密钥不入日志；body 不含 token。
- **R6**：默认禁用（allowlist 为空即拒绝任何 callbackUrl）。
- 只对 `completed|failed|canceled` 的**最终**任务投递一次；取消场景同样通知。

## 五、验收

| ID | 条件 | 方式 |
| --- | --- | --- |
| Z-01 | 白名单内 `http://127.0.0.1:…` 收到 1 次回调，body 含 `a2a.task`，带 `sha256=` 签名 | daemon 测试 |
| Z-02 | 白名单外 URL 在 `message/send` 阶段返回 `-32602` | daemon 测试 |
| Z-03 | 回调失败（5xx/超时）不改变任务状态 | 代码/日志 |
| Z-04 | 未配置 allowlist 时任何 callbackUrl 被拒 | 单测 |

## 变更记录

| 日期 | 版本 | 变更内容 | 关联 ADR |
| --- | --- | --- | --- |
| 2026-12-25 | v2.5.0 | 初始版本（minor） | ADR15 |
