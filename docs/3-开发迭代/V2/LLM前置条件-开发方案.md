---
title: 驱动与协议 - 开发方案（LLM 前置条件与模型选择）
version: v2.8.0
summary: preGate.kind=llm + /pulse 向导模型候选
last_updated: 2026-12-25
status: 活跃
subsystem: 发布级（V2）
base_arch_version: v3.1 总纲
---

# 驱动与协议 - 开发方案（LLM 前置条件与模型选择）

## 一、目标

1. 新增 `preGate.kind: "llm"`：用 LLM 判断是否继续，只认 `PASS`/`FAIL`。
2. `/pulse` 向导支持 LLM 前置条件，并可为 LLM 执行选择模型（默认跟随默认模型）。

## 二、范围

| 切片 | 内容 |
| :-: | --- |
| S1 类型 | `PreGateSpec` 改为 command/llm 判别联合；旧配置缺省 `kind=command` |
| S2 校验 | llm 必填 prompt；timeout 1-600；可选 model.primary/fallback |
| S3 运行时 | `runPreGate` LLM 分支：无 bridge → 明确失败（不放行）；输出同时含 FAIL 视为失败；异常记 `pregate_llm_error` |
| S4 向导 | 前置条件启用 LLM 选项；LLM 执行前可选模型（来自 provider 列表） |
| S5 文档 | 验收 V-33；README/看板/变更记录 |

## 三、不包含

- 预审模型候选（只做执行模型候选）
- YAML 高级编辑模式
- LLM 前置结果缓存/去重

## 四、约束

- R2：LLM 前置属于“必须模型判断”的显式配置，仍需用户主动选择。
- R3：LLM 判断失败/异常 → 跳过（skipped/pregate），不伪造成功。
- R8：prompt 与输出进入 run 记录前按既有脱敏策略处理；日志不打印 secret。

## 五、验收

| ID | 条件 |
| --- | --- |
| L-01 | 缺失 prompt 的 llm preGate 被规格校验拒绝 |
| L-02 | 输出 PASS → 继续；FAIL → skipped(pregate)；无 bridge → 明确失败 |
| L-03 | `/pulse` 可选 LLM 前置并填提示词 |
| L-04 | LLM 执行可选择模型，未选则不写 model |

## 六、变更记录

| 日期 | 版本 | 变更 |
| --- | --- | --- |
| 2026-12-25 | v2.8.0 | 初版 |