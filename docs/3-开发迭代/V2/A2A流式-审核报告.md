---
title: 驱动与协议 - 审核报告（A2A 流式）
version: v2.4.0
summary: v2.4.0 message/stream（SSE）与 startTask 复用
date: 2026-12-24
status: 活跃
subsystem: 发布级（V2）
dev_version: v2.4.0
auditor: 实施自检（minor）
---

# 驱动与协议 - 审核报告（A2A 流式）

## 一、范围

- 方案：`docs/3-开发迭代/V2/A2A流式-开发方案.md`
- 代码：`packages/daemon/src/{a2a,server}.ts`
- 测试：`packages/daemon/test/daemon.test.ts`（Y-01/Y-02/Y-03）

## 二、结论

**总评**：通过（PASS，minor）

- `bun test` **234 通过 / 0 失败**；`tsc --noEmit` 0 error；`check:encoding` 通过。

## 三、实现

| 项 | 说明 |
| --- | --- |
| 启动复用 | 抽出 `startTask()`：校验/未暴露/配额/幂等/后台执行；`message/send` 与 `message/stream` 共用 |
| SSE | `message/stream` 返回 `text/event-stream`：每 200ms 推送任务视图，终态后关闭；客户端断开（`req.signal`）即停止；上限 10 分钟 |
| 幂等重放 | 已有 messageId → 直接返回既有 task；终态重放 stream 立即终态并关闭 |
| 错误帧 | 未暴露/配额/参数错误以 `data: {error}` 返回后关闭 |

## 四、验收

| ID | 条件 | 状态 |
| --- | --- | --- |
| Y-01 | 首帧 working，随后 completed 并结束 | 完成（读流断言） |
| Y-02 | 终态 messageId 重放立即终态 | 完成 |
| Y-03 | 未暴露任务 stream 返回 `-32004` | 完成 |
| Y-04 | `message/send` 行为不变 | 既有 20 条 A2A 用例全绿 |

## 五、遗留

| 项 | 状态 |
| --- | --- |
| push notifications（回调） | 下一版本评估（SSRF/授权） |
| Last-Event-ID 断点续传 | 不做（单机短任务） |
| 真实 A2A 客户端互通 | 依赖阻塞 |

## 六、结论

- 可进入下一阶段：**是**
