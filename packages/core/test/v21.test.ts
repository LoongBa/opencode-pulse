import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Store } from "../src/store.ts";
import { executeJob } from "../src/engine.ts";
import { shellRunner } from "../src/runners/shell.ts";
import { builtinRunner } from "../src/runners/builtin.ts";
import { Scheduler } from "../src/scheduler.ts";
import { createGovernedNotifier, parseQuietHours } from "../src/notify-governance.ts";
import { createWorktree } from "../src/worktree.ts";
import { makeDeps, makeJob, tempDir } from "./helpers.ts";
import type { Runner } from "../src/types.ts";

function gitInit(repo: string): void {
  const run = (args: string[]): void => {
    const proc = Bun.spawnSync({ cmd: ["git", ...args], cwd: repo, stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  };
  run(["init"]);
  run(["config", "user.email", "t@example.com"]);
  run(["config", "user.name", "tester"]);
  writeFileSync(join(repo, "seed.txt"), "seed", "utf8");
  run(["add", "."]);
  run(["commit", "-m", "init"]);
}

describe("v2.1 worktree 会话（J-03/J-04）", () => {
  test("workspace=worktree 在 worktree 内执行，discard 后清理", async () => {
    const repo = tempDir("pulse-wt-repo-");
    gitInit(repo);
    const store = new Store(":memory:");
    const job = makeJob({
      workspace: "worktree",
      guard: { maxConsecutiveFailures: 3, onPass: "discard" },
      pipeline: [{ id: "write", runner: "shell", command: "echo made > made.txt", timeoutSec: 20 }],
    });
    const deps = makeDeps(store, { shell: shellRunner, builtin: builtinRunner }, { workdir: () => repo });
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, deps, { scheduledAt: Date.now() });
    expect(outcome.status).toBe("succeeded");
    expect(existsSync(join(repo, "made.txt"))).toBe(false);
    const steps = store.listSteps(outcome.runId);
    const stdoutRef = steps[0]?.stdoutRef;
    expect(stdoutRef).toBeTruthy();
    store.close();
  });

  test("非 git 目录创建 worktree 失败 → failed(config) 且主目录无写入", async () => {
    const dir = tempDir("pulse-wt-nogit-");
    const store = new Store(":memory:");
    const job = makeJob({
      workspace: "worktree",
      pipeline: [{ id: "write", runner: "shell", command: "echo made > made.txt", timeoutSec: 20 }],
    });
    const deps = makeDeps(store, { shell: shellRunner }, { workdir: () => dir });
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, deps, { scheduledAt: Date.now() });
    expect(outcome.status).toBe("failed");
    expect(outcome.failureClass).toBe("config");
    expect(store.listRuns(job.id, 5).length).toBe(1);
    expect(existsSync(join(dir, "made.txt"))).toBe(false);
    store.close();
  });

  test("同秒两次 createWorktree 路径与分支互异", () => {
    const repo = tempDir("pulse-wt-uniq-");
    gitInit(repo);
    const now = Date.now();
    const a = createWorktree(repo, "job-x-aaaa", now);
    const b = createWorktree(repo, "job-x-bbbb", now);
    expect(a.path).not.toBe(b.path);
    expect(a.branch).not.toBe(b.branch);
  });
});

describe("v2.1 parallel 幂等槽（J-05）", () => {
  test("同 scheduledAt 不同 slot 产生两条 run", async () => {
    const store = new Store(":memory:");
    const job = makeJob({
      workspace: "worktree",
      trigger: { kind: "interval", intervalSec: 60, catchUp: false, overlap: "parallel" },
      pipeline: [{ id: "run", runner: "builtin", command: "echo x", timeoutSec: 5 }],
    });
    const slow: Runner = {
      kind: "builtin",
      execute: async (step) => {
        await Bun.sleep(10);
        return {
          stepId: step.id,
          runner: "builtin",
          status: "succeeded",
          exitCode: 0,
          stdout: "",
          stderr: "",
          output: "",
          tokensIn: 0,
          tokensOut: 0,
          durationMs: 10,
        };
      },
    };
    const repo = tempDir("pulse-par-repo-");
    gitInit(repo);
    const deps = makeDeps(store, { builtin: slow }, { workdir: () => repo });
    store.upsertJob(job, "spec", null, 0);
    const at = Date.now();
    const [a, b] = await Promise.all([
      executeJob(job, deps, { scheduledAt: at, slot: 0 }),
      executeJob(job, deps, { scheduledAt: at, slot: 1 }),
    ]);
    expect(a.status).toBe("succeeded");
    expect(b.status).toBe("succeeded");
    const runs = store.listRuns(job.id, 5);
    expect(runs.length).toBe(2);
    expect(new Set(runs.map((run) => run.slot)).size).toBe(2);
    store.close();
  });

  test("parallel 未配 worktree 在创建期被拒绝", async () => {
    const { validateJob } = await import("../src/spec.ts");
    const result = validateJob({
      specVersion: 1,
      id: "job-par",
      name: "par",
      trigger: { kind: "interval", intervalSec: 60, overlap: "parallel", catchUp: false },
      pipeline: [{ id: "a", runner: "builtin", command: "echo a", timeoutSec: 5 }],
      guard: { maxConsecutiveFailures: 3 },
      delivery: { silentOnNoop: true, channels: ["session_only"] },
      retention: { history: "30d", artifacts: "7d" },
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join()).toContain("worktree");
  });
});

describe("v2.1 quietHours 时区（J-06）", () => {
  test("同一 instant 按 job 时区判定", async () => {
    const instant = Date.parse("2026-12-23T15:30:00Z");
    expect(parseQuietHours("23:00-08:00", instant, "UTC")).toBe(false);
    expect(parseQuietHours("23:00-08:00", instant, "Asia/Shanghai")).toBe(true);
    expect(parseQuietHours("23:00-08:00", instant, "Asia/Kolkata")).toBe(false);
    expect(parseQuietHours("23:00-08:00", Date.parse("2026-12-23T17:30:00Z"), "Asia/Kolkata")).toBe(true);

    const store = new Store(":memory:");
    const sent: string[] = [];
    const notifier = createGovernedNotifier({
      store,
      log: () => {},
      now: () => instant,
      secrets: [],
      notify: async (payload) => {
        sent.push(payload.status);
      },
    });
    const utcJob = makeJob({ delivery: { silentOnNoop: true, channels: ["session_only"], quietHours: "23:00-08:00" } });
    const shJob = makeJob({
      id: "job-sh",
      trigger: { kind: "manual", timezone: "Asia/Shanghai", catchUp: false, overlap: "skip" },
      delivery: { silentOnNoop: true, channels: ["session_only"], quietHours: "23:00-08:00" },
    });
    const payload = {
      jobId: utcJob.id,
      jobName: utcJob.name,
      runId: "r1",
      status: "failed" as const,
      severity: "warn" as const,
      summary: "x",
      tokens: 0,
      durationMs: 1,
    };
    const utcResult = await notifier(payload, utcJob);
    const shResult = await notifier({ ...payload, jobId: shJob.id }, shJob);
    expect(utcResult.suppressed).toBe(false);
    expect(shResult.suppressed).toBe(true);
    store.close();
  });
});
