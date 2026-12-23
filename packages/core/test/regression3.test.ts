import { beforeEach, describe, expect, test } from "bun:test";
import { executeJob } from "../src/engine.ts";
import { builtinRunner } from "../src/runners/builtin.ts";
import { nextCronRun, parseCron, matchesParts } from "../src/cron.ts";
import { getZonedParts } from "../src/zoned.ts";
import { Store } from "../src/store.ts";
import type { Runner, RunnerKind } from "../src/types.ts";
import { makeDeps, makeJob, tempDir } from "./helpers.ts";

let store: Store;

beforeEach(() => {
  store = new Store(":memory:");
});

function runnerWithCounter(failFirst: number, sideEffectCalls: { count: number }): Runner {
  let verifyCalls = 0;
  return {
    kind: "builtin",
    execute: async (step) => {
      if (step.id === "push") sideEffectCalls.count += 1;
      if (step.id === "verify") verifyCalls += 1;
      const failing = step.id === "verify" && verifyCalls <= failFirst;
      return {
        stepId: step.id,
        runner: "builtin",
        status: failing ? "failed" : "succeeded",
        exitCode: failing ? 1 : 0,
        stdout: failing ? "" : "ok",
        stderr: failing ? "provider 503" : "",
        output: "",
        tokensIn: 0,
        tokensOut: 0,
        durationMs: 1,
        failureClass: failing ? "host" : undefined,
      };
    },
  };
}

describe("复核 D-01：+14 时区按日遍历", () => {
  test("Kiritimati 本地 09:00 求当日 12:00 必须命中当日", () => {
    const zone = "Pacific/Kiritimati";
    const localNine = Date.UTC(2025, 11, 31, 19, 0);
    expect(getZonedParts(localNine, zone)).toMatchObject({ month: 1, day: 1, hour: 9 });
    const next = nextCronRun("0 12 * * *", localNine, zone);
    const parts = getZonedParts(next, zone);
    expect(parts).toMatchObject({ month: 1, day: 1, hour: 12 });
    expect(next).toBe(Date.UTC(2025, 11, 31, 22, 0));
  });

  test("Auckland 本地 09:00 求 12:00 命中当日", () => {
    const zone = "Pacific/Auckland";
    const localNine = Date.UTC(2025, 11, 31, 20, 0);
    expect(getZonedParts(localNine, zone)).toMatchObject({ month: 1, day: 1, hour: 9 });
    const next = nextCronRun("0 12 * * *", localNine, zone);
    expect(getZonedParts(next, zone)).toMatchObject({ month: 1, day: 1, hour: 12 });
  });
});

describe("复核 D-05：日历日判定单源", () => {
  test("matchesParts 与 nextCronRun 对同一天一致", () => {
    const spec = parseCron("0 12 15 * 1");
    const parts = { year: 2026, month: 3, day: 15, hour: 12, minute: 0, second: 0 };
    expect(matchesParts(spec, parts)).toBe(true);
    const next = nextCronRun(spec, Date.UTC(2026, 2, 1, 0, 0), "UTC");
    const nextParts = getZonedParts(next, "UTC");
    expect(matchesParts(spec, nextParts)).toBe(true);
  });
});

describe("复核 D-06：*/1 视为全量", () => {
  test("0 0 15 * */1 与 0 0 15 * * 等价", () => {
    const from = Date.UTC(2026, 0, 1, 0, 0);
    const a = nextCronRun("0 0 15 * */1", from, "UTC");
    const b = nextCronRun("0 0 15 * *", from, "UTC");
    expect(a).toBe(b);
    expect(getZonedParts(a, "UTC").day).toBe(15);
  });
});

describe("复核 D-02：资源锁并发串行化", () => {
  test("两个 job 同 global 锁同 now 时只有一个能执行", async () => {
    const slow: Runner = {
      kind: "builtin",
      execute: async (step) => {
        await Bun.sleep(30);
        return {
          stepId: step.id,
          runner: "builtin",
          status: "succeeded",
          exitCode: 0,
          stdout: "ok",
          stderr: "",
          output: "",
          tokensIn: 0,
          tokensOut: 0,
          durationMs: 30,
        };
      },
    };
    const runners: Partial<Record<RunnerKind, Runner>> = { builtin: slow };
    const deps = makeDeps(store, runners);
    const lock = { scope: "global" as const, waitSec: 0 };
    const jobA = makeJob({ id: "job-lock-a", guard: { maxConsecutiveFailures: 3, lock } });
    const jobB = makeJob({ id: "job-lock-b", guard: { maxConsecutiveFailures: 3, lock } });
    store.upsertJob(jobA, "spec-a", null, 0);
    store.upsertJob(jobB, "spec-b", null, 0);
    const [a, b] = await Promise.all([
      executeJob(jobA, deps, { scheduledAt: 5000 }),
      executeJob(jobB, deps, { scheduledAt: 5000 }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual(["blocked", "succeeded"]);
  });
});

describe("复核 D-03：整轮重试不重放副作用步骤", () => {
  test("含 sideEffect 步骤时禁用整轮自动重试", async () => {
    const calls = { count: 0 };
    const job = makeJob({
      guard: { maxConsecutiveFailures: 5, maxRunRetries: 2 },
      pipeline: [
        { id: "fix", runner: "builtin", command: "echo fix", timeoutSec: 5 },
        { id: "push", runner: "builtin", command: "echo push", timeoutSec: 5, sideEffect: true },
        { id: "verify", runner: "builtin", command: "echo verify", timeoutSec: 5 },
      ],
    });
    const deps = makeDeps(store, { builtin: runnerWithCounter(5, calls) }, { retryDelayMs: () => 0 });
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, deps, { scheduledAt: 1000 });
    expect(outcome.status).toBe("failed");
    expect(store.listRuns(job.id, 10).length).toBe(1);
    expect(calls.count).toBe(1);
  });

  test("无副作用时重试从失败步骤续跑，前序步骤不重放", async () => {
    const runner: Runner & { calls: Record<string, number> } = {
      kind: "builtin",
      calls: {},
      execute: async (step) => {
        runner.calls[step.id] = (runner.calls[step.id] ?? 0) + 1;
        const failing = step.id === "verify" && (runner.calls["verify"] ?? 0) === 1;
        return {
          stepId: step.id,
          runner: "builtin",
          status: failing ? "failed" : "succeeded",
          exitCode: failing ? 1 : 0,
          stdout: "",
          stderr: failing ? "provider timeout" : "",
          output: "",
          tokensIn: 0,
          tokensOut: 0,
          durationMs: 1,
          failureClass: failing ? "host" : undefined,
        };
      },
    };
    const job = makeJob({
      guard: { maxConsecutiveFailures: 5, maxRunRetries: 1 },
      pipeline: [
        { id: "collect", runner: "builtin", command: "echo c", timeoutSec: 5 },
        { id: "verify", runner: "builtin", command: "echo v", timeoutSec: 5 },
      ],
    });
    const deps = makeDeps(store, { builtin: runner }, { retryDelayMs: () => 0 });
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, deps, { scheduledAt: 1000 });
    expect(outcome.status).toBe("succeeded");
    expect(runner.calls["collect"]).toBe(1);
    expect(runner.calls["verify"]).toBe(2);
  });
});

describe("复核 D-04：指纹窗口按 occurrence 归并", () => {
  test("重试耗尽不因中间 attempt 立即 tripped", async () => {
    const job = makeJob({
      guard: { maxConsecutiveFailures: 10, maxRunRetries: 2 },
      pipeline: [{ id: "run", runner: "builtin", command: "echo x", timeoutSec: 5 }],
    });
    const failing: Runner = {
      kind: "builtin",
      execute: async (step) => ({
        stepId: step.id,
        runner: "builtin",
        status: "failed",
        exitCode: 1,
        stdout: "",
        stderr: "provider 503 unavailable",
        output: "",
        tokensIn: 0,
        tokensOut: 0,
        durationMs: 1,
        failureClass: "host",
      }),
    };
    const deps = makeDeps(store, { builtin: failing }, { retryDelayMs: () => 0 });
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, deps, { scheduledAt: 1000 });
    expect(outcome.status).toBe("failed");
    expect(store.listRuns(job.id, 10).length).toBe(3);
    const row = store.getJobRow(job.id);
    expect(row?.status).toBe("active");
    expect(row?.consecutive_failures).toBe(1);
    expect(store.recentFingerprints(job.id, 4).length).toBe(1);
  });

  test("dry-run 不创建 artifacts 目录", async () => {
    const root = tempDir("pulse-dry-art-");
    const job = makeJob({ pipeline: [{ id: "run", runner: "builtin", command: "echo x", timeoutSec: 5 }] });
    const deps = makeDeps(store, { builtin: builtinRunner }, { artifactsRoot: root });
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, deps, { dryRun: true, scheduledAt: 1000 });
    expect(outcome.status).toBe("skipped");
    const entries = Array.from(new Bun.Glob("*").scanSync({ cwd: root }));
    expect(entries.length).toBe(0);
  });
});
