import { homedir } from "node:os";
import { join } from "node:path";
import {
  Store,
  builtinRunner,
  computeNextDue,
  createPulseTools,
  createGovernedNotifier,
  describeCron,
  executeJob,
  httpRunner,
  jobToYaml,
  loadJobsFromDirs,
  llmRunner,
  nextCronRuns,
  redactKnown,
  saveJobFile,
  shellRunner,
  validateJob,
} from "@pulse/core";
import type { EngineDeps, LlmBridge, LogFn, PulseJob, PulseToolService, RunnerKind } from "@pulse/core";
import { buildDriverForJob, createDriverBridge, defaultExec } from "@pulse/drivers";
import { parseLoopInvocation } from "./loop-parse.ts";
import { createBgTools, createHttpBgToolService, resolveDaemonEndpoint } from "./bg-tools.ts";
import type { OcCommandContext, OcPluginApi } from "./loop-parse.ts";
export type { OcCommandContext, OcCommandDefinition, OcPluginApi, OcToolDefinition } from "./loop-parse.ts";
export { parseLoopInvocation } from "./loop-parse.ts";
export type { LoopInvocation } from "./loop-parse.ts";
export * from "./oc-v2.ts";
export * from "./bg-tools.ts";

export interface PulseRuntimeOptions {
  home?: string;
  workdir?: () => string;
  llm?: LlmBridge;
  log?: LogFn;
  now?: () => number;
  secrets?: string[];
}

export interface PulseRuntime {
  store: Store;
  home: string;
  jobsDir: string;
  repoJobsDir: () => string;
  loadJobs: () => PulseJob[];
  saveJob: (job: PulseJob) => void;
  execute: (job: PulseJob, options?: { dryRun?: boolean }) => Promise<unknown>;
  deps: EngineDeps;
}

export function createPulseRuntime(options: PulseRuntimeOptions = {}): PulseRuntime {
  const home = options.home ?? process.env.PULSE_HOME ?? join(homedir(), ".config", "opencode", "pulse");
  const jobsDir = join(home, "jobs");
  const now = options.now ?? (() => Date.now());
  const workdir = options.workdir ?? (() => process.cwd());
  const secrets = options.secrets ?? [];
  const log: LogFn =
    options.log ??
    ((level, event, fields) => {
      process.stderr.write(`${level} ${event}${fields ? ` ${redactKnown(JSON.stringify(fields), secrets)}` : ""}\n`);
    });
  const store = new Store(process.env.PULSE_DB ?? join(home, "pulse.db"));
  const repoJobsDir = (): string => join(workdir(), ".pulse", "jobs");
  const runners: Partial<Record<RunnerKind, typeof shellRunner>> = {
    shell: shellRunner,
    builtin: builtinRunner,
    http: httpRunner,
    llm: llmRunner,
  };
  const deps: EngineDeps = {
    now,
    store,
    runners,
    llm: options.llm,
    llmFor: (job) => {
      if (options.llm) return { bridge: options.llm };
      const selection = buildDriverForJob(job, defaultExec);
      if (selection.error || !selection.driver) return { error: selection.error ?? "driver 未解析" };
      const bridgeLog = (event: string, fields?: Record<string, unknown>): void => log("info", event, fields);
      return { bridge: createDriverBridge({ driver: selection.driver, log: bridgeLog }) };
    },
    log,
    notify: createGovernedNotifier({ store, log, now, secrets }),
    workdir,
    artifactsRoot: join(home, "artifacts"),
    env: process.env as Record<string, string>,
    secrets,
  };

  const loadJobs = (): PulseJob[] => loadJobsFromDirs([repoJobsDir(), jobsDir]).jobs;

  const sync = (job: PulseJob): void => {
    store.upsertJob(job, jobToYaml(job), computeNextDue(job, now()), now());
  };

  return {
    store,
    home,
    jobsDir,
    repoJobsDir,
    deps,
    loadJobs,
    saveJob: (job) => {
      saveJobFile(jobsDir, job);
      sync(job);
    },
    execute: async (job, execOptions) => executeJob(job, deps, { dryRun: execOptions?.dryRun === true, triggerKind: "manual" }),
  };
}

function summarizeJobs(runtime: PulseRuntime): Array<Record<string, unknown>> {
  const jobs = runtime.loadJobs();
  return jobs.map((job) => {
    const row = runtime.store.getJobRow(job.id);
    return {
      id: job.id,
      name: job.name,
      trigger: job.trigger.kind,
      status: row?.status ?? job.status,
      nextDueAt: row?.next_due_at ?? computeNextDue(job, Date.now()),
      todayTokens: runtime.store.sumTokensSince(job.id, new Date().setHours(0, 0, 0, 0)),
    };
  });
}

function findJob(runtime: PulseRuntime, id: string): PulseJob {
  const job = runtime.loadJobs().find((item) => item.id === id);
  if (!job) throw new Error(`找不到任务：${id}`);
  return job;
}

function setStatus(runtime: PulseRuntime, id: string, status: PulseJob["status"]): void {
  const job = findJob(runtime, id);
  runtime.store.updateJobState(id, { status, nextDueAt: status === "active" ? computeNextDue(job, Date.now()) : null }, Date.now());
}

function createLoopJobFrom(invocation: ReturnType<typeof parseLoopInvocation>, context: OcCommandContext, runtime: PulseRuntime): PulseJob {
  const id = `loop-${Date.now().toString(36)}`;
  const raw: unknown = {
    specVersion: 1,
    id,
    name: id,
    enabled: true,
    trigger: {
      kind: invocation.idleAware ? "adaptive" : "interval",
      intervalSec: invocation.intervalSec,
      idleAware: invocation.idleAware,
      catchUp: false,
      overlap: "skip",
    },
    preGate: invocation.preGateCommand
      ? { command: invocation.preGateCommand, triggerOn: invocation.preGateTriggerOn ?? "non_zero", timeoutSec: 30 }
      : undefined,
    pipeline: [
      {
        id: "fix",
        runner: "llm",
        prompt: invocation.prompt,
        model: invocation.model ? { primary: invocation.model } : undefined,
        session: context.sessionId ? "reuse" : "new",
        sessionId: context.sessionId,
        timeoutSec: 900,
      },
      ...(invocation.verifyCommand
        ? [
            {
              id: "verify",
              runner: "shell",
              command: invocation.verifyCommand,
              dependsOn: ["fix"],
              gate: true,
              timeoutSec: 600,
            },
          ]
        : []),
    ],
    guard: {
      maxIterations: invocation.maxIterations,
      expiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
      maxConsecutiveFailures: 3,
      maxRunRetries: 0,
    },
    delivery: { silentOnNoop: true, channels: ["session_only", "desktop"] },
    grants: {},
    retention: { history: "30d", artifacts: "7d" },
  };
  const result = validateJob(raw);
  if (!result.ok || !result.job) throw new Error(`loop 任务不合法：${result.errors.join("; ")}`);
  runtime.saveJob(result.job);
  return result.job;
}

const HELP_TEXT = [
  "pulse status | pause <id> | resume <id> | run <id> [--dry] | logs <id> [n] | explain <cron> | doctor",
  "示例：/loop 3m --verify \"pnpm test\" --max 8 修复剩余类型与单测报错",
].join("\n");

export function registerPulsePlugin(api: OcPluginApi, runtime: PulseRuntime): void {
  api.command({
    name: "loop",
    description: "启动自修正循环：/loop 3m --verify \"pnpm test\" --max 8 <任务>",
    handler: async (input, context) => {
      try {
        const invocation = parseLoopInvocation(input);
        const job = createLoopJobFrom(invocation, context, runtime);
        return `已创建 ${job.id}：每 ${invocation.intervalSec}s，最多 ${invocation.maxIterations} 轮${invocation.verifyCommand ? `，验收 \`${invocation.verifyCommand}\`` : ""}`;
      } catch (error) {
        return `创建失败：${(error as Error).message}\n${HELP_TEXT}`;
      }
    },
  });

  api.command({
    name: "pulse",
    description: "任务面板：status / pause / resume / run / logs / retry / explain / doctor",
    handler: async (input) => {
      const parts = input.trim().split(/\s+/).filter((item) => item.length > 0);
      const sub = parts[0] ?? "status";
      try {
        if (sub === "status" || sub === "list") {
          const rows = summarizeJobs(runtime);
          if (rows.length === 0) return "暂无任务";
          return rows
            .map(
              (row) =>
                `${row.id} | ${row.trigger} | ${row.status} | next=${row.nextDueAt ? new Date(Number(row.nextDueAt)).toISOString() : "-"} | tokens=${row.todayTokens}`,
            )
            .join("\n");
        }
        if (sub === "pause" || sub === "stop") {
          const id = parts[1];
          if (!id) return "用法：/pulse pause <id>";
          setStatus(runtime, id, "paused");
          return `已暂停 ${id}`;
        }
        if (sub === "resume") {
          const id = parts[1];
          if (!id) return "用法：/pulse resume <id>";
          setStatus(runtime, id, "active");
          return `已恢复 ${id}`;
        }
        if (sub === "run") {
          const id = parts[1];
          if (!id) return "用法：/pulse run <id> [--dry]";
          const job = findJob(runtime, id);
          const outcome = (await runtime.execute(job, { dryRun: parts.includes("--dry") })) as {
            runId: string;
            status: string;
            steps: Array<{ stepId: string; status: string; errorMessage?: string }>;
          };
          const stepText = outcome.steps.map((step) => `${step.stepId}=${step.status}`).join(", ");
          return `${outcome.runId} ${outcome.status}${stepText ? ` (${stepText})` : ""}`;
        }
        if (sub === "logs") {
          const id = parts[1];
          if (!id) return "用法：/pulse logs <id> [limit]";
          const limit = Number(parts[2] ?? 10);
          const runs = runtime.store.listRuns(id, Number.isFinite(limit) ? limit : 10);
          if (runs.length === 0) return "无运行记录";
          return runs
            .map((run) => `${run.id.slice(0, 8)} | ${run.status} | attempt=${run.attemptNo} | ${run.summary ?? ""}`)
            .join("\n");
        }
        if (sub === "retry") {
          const runId = parts[1];
          if (!runId) return "用法：/pulse retry <run-id>";
          const run = runtime.store.getRun(runId);
          if (!run) return `找不到运行记录 ${runId}`;
          const job = findJob(runtime, run.jobId);
          const outcome = (await executeJob(job, runtime.deps, {
            scheduledAt: run.startedAt,
            attemptNo: run.attemptNo + 1,
            parentRunId: run.id,
            resumeFromStep: run.resumeFromStep ?? undefined,
            triggerKind: run.triggerKind,
          })) as { runId: string; status: string };
          return `retry ${outcome.runId} ${outcome.status}`;
        }
        if (sub === "explain") {
          const expr = parts.slice(1).join(" ");
          if (!expr) return "用法：/pulse explain \"1 12 * * *\"";
          const next = nextCronRuns(expr, Date.now(), 5)
            .map((at) => new Date(at).toISOString())
            .join("\n");
          return `${describeCron(expr)}\n下次：\n${next}`;
        }
        if (sub === "doctor") {
          const rows = summarizeJobs(runtime);
          const tripped = rows.filter((row) => row.status === "tripped");
          return `任务 ${rows.length} 个，tripped ${tripped.length} 个${tripped.length ? `：${tripped.map((row) => row.id).join(", ")}` : ""}`;
        }
        return HELP_TEXT;
      } catch (error) {
        return `执行失败：${(error as Error).message}`;
      }
    },
  });

  const toolService: PulseToolService = {
    listJobs: () => summarizeJobs(runtime),
    createJob: (input) => {
      const id = String(input.id ?? "");
      const prompt = String(input.prompt ?? "");
      const kind = String(input.kind ?? "interval");
      const pipeline: unknown[] = [
        {
          id: "task",
          runner: "llm",
          prompt,
          model: input.model ? { primary: String(input.model) } : undefined,
          session: input.sessionId ? "reuse" : "new",
          sessionId: input.sessionId,
          timeoutSec: 900,
        },
      ];
      if (input.verifyCommand) {
        pipeline.push({
          id: "verify",
          runner: "shell",
          command: String(input.verifyCommand),
          dependsOn: ["task"],
          gate: true,
          timeoutSec: 600,
        });
      }
      const raw: unknown = {
        specVersion: 1,
        id,
        name: input.name ? String(input.name) : id,
        workspace: input.workspace ?? "repo",
        driver: input.driver,
        driverCommand: input.driverCommand,
        enabled: true,
        trigger: {
          kind,
          cron: input.cron,
          intervalSec: input.intervalSec,
          event: input.eventType
            ? { type: input.eventType, pattern: input.eventPattern, path: input.eventPath }
            : undefined,
          catchUp: false,
          overlap: "skip",
        },
        preGate: input.preGateCommand
          ? { command: String(input.preGateCommand), triggerOn: input.preGateTriggerOn ?? "non_zero", timeoutSec: 30 }
          : undefined,
        pipeline,
        guard: { maxIterations: input.maxIterations ?? 8, maxConsecutiveFailures: 3, maxRunRetries: 0 },
        delivery: {
          silentOnNoop: true,
          channels: ["session_only"],
          digestEveryMin: input.digestEveryMin === undefined ? undefined : Number(input.digestEveryMin),
        },
        grants: {},
        retention: { history: "30d", artifacts: "7d" },
      };
      const result = validateJob(raw);
      if (!result.ok || !result.job) return { ok: false, errors: result.errors };
      runtime.saveJob(result.job);
      return { ok: true, id: result.job.id, nextDueAt: computeNextDue(result.job, Date.now()) };
    },
    control: async (input) => {
      if (input.action === "retry") {
        const runId = String(input.runId ?? "");
        const run = runtime.store.getRun(runId);
        if (!run) return { ok: false, error: `找不到运行记录 ${runId}` };
        const job = findJob(runtime, run.jobId);
        const outcome = (await executeJob(job, runtime.deps, {
          scheduledAt: run.startedAt,
          attemptNo: run.attemptNo + 1,
          parentRunId: run.id,
          resumeFromStep: input.rerun === true ? undefined : String(input.from ?? run.resumeFromStep ?? ""),
          triggerKind: run.triggerKind,
        })) as { runId: string; status: string };
        return { ok: true, runId: outcome.runId, status: outcome.status };
      }
      if (input.action === "trigger-event") {
        const jobId = String(input.jobId ?? input.id ?? "");
        const job = findJob(runtime, jobId);
        if (job.trigger.kind !== "event") return { ok: false, error: "该任务不是 event 触发类型" };
        const outcome = (await executeJob(job, runtime.deps, { triggerKind: "event" })) as {
          runId: string;
          status: string;
        };
        return { ok: true, runId: outcome.runId, status: outcome.status };
      }
      const id = String(input.id ?? "");
      if (!id) return { ok: false, error: "缺少 id" };
      if (input.action === "pause" || input.action === "stop") {
        setStatus(runtime, id, "paused");
        return { ok: true };
      }
      if (input.action === "resume") {
        setStatus(runtime, id, "active");
        return { ok: true };
      }
      if (input.action === "run" || input.action === "dry-run") {
        const job = findJob(runtime, id);
        const outcome = (await runtime.execute(job, { dryRun: input.action === "dry-run" })) as {
          runId: string;
          status: string;
          steps: Array<{ stepId: string; status: string }>;
        };
        return { ok: true, runId: outcome.runId, status: outcome.status, steps: outcome.steps };
      }
      return { ok: false, error: `未知动作：${input.action}` };
    },
    logs: (id, limit) => {
      const runs = runtime.store.listRuns(id, limit);
      return runs.map((run) => ({
        runId: run.id,
        status: run.status,
        attemptNo: run.attemptNo,
        startedAt: run.startedAt,
        tokens: run.tokensIn + run.tokensOut,
        summary: run.summary,
        steps: runtime.store.listSteps(run.id).map((step) => ({
          stepId: step.stepId,
          status: step.status,
          exitCode: step.exitCode,
          errorMessage: step.errorMessage,
        })),
      }));
    },
    doctor: () => {
      const loaded = loadJobsFromDirs([runtime.repoJobsDir(), runtime.jobsDir]);
      const rows = summarizeJobs(runtime);
      return {
        home: runtime.home,
        jobs: rows,
        errors: loaded.errors,
        tripped: rows.filter((row) => row.status === "tripped").map((row) => row.id),
      };
    },
  };

  for (const tool of createPulseTools(toolService)) api.tool(tool);

  const endpoint = resolveDaemonEndpoint(process.env, runtime.home);
  if (endpoint) {
    const bgService = createHttpBgToolService({ endpoint, home: runtime.home });
    for (const tool of createBgTools(bgService)) api.tool(tool);
  }
}
