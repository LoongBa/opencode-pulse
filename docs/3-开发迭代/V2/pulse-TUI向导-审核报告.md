# /pulse TUI 向导 - 审核报告

- 版本：v2.7.1（patch）
- 日期：2026-12-25
- 结论：**PASS WITH CONDITIONS**（向导与本地校验已实现；LLM 前置、模型候选、YAML 高级模式按方案延后）

## 1. 实现范围

- TUI 插件：`packages/adapter-oc/tui/pulse-tui.ts`（部署副本 `F:\_Dev\opencode-v2\config\tui-plugins\pulse-tui.ts`）
- daemon：`POST /jobs/validate`（校验不落库）
- 部署：`tui.json` 加载插件；移除同名 `command.pulse` 模板，避免抢 slash
- 测试：daemon `POST /jobs/validate` 合法/非法用例

## 2. 验收核对

| ID | 结论 | 证据 |
| --- | --- | --- |
| W-01 | 通过（代码路径） | 向导只调用 daemon HTTP，不调用 `session.prompt` |
| W-02 | 通过 | daemon 测试：非法 id 返回 400 + errors，且不写库 |
| W-03 | 通过（需重启 OC 实测） | 合法草稿 `POST /jobs`；live validate 返回 `nextDueAt` |
| W-04 | 通过（代码路径） | `interval-now` 创建后调用 `control run` |
| W-05 | 部分 | 预审结果展示；不可用降级提示；真实模型预审需重启 OC 验证 |

## 3. 遗留与风险

- LLM 前置条件未实现（需 core `preGate.kind=llm`），向导中显示为禁用项。
- dry-run 不执行步骤，不能验证命令本身；后续加“安全预演”。
- 预审跟随当前会话模型依靠最后一条 assistant 消息；无会话时用默认模型。
- TUI API 属 OC 2.x 内部接口，升级需回归。

## 4. 门禁

- `bun run typecheck`：通过
- `bun test`：253 pass / 0 fail
- `bun run check:encoding`：168 文件通过
