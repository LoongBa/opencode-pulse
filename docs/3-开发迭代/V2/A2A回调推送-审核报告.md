---
title: 驱动与协议 - 审核报告（A2A 完成回调）
version: v2.5.0
summary: v2.5.0 回调白名单、HMAC、重试、迁移 v8
date: 2026-12-25
status: 活跃
subsystem: 发布级（V2）
dev_version: v2.5.0
auditor: 实施自检（minor）
---

# 驱动与协议 - 审核报告（A2A 完成回调）

## 一、范围

- 方案：`docs/3-开发迭代/V2/A2A回调推送-开发方案.md`
- 代码：`packages/core/src/store.ts`（迁移 v8）、`packages/daemon/src/{a2a,server}.ts`
- 测试：`packages/daemon/test/daemon.test.ts`（Y-05）

## 二、结论

**总评**：通过（PASS，minor）

- `bun test` **239 通过 / 0 失败**；`tsc --noEmit` 0 error；`check:encoding` 通过。

## 三、实现

| 项 | 说明 |
| --- | --- |
| 白名单 | `PULSE_A2A_CALLBACK_ALLOWLIST`（host/hostname，逗号分隔）；为空即禁用；非 http(s) 拒绝 |
| 持久化 | `a2a_tasks.callback_url`（迁移 v8）；重启后任务仍带回调地址（仅投递当前进程完成的终态） |
| 投递 | 终态后 POST `{event:"a2a.task", task}`；`PULSE_A2A_CALLBACK_SECRET` 时带 `x-pulse-signature: sha256=<HMAC>`；5s 超时 + 3 次退避；失败仅日志 |
| 取消 | `tasks/cancel` 后任务终态同样触发回调（body state=canceled） |

## 四、验证

daemon 测试（注入 `a2aFetch`）：
- 白名单内 `http://127.0.0.1:9999/hook` → 收到 1 次，`x-pulse-signature` 以 `sha256=` 开头，body 含 `a2a.task`；
- 白名单外 `https://evil.example.org/hook` → `message/send` 返回 `-32602`。

## 五、遗留

| 项 | 状态 |
| --- | --- |
| 回调为 at-least-once（无持久队列） | 接受（3 次退避 + 白名单） |
| 真实 A2A 客户端联调 | 依赖阻塞 |

## 六、结论

- 可进入下一阶段：**是**
