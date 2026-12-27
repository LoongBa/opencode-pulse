---
title: 驱动与协议 - 开发方案（/pulse TUI 向导）
version: v2.7.1
summary: /pulse 对话框向导：本地填表、校验、可选 LLM 预审与创建
last_updated: 2026-12-25
status: 活跃
subsystem: 发布级（V2）
base_arch_version: v3.1 总纲
---

# 驱动与协议 - 开发方案（/pulse TUI 向导）

## 一、目标

`/pulse` 不再把自然语言发给 LLM，而是打开 TUI 对话框填表；填完后本地校验，默认可选 LLM 预审，再创建任务。

## 二、范围

| 切片 | 内容 |
| :-: | --- |
| S1 向导 | 任务形态（间隔·首轮不跑/首轮跑、cron、手动）→ id/名称 → 参数 → 前置条件 → 执行内容 |
| S2 本地校验 | daemon 新增 `POST /jobs/validate`（不落库）；向导失败返回 errors |
| S3 创建 | `POST /jobs`；首轮立即运行走 `/jobs/:id/control` |
| S4 LLM 预审 | 默认开；新建预审会话，跟随当前会话模型，要求返回 JSON issues；可跳过 |
| S5 模拟 | 可选 dry-run 后创建（dry-run 不落库、不执行步骤） |
| S6 部署 | TUI 插件 `packages/adapter-oc/tui/pulse-tui.ts`；OC v2 `tui.json` 引用；移除同名模板命令 |

## 三、不包含（下一版）

- LLM 前置条件（`preGate.kind=llm`，需 core 引擎改造）
- 预审模型候选选择、直接编辑 YAML 高级模式
- 真正的“命令预演”（dry-run 不执行步骤）

## 四、约束

- 填表与创建不经过 LLM；LLM 只在预审阶段按需调用。
- 预审失败/不可用不阻塞创建，但必须显示原因。
- 创建成功后写 YAML（真相源），daemon 同步 DB。

## 五、验收

| ID | 条件 |
| --- | --- |
| W-01 | `/pulse` 打开对话框，选择形态并填表，不产生 LLM 调用 |
| W-02 | 非法 cron/id 被 `/jobs/validate` 拒绝并显示 errors |
| W-03 | 合法草稿创建成功，`pulse list` 可见 |
| W-04 | 选“首轮立即运行”后创建即触发一次 |
| W-05 | 预审可用时展示 issues；不可用时提示并允许继续 |

## 六、变更记录

| 日期 | 版本 | 变更 |
| --- | --- | --- |
| 2026-12-25 | v2.7.1 | 初版 |
