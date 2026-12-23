import { validateJob } from "./spec.ts";
import type { PulseJob } from "./types.ts";

export interface JobTemplate {
  name: string;
  title: string;
  description: string;
  build: (id: string) => PulseJob;
}

function build(name: string, id: string, raw: Record<string, unknown>): PulseJob {
  const result = validateJob({ ...raw, id, name: raw.name ?? id });
  if (!result.ok || !result.job) {
    throw new Error(`模板 ${name} 生成的任务不合法：${result.errors.join("; ")}`);
  }
  return result.job;
}

const BASE_DELIVERY = { silentOnNoop: true, channels: ["session_only", "desktop"] };
const BASE_GUARD = { maxConsecutiveFailures: 3 };
const BASE_RETENTION = { history: "30d", artifacts: "7d" };

export const JOB_TEMPLATES: Record<string, JobTemplate> = {
  "daily-report": {
    name: "daily-report",
    title: "每日简报",
    description: "每天 08:00 汇总昨日提交；无新提交时 preGate 不唤醒模型",
    build: (id) =>
      build("daily-report", id, {
        specVersion: 1,
        requires: ["git"],
        trigger: { kind: "cron", cron: "0 8 * * *", catchUp: false, overlap: "skip" },
        preGate: { command: "git log --since=yesterday --oneline", triggerOn: "output_changed", timeoutSec: 30 },
        pipeline: [
          {
            id: "summary",
            runner: "llm",
            prompt: "先运行 `git log --since=yesterday --oneline`，再写 5 条以内的昨日提交摘要。",
            session: "new",
            timeoutSec: 300,
          },
        ],
        guard: BASE_GUARD,
        delivery: BASE_DELIVERY,
        retention: BASE_RETENTION,
      }),
  },
  "loop-fix-tests": {
    name: "loop-fix-tests",
    title: "修测试自修正循环",
    description: "每 5 分钟探测测试；仅在测试失败时起模型修，修完以同一命令做硬验收",
    build: (id) =>
      build("loop-fix-tests", id, {
        specVersion: 1,
        requires: ["pnpm"],
        trigger: { kind: "interval", intervalSec: 300, catchUp: false, overlap: "skip" },
        preGate: { command: "pnpm test --silent", triggerOn: "non_zero", timeoutSec: 120 },
        pipeline: [
          {
            id: "fix",
            runner: "llm",
            prompt: "先运行 `pnpm test` 复现失败，再以最小改动修复实现（不要改测试断言）。",
            session: "new",
            timeoutSec: 900,
          },
          {
            id: "verify",
            runner: "shell",
            command: "pnpm test --silent",
            dependsOn: ["fix"],
            gate: true,
            timeoutSec: 600,
          },
        ],
        guard: { ...BASE_GUARD, maxIterations: 8, expiresAt: new Date(Date.now() + 24 * 3600_000).toISOString() },
        delivery: BASE_DELIVERY,
        retention: BASE_RETENTION,
      }),
  },
  "health-check": {
    name: "health-check",
    title: "本地健康巡检",
    description: "每 5 分钟请求一次本地健康接口，非 200 时通知；全程 0 Token",
    build: (id) =>
      build("health-check", id, {
        specVersion: 1,
        trigger: { kind: "interval", intervalSec: 300, catchUp: false, overlap: "skip" },
        pipeline: [
          {
            id: "probe",
            runner: "http",
            timeoutSec: 20,
            http: { url: "http://127.0.0.1:3000/health", expectStatus: [200] },
          },
        ],
        guard: BASE_GUARD,
        delivery: BASE_DELIVERY,
        retention: BASE_RETENTION,
      }),
  },
  "dep-bump": {
    name: "dep-bump",
    title: "依赖升级检查",
    description: "每周一 07:30 检查过期依赖；无过期则不起模型",
    build: (id) =>
      build("dep-bump", id, {
        specVersion: 1,
        requires: ["npm"],
        trigger: { kind: "cron", cron: "30 7 * * 1", catchUp: false, overlap: "skip" },
        preGate: { command: "npm outdated --json", triggerOn: "non_zero", timeoutSec: 120 },
        pipeline: [
          {
            id: "bump",
            runner: "llm",
            prompt: "先运行 `npm outdated` 看清可升级项，再升级可安全升级的小版本依赖、运行测试并列出变更。",
            session: "new",
            timeoutSec: 1800,
          },
          {
            id: "verify",
            runner: "shell",
            command: "npm test --silent",
            dependsOn: ["bump"],
            gate: true,
            timeoutSec: 900,
          },
        ],
        guard: { ...BASE_GUARD, maxIterations: 4 },
        delivery: BASE_DELIVERY,
        retention: BASE_RETENTION,
      }),
  },
  "pr-review-watch": {
    name: "pr-review-watch",
    title: "PR 变化盯盘",
    description: "每 15 分钟检查 open PR 列表；列表变化时生成 review 摘要",
    build: (id) =>
      build("pr-review-watch", id, {
        specVersion: 1,
        requires: ["gh"],
        trigger: { kind: "interval", intervalSec: 900, catchUp: false, overlap: "skip" },
        preGate: { command: "gh pr list --state open --json number,title", triggerOn: "output_changed", timeoutSec: 60 },
        pipeline: [
          {
            id: "review",
            runner: "llm",
            prompt: "运行 `gh pr list --state open --json number,title,author`，指出需要我处理的条目与风险。",
            session: "new",
            timeoutSec: 600,
          },
        ],
        guard: { ...BASE_GUARD, maxIterations: 6 },
        delivery: BASE_DELIVERY,
        retention: BASE_RETENTION,
      }),
  },
};

export function listTemplates(): Array<{ name: string; title: string; description: string }> {
  return Object.values(JOB_TEMPLATES).map(({ name, title, description }) => ({ name, title, description }));
}

export function createJobFromTemplate(templateName: string, id: string): PulseJob {
  const template = JOB_TEMPLATES[templateName];
  if (!template) throw new Error(`未知模板：${templateName}（可用：${Object.keys(JOB_TEMPLATES).join(", ")}）`);
  return template.build(id);
}
