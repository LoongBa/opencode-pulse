import { beforeEach, describe, expect, test } from "bun:test";
import { executeJob } from "../src/engine.ts";
import { builtinRunner } from "../src/runners/builtin.ts";
import { Store } from "../src/store.ts";
import type { EngineDeps } from "../src/engine.ts";
import type { Runner, RunnerKind } from "../src/types.ts";
import { makeDeps, makeJob } from "./helpers.ts";

let store: Store;
let notifyCalls: string[];

beforeEach(() => {
  store = new Store(":memory:");
  notifyCalls = [];
});

function deps(runner: Runner, extra: Partial<EngineDeps> = {}): EngineDeps {
  const runners: Partial<Record<RunnerKind, Runner>> = { builtin: runner, shell: runner };
  return makeDeps(store, runners, {
    notify: async (payload) => {
      notifyCalls.push(payload.status);
    },
    retryDelayMs: () => 0,
    ...extra,
  });
}

function flakyRunner(failures: number, failureClass: "host" | "gate"): Runner & { calls: number } {
  const runner: Runner & { calls: number } = {
    kind: "builtin",
    calls: 0,
    execute: async (step) => {
      runner.calls += 1;
      const shouldFail = runner.calls <= failures;
      return {
        stepId: step.id,
        runner: "builtin",
        status: shouldFail ? "failed" : "succeeded",
        exitCode: shouldFail ? 1 : 0,
        stdout: shouldFail ? "" : "ok",
        stderr: shouldFail ? "provider timeout" : "",
        output: shouldFail ? "" : "ok",
        tokensIn: 5,
        tokensOut: 3,
        durationMs: 1,
        failureClass: shouldFail ? failureClass : undefined,
      };
    },
  };
  return runner;
}

describe("整轮自动重试（R2）", () => {
  test("G-06 host 失败重试一次后成功：attempt 树与计数精确", async () => {
    const job = makeJob({
      guard: { maxConsecutiveFailures: 3, maxRunRetries: 1 },
      pipeline: [{ id: "run", runner: "builtin", command: "echo x", timeoutSec: 5 }],
    });
    const engineDeps = deps(flakyRunner(1, "host"));
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, engineDeps, { scheduledAt: 1000 });
    expect(outcome.status).toBe("succeeded");
    const runs = store.listRuns(job.id, 10);
    expect(runs.length).toBe(2);
    const attempts = runs.map((run) => run.attemptNo).sort((a, b) => a - b);
    expect(attempts).toEqual([1, 2]);
    const second = runs.find((run) => run.attemptNo === 2);
    const first = runs.find((run) => run.attemptNo === 1);
    expect(second?.parentRunId).toBe(first?.id);
    expect(notifyCalls).toEqual(["succeeded"]);
    const row = store.getJobRow(job.id);
    expect(row?.consecutive_failures).toBe(0);
    expect(row?.iteration).toBe(1);
    expect(store.recentFingerprints(job.id, 4).length).toBe(1);
  });

  test("G-07 gate 失败不重试", async () => {
    const job = makeJob({
      guard: { maxConsecutiveFailures: 3, maxRunRetries: 2 },
      pipeline: [{ id: "verify", runner: "builtin", command: "echo x", timeoutSec: 5, gate: true }],
    });
    const engineDeps = deps(flakyRunner(5, "gate"));
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, engineDeps, { scheduledAt: 1000 });
    expect(outcome.status).toBe("failed");
    expect(store.listRuns(job.id, 10).length).toBe(1);
    expect(notifyCalls.length).toBe(1);
  });

  test("G-07 host 持续失败用尽重试后只通知一次", async () => {
    const job = makeJob({
      guard: { maxConsecutiveFailures: 10, maxRunRetries: 1 },
      pipeline: [{ id: "run", runner: "builtin", command: "echo x", timeoutSec: 5 }],
    });
    const engineDeps = deps(flakyRunner(9, "host"));
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, engineDeps, { scheduledAt: 1000 });
    expect(outcome.status).toBe("failed");
    expect(store.listRuns(job.id, 10).length).toBe(2);
    expect(notifyCalls).toEqual(["failed"]);
    const row = store.getJobRow(job.id);
    expect(row?.consecutive_failures).toBe(1);
    expect(row?.iteration).toBe(1);
  });

  test("重试次数为 0 时不产生额外 attempt", async () => {
    const job = makeJob({
      guard: { maxConsecutiveFailures: 3, maxRunRetries: 0 },
      pipeline: [{ id: "run", runner: "builtin", command: "echo x", timeoutSec: 5 }],
    });
    const engineDeps = deps(flakyRunner(9, "host"));
    store.upsertJob(job, "spec", null, 0);
    await executeJob(job, engineDeps, { scheduledAt: 1000 });
    expect(store.listRuns(job.id, 10).length).toBe(1);
  });

  test("频率护栏按 occurrence 计数，不因重试放大", async () => {
    const job = makeJob({
      trigger: { kind: "interval", intervalSec: 60, catchUp: false, overlap: "skip" },
      guard: { maxConsecutiveFailures: 10, maxRunRetries: 2 },
      pipeline: [{ id: "run", runner: "builtin", command: "echo x", timeoutSec: 5 }],
    });
    const engineDeps = deps(flakyRunner(9, "host"));
    store.upsertJob(job, "spec", null, 0);
    for (let i = 0; i < 3; i++) {
      await executeJob(job, engineDeps, { scheduledAt: 1000 + i * 60_000 });
    }
    expect(store.listRuns(job.id, 50).length).toBe(9);
    expect(store.countOccurrencesSince(job.id, 0)).toBe(3);
  });
});
