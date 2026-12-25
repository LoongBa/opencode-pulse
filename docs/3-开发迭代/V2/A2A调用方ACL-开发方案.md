---
title: 驱动与协议 - 开发方案（A2A 调用方 ACL）
version: v2.6.0
summary: v2.6.0 调用方身份与 job 级 a2aCallers 白名单
last_updated: 2026-12-25
status: 活跃
subsystem: 发布级（V2）
base_arch_version: v3.1 总纲
---

# 驱动与协议 - 开发方案（A2A 调用方 ACL）

## 一、目标（minor）

给 A2A 增加**调用方身份**与**任务级授权**：不同外部 Agent 用各自 token，任务声明 `a2aCallers` 决定谁能触发。

## 二、范围

| 切片 | 内容 | 验证 |
| :-: | --- | --- |
| S1 调用方 token | `PULSE_A2A_TOKENS="agent-a:tokA,agent-b:tokB"`；daemon token 视作 `owner`；未知 token → 401 | daemon 测试 |
| S2 规格 | `PulseJob.a2aCallers?: string[]`（仅 `a2a=true` 有意义；元素非空） | 单测 |
| S3 授权 | `a2aCallers` 非空时仅名单内 caller 可 send/stream；`owner` 始终允许；空/未声明 = 任意已认证 caller | daemon 测试（A 允许、B 拒绝 `-32004`） |
| S4 审计 | exposures 增 `allowed_callers`（迁移 v9）；任务完成日志带 caller | 单测/冒烟 |
| S5 文档 | 验收 V-29；README 安全段 | 冒烟 |

## 三、不包含

- 按 caller 的独立配额（仍按 job/全局）
- A2A agent card 按 caller 过滤（卡片保持元数据公开）

## 四、约束

- **R6**：默认不新增暴露面——未配置 `PULSE_A2A_TOKENS` 时只有 owner 可调用；`a2aCallers` 为空沿用 v2.5 行为（owner 可调用）。
- **R8**：token 不入日志；`x-pulse-caller` 不参与鉴权（身份只来自 token）。
- **R3**：拒绝时返回 `-32004`，不创建任务、不扣配额。

## 五、验收

| ID | 条件 | 方式 |
| --- | --- | --- |
| AA-01 | `agent-a` token 可触发 `a2aCallers:["agent-a"]` 的任务 | daemon 测试 |
| AA-02 | `agent-b` token 触发同名任务 → `-32004`，无 task 行 | daemon 测试 |
| AA-03 | 未知 token → HTTP 401 | daemon 测试 |
| AA-04 | 未声明 `a2aCallers` 的任务任何已认证 caller 可触发 | daemon 测试 |

## 变更记录

| 日期 | 版本 | 变更内容 | 关联 ADR |
| --- | --- | --- | --- |
| 2026-12-25 | v2.6.0 | 初始版本（minor） | ADR15 |
