---
title: 后台任务回传 - Token 优化与 payload 深化方案
version: v2.11.0
last_updated: 2027-01-02
status: 已通过（自评审）
---

# Token 优化与 payload 深化方案（草案）

> 前置事实：payload 存在 **Pulse 自己的库**（`<PULSE_HOME>/pulse.db` 的 `bg_payloads`），**不读 OC SQLite**；只把 OC 的 `msg_id` 作为交叉引用存下（`bg_reports.source_message_id`），必要时接收方走 OC HTTP API 精读。v2.10.0 已实现该存储与 `bg_payload_get/list`。

## 一、目标

在不降低"终态必达/可核对"的前提下，降低每个任务在 owner 会话里消耗的 token，并减少无效 turn。

可量化目标（相对 v2.10.0 实测）：

1. 单条 `[bg-result]` 注入字符数下降 ≥ 40%；
2. 批量（≥10 并发）场景下 owner 收到的注入条数下降 ≥ 60%（聚合）；
3. 默认不产生"仅通知"的模型 turn（wake=none 默认用于非紧急）；
4. 失败诊断能力不下降（failure_class、error 原文、payload 全文仍可取）。

## 二、现状与证据

| 事实 | 证据 |
| --- | --- |
| 注入封皮约 6 行（含 hint） | `packages/core/src/bg.ts` `renderBgResult` |
| summary 上限 300 字 | `BG_SUMMARY_MAX` |
| 终态注入 `noReply:false` 必然触发 owner 一个 turn | v2.6.7 实测（见 v2.9.10 升级说明） |
| `noReply:true` 仍可能触发 turn | 同上（临时会话实测：user→assistant→idle） |
| payload 全文已落库、可按 offset/limit 取 | `bg_payloads` + `bg_payload_get` |
| 通知 400 字上限并提示"落文件" | `renderBgNotice` + `BG_NOTICE_TEXT_MAX` |
| 进度默认 off | `BGM_PROGRESS` 默认 `"off"` |

## 三、优化清单

### A. 注入面

| # | 方案 | 预期收益 | 风险/代价 |
| :-: | --- | --- | --- |
| A1 | 去掉 `[bg-result]` 的 `hint:` 行（由工具描述承担） | 每条约 -25 token | 模型可能少用 payload |
| A2 | summary 上限 300 → 120 字，全文走 payload | 每条约 -50 token | 摘要更粗，失败诊断依赖 failure_class + payload |
| A3 | 聚合：同 owner 在窗口内多条结果合成 1 条 digest（默认窗口 0 = 关闭） | N 次 → 1 次 | 延迟增加；需保证 digest 内含每个 taskId |
| A4 | `resultMode: summary \| pointer`；pointer 只注入 `taskId/payloadId/status` | 每条约 -80 token | owner 必须主动取；漏看风险 |
| A5 | heartbeat 改为一行（时长 + 步数），≤3 条后静默 | 长任务 -200~500 token | 中途可观测性下降 |
| A6 | 仅在 owner `idle` 时注入（否则排队到 idle） | 减少交叉 turn | 需要状态门控；可能延迟 |

### B. 读取面

| # | 方案 | 说明 |
| :-: | --- | --- |
| B1 | `bg_payload_view(id, {section, head, tail})` 按 markdown 标题切片 | 只取结论小节 |
| B2 | `bg_payload_grep(id, pattern)` 只回命中行 + 行号 | 查证据 |
| B3 | `bg_result_view(taskId, projection)` = `diffstat / artifacts / head(n) / section(name)` | 一次拿需要的一面 |
| B4 | 服务端动作（内容不进上下文）：`bg_payload_extract(id, "diff")` 落文件/生成 patch | 零上下文读取 |
| B5 | payload 按 sha256 去重，多 report 共用同一 id | 存储与检索 |

### C. 产生面

| # | 方案 | 说明 |
| :-: | --- | --- |
| C1 | 结论行结构化：`[pulse:done] {stage,result,evidence,pending}` 单行 JSON | 平台解析后只回字段 |
| C2 | 摘要由规则抽取（现状）+ 结构化字段优先 | 避免二次 LLM 转写 |
| C3 | 平台 ack 替代寒暄（`bg_journal` 已读/已消费） | 省整轮往返 |
| C4 | 完成后 `session.summarize` 压缩子会话 | 降低后续读取成本 |

### D. 协议面

| # | 方案 | 说明 |
| :-: | --- | --- |
| D1 | `threadId`：任务链消息共享，`bg_thread(threadId)` 一次拉全链 | 减少逐条注入 |
| D2 | 同 thread 内 progress 只保留最新 + 变更摘要 | 防刷屏 |
| D3 | `bg_notify` 幂等键 + 同内容合并 | 防重复 |
| D4 | 只有 `priority: urgent` 才 `noReply:false` | 默认零打断 |

### E. 治理

| # | 方案 | 说明 |
| :-: | --- | --- |
| E1 | 注入预算：每 owner 每小时条数/字符上限，超限转 digest 或只留 inbox | 防失控 |
| E2 | `bg_health` 暴露今日注入字符/token 估算 | 可观测调参 |
| E3 | `wake: none` 作为非紧急通知默认（只入 inbox） | 消除无谓 turn（最高 ROI） |

## 四、批次与验收

| 批次 | 内容 | 验收 |
| :-: | --- | --- |
| 0（已完成 v2.11.0） | 跨应用信箱 app_mail + 零 LLM 定时派发 + CLI/HTTP 面 | 投递→拉取→已读闭环；同一封只弹一次通知 |
| 1 | A1 + A2（失败豁免）+ B1/B3 + payload 治理 | 单条注入字符 ↓≥40%；payload 切片可读；按任务保留 5 条 |
| 2 | A3 聚合 + D1 threadId + D3 幂等合并 | 10 并发任务 owner 注入条数 ↓≥60%；线程可整链拉取 |
| 3 | A4 pointer + B4 服务端动作 + C4 summarize | pointer 模式可完成完整交付；服务端动作不产生大段上下文 |
| 4 | E1 预算 + E2 观测 + E3 显式 `wake:none` | 超限行为可观察且不丢结果；`wake:none` 不产生 assistant 消息 |

## 五、红线对照

- R1：payload 是运行态数据，不是任务定义；YAML 仍为任务唯一源。
- R3：任何优化不得把"没收到结果"误判为成功；失败仍必须 `failure_class`。
- R4：聚合/合并/pointer 均需带 taskId 或 payloadId，保证可追溯且可幂等。
- R5：丢弃/截断必须落 journal（如 `payload_pruned`、`digest_merged`）。
- R8：payload body 入库前必须走 `redactKnown`；禁止把凭据写入 payload。
- P1：时间窗口（聚合、TTL、预算）全部用注入 `now`。
- 磁盘：payload TTL 默认 7 天；上限（行数/字节）需可配，超限先删最旧并记 journal。

## 六、评审裁决（原待决问题）

> 评审通道说明：oracle 评审两次返回空输出（工具故障），改由主代理自评审，结论如下；证据锚点为 `packages/core/src/bg.ts`、`packages/daemon/src/bg.ts`、`packages/core/src/store.ts`。

| 原问题 | 裁决 | 理由 |
| --- | --- | --- |
| 1. A2 的 120 字是否够失败诊断 | **成功 120 字；失败不受限（300 字）且必须带 error 摘录** | 瘦身目标是成功路径；失败若被压缩则违反 R3「可核对」 |
| 2. A4 pointer 默认值 | **默认 `summary`，批量/脚本显式 `pointer`** | pointer 默认会让 owner 漏看终态 |
| 3. A3 聚合窗口默认 | **默认 0（关闭）**；开启时 digest 内逐条保留 `taskId/payloadId` | 聚合会掩盖独立失败；追溯优先 |
| 4. E3 `wake:none` 是否为默认 | **不设为默认**，由调用方显式指定 | 默认静默会让 HUB 长期不看 inbox；改为 `bg_health` 暴露未读数 |
| 5. C1 结构化结论是否统一 | **兼容式采纳**：`[pulse:done]` 文本继续有效，JSON 为可选增强 | 不能打断已有 prompt 契约与在跑的会话 |
| 6. payload 是否按任务保留 N 条 | **是：按任务保留最新 5 条 + 全局 TTL/字节上限** | 纯 TTL 会被高频任务撑爆 |

补充裁决：

- **A1 去掉 `hint:` 行**：采纳（工具描述已承担说明；每条约省 25 token）。
- **A5 heartbeat**：维持 opt-in，默认仍 off。
- **A6 仅 idle 注入**：不设为默认（opt-in）。owner 长期 busy 会让结果无限延迟，比多花 token 更糟。
- **payload 治理（新增）**：入库前 `redactKnown`；按任务保留最新 5 条；全局字节上限 + TTL；裁剪必须落 journal（`payload_pruned`）。

验收断言（可证伪）：单条 `renderBgResult` 字符数 ≤ 基线 60%；10 并发 + digest 开启后 owner 注入条数 ≤ 4；`wake:none` 不产生 assistant 消息。

## 七、跨应用信箱（app_mail，v2.11.0 已实现）

问题：OpenCode 与 DevEco 是两个独立进程，宿主管家都不提供「注入一轮」的 API，因此**做不到推送唤醒另一个 agent**，只能「写共享存储 + 各自在合适时机取」。

### 7.1 机制

- 表 `app_mail(id, from_app, to_app, target_kind, target_ref, body, created_at, notified_at, read_at, expires_at)`（迁移 v19）。
- 目标两种：`<app>`（如 `deveco`）或 `oc:ses_xxx`（OC 会话）。
- 入库前 `renderMailBody` 做 `redactKnown` + 截断（4000 字），TTL 7 天，已读保留上限 1000 行。
- `to=oc:ses_*` 立即转交现有 `bg_notify` 投递链（bg_notices → OC HTTP），失败仍留在 inbox 可补拉。

### 7.2 定时派发必须零 LLM

> 用户约束：DevEco 侧无法被唤醒，定时检查不得依赖 LLM（LLM 可能阻塞）。

实现：**daemon 内部 15s 定时器**（与 bg tick 同进程、纯确定性代码），对 `target_kind='app'` 且未通知的邮件：

1. 调 `spawnPlatformNotify` 弹系统通知（人可见，agent 阻塞也能看到）；
2. 置 `notified_at`（同一封只弹一次，`maxPerTick=5` 防刷屏）；
3. 邮件保持未读，供下次拉取。

全程无 runner、无 LLM、无任务定义（不落 YAML），因此不涉及 R1/R2；失败只记 `mail.notify_error`（R5）。

### 7.3 消费侧形态

| 侧 | 取法 | 延迟 |
| --- | --- | --- |
| OC agent | `to=oc:ses_*` 走 bg_notify 注入 | 秒级 |
| OC/DevEco 人工或脚本 | `pulse mail pull --app <app>` | 即时 |
| DevEco agent（本代理） | 每轮开头 `pulse mail pull --app deveco`（一条 bash） | 下一轮 |

接口：`POST /mail/send`、`GET /mail/pull?app=&limit=&peek=1`、`GET /mail/counts`，均需 owner token。

