# ADR17: 会话后台任务采用「主从薄回调 + 两条正交状态轴」

> **版本**：v2.9.0
> **状态**：活跃
> **关联**：`docs/3-开发迭代/V2/后台任务回传-开发方案.md`

## 目的与目标

让主 Agent 能把独立、较长、可并行的任务派给 OpenCode V2 的**独立会话**（不是 SubAgent），并在任务结束时自动收到有界结果（status/summary/artifacts），无需轮询；同时保证链路可举证、失败可判定。

## 问题

1. 独立会话结束不会通知主会话，只能靠人转达或读 git/文档；主会话只能定时轮询，白烧 Token（总纲 P25）。
2. 子会话遇到模型失效、进程崩溃、被删除时**无法自己上报失败**，任何"由子会话发起回调"的方案都存在必然漏报。
3. 会话间消息若做成自由 peer 聊天，会引入环路、互相唤醒、Token 失控与身份伪造面。
4. "已受理 / 已看到 / 已完成"三种语义若混在一个状态里，必然出现"传输成功即任务成功"的假绿（违 R3）。

## 使用场景

- 主会话派一个会话去重构模块，结束后收到「完成，见 docs/xxx.md」，再决定是否读细节。
- 子会话模型失效或卡死，主会话收到 `status=failed` 与 `failure_class`，据此重派或改方案。
- 定时任务到点派发后台会话，结束后把结果投回指定主会话。
- daemon 重启后，未投递的结果自动补投，或把丢失的会话判为 `orphaned`。

## 决策

- **拓扑**：主从（1 对多），只允许 `child → parent`；禁止 `child → child` 与广播。peer 多对多不在本版范围。
- **薄回调**：只回传指针与一行结论（`status/summary/artifacts/childSession`），不回传 transcript、不回传进度；模型侧不提供进度查询工具。
- **两条正交状态轴**：
  - 任务轴 `spawning → running → {completed | unverified | failed | timeout | canceled | orphaned}`；
  - 投递轴 `pending → delivering → accepted → consumed → read`（旁路 `deferred` / `dead`）。
  - `completed` 只由完成标记 `[pulse:done]` 判定；有输出但无标记为 `unverified`。
- **平台侧看门狗**：`session.error`（L1）、retry 耗尽（L2）、静默探测（L3）、deadline+abort（L4）由 daemon 判终态；断线不批量判死，改为逐个对账。
- **投递确定性**：`accepted`（OC 返回 msg id）≠ `consumed`（该会话后续产生 assistant 消息）≠ `read`（`bg_inbox` 取走）；全部落 append-only `bg_journal`。
- **投递语义**：强制 `delivery:"queue"`，避免把结果 steer 进父会话正在跑的 turn。
- **入口复用**：定时/Once/Every/Loop 通过既有 shell 步骤调用 `pulse bg spawn --key "$PULSE_OCCURRENCE_ID"`，不新增 `trigger.kind` 或 `step.runner`（避免 P3 成本，preGate 保留）。
- **可靠性**：spawn/prompt/报告三处幂等；`UNIQUE(task_id)` 一任务一报告；终态+报告+台账同事务；重启对账补投与补建。
- **唤醒成本**：只回传终态；背压（未读上限）、熔断、每小时配额默认开启。

## 影响与取舍

- 新增 daemon → `@pulse/adapter-oc` 依赖边（无环）；OC HTTP 只在该包内出现（R7）。
- 依赖 OC V2 未承诺稳定的 HTTP/SSE 面，故以能力握手 + degraded 降级隔离；握手失败只关 bg，不影响调度。
- 接受 at-least-once（可能补投一条带「可能重复」标记的结果），换取断电/重启后不丢结果。
- `consumed` 为 best-effort（仅用于停止补投），不作为成功证据。
