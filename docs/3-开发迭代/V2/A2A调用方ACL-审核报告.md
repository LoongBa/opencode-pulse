# A2A 调用方 ACL - 审核报告

- 版本：v2.6.0（minor）
- 日期：2026-12-25
- 复核方式：独立只读代码复核（code-reviewer）+ 主代理修复 + 全量门禁复跑
- 结论：**PASS**（初评 PASS WITH CONDITIONS，条件项已全部闭环）

## 0. 复核范围

- `packages/core/src/types.ts`：`a2aCallers?: string[]`
- `packages/core/src/spec.ts`：字段类型与跨字段校验
- `packages/core/src/store.ts`：迁移 v9 `exposures.allowed_callers`、exposures 写入/读取
- `packages/core/src/reconcile.ts`：exposures 同步透传 `allowedCallers`
- `packages/daemon/src/a2a.ts`：`ctx.caller`、ACL 门禁、`-32004`、完成日志 caller
- `packages/daemon/src/server.ts`：`PULSE_A2A_TOKENS` 解析、`resolveCaller`、401、caller 注入
- 测试：`packages/daemon/test/daemon.test.ts`（ACL 全链路）、`packages/core/test/spec.test.ts`（负向校验）、`packages/core/test/v243.test.ts`（allowed_callers 读取）、`packages/core/test/v2-regression.test.ts`（迁移 v9）

## 1. 初评结论与条件项

初评 **PASS WITH CONDITIONS**，条件项均已在收口前修复：

| # | 严重度 | 问题 | 修复 |
|:-:|:-:|:--|:--|
| 1 | MAJOR | 非数组/含非字符串的 `a2aCallers` 被静默忽略，配置笔误时 fail-open | `spec.ts` 增加显式报错「a2aCallers 必须是字符串数组」 |
| 2 | MAJOR | 规格负向校验无单测（空串 / 非 a2a / 非法类型） | `spec.test.ts` 新增 3 条断言，删除对应分支会变红 |
| 3 | MAJOR | `allowed_callers` 只写不读，不可观测 | `listExposures` 返回 `allowedCallers`，`v243.test.ts` 断言写入值 |
| 4 | MINOR | AA-02 未断言「不建 a2a task」 | 新增 `findA2aTaskByMessageId(...) === null` |
| 5 | MINOR | `resolveCaller(req) ?? "owner"` 存在 fail-open 回退 | 改为 `null` 即 401，去掉默认 owner |
| 6 | MINOR | token 解析按 `:` 全量切分、静默跳过非法条目 | `indexOf(":")` 切分、secret trim、非法条目 warn 日志（不含明文） |
| 8 | INFO | `PULSE_A2A_TOKENS` 可映射保留名 `owner` 绕过 ACL | 解析时拒绝 `owner` 并告警 |
| 9 | INFO | 非法 `x-pulse-token` 遮蔽合法 Bearer | 依次尝试两路凭据取首个可用身份 |

## 2. 双向有效性（改坏会红）

| 修复点 | 变异证据 |
|:--|:--|
| token→caller 解析 | 移除映射：agent-a 变 401 |
| ACL 门禁 | 删除 `a2a.ts` 门禁：agent-b 放行，`-32004` 断言失败 |
| 未知 token | 无映射 → 401 |
| owner 旁路 | daemon token → owner → 放行 |
| 未声明 a2aCallers | 任意已认证 caller 可调用 |
| 迁移 v9 | `[1..9]` 断言失败 |
| 规格负向 | 空串/非 a2a/非法类型三条均变红 |
| allowed_callers | 删除写入 → `listExposures` 断言失败 |

## 3. 红线核对

- R3 / R5 / R6 / R8：通过。门禁先于建 task 与配额；拒绝路径返回 `-32004`；日志仅记 caller 名。
- R7：ACL 逻辑位于 daemon，core 仅类型/校验/存储，无反向依赖。
- P7：非法类型改 fail-close，无静默回退。

## 4. 遗留风险（已登记，不阻塞）

- `tasks/get` / `tasks/cancel` 未做任务级 caller 校验（方案范围仅 send/stream），后续版本评估。
- `allowed_callers` 当前作为审计列持久化，daemon ACL 仍以 YAML 为准（单一真相源 R1）。

## 5. 门禁结果

- `bun run typecheck`：通过
- `bun test`：241 pass / 0 fail
- `bun run check:encoding`：162 文件通过
