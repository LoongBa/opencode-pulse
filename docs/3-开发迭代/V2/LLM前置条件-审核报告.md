# LLM 前置条件与模型选择 - 审核报告

- 版本：v2.8.0（minor）
- 日期：2026-12-25
- 结论：**PASS**（本地测试与门禁通过；TUI 交互需重启 OC 实测）

## 1. 实现

- `packages/core/src/types.ts`：`PreGateSpec` 判别联合
- `packages/core/src/spec.ts`：llm preGate 校验（prompt/model/timeout），旧配置默认 command
- `packages/core/src/pregate.ts`：LLM 分支（PASS/FAIL、无 bridge、异常分类）
- `packages/adapter-oc/tui/pulse-tui.ts`：LLM 前置选项 + 执行模型候选
- 测试：`packages/core/test/v28.test.ts`

## 2. 验收

| ID | 结论 | 证据 |
| --- | --- | --- |
| L-01 | 通过 | spec 单测：缺 prompt 报错 |
| L-02 | 通过 | PASS hit=true；FAIL hit=false；无 bridge reason=pregate_llm_unavailable |
| L-03 | 通过（代码） | 向导新增“LLM 判断”分支 |
| L-04 | 通过（代码） | 模型列表来自 `api.state.provider`，可选“跟随默认模型” |

## 3. 风险与遗留

- LLM 前置会消耗 token，且每次到点都判断；后续可加 result cache/频率护栏。
- 模型候选依赖 OC provider 结构，升级需回归。
- dry-run 仍跳过 preGate（既有行为）。
- YAML 高级编辑、预审模型候选未实现。

## 4. 门禁

- typecheck 通过；`bun test` 256 pass；encoding 171 文件通过。