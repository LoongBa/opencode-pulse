import { beforeEach, describe, expect, test } from "bun:test";
import { Store } from "../src/store.ts";

let store: Store;

beforeEach(() => {
  store = new Store(":memory:");
});

describe("存储层", () => {
  test("幂等键去重", () => {
    const input = {
      id: "run-1",
      jobId: "job-a",
      occurrenceId: "job-a:1000",
      idempotencyKey: "key-1",
      triggerKind: "cron" as const,
      attemptNo: 1,
      startedAt: 1000,
    };
    const first = store.insertRun(input);
    expect(first.duplicated).toBe(false);
    const second = store.insertRun({ ...input, id: "run-2" });
    expect(second.duplicated).toBe(true);
    expect(second.run.id).toBe("run-1");
  });

  test("重试树与步骤持久化", () => {
    store.insertRun({
      id: "run-1",
      jobId: "job-a",
      occurrenceId: "occ",
      idempotencyKey: "k1",
      triggerKind: "manual",
      attemptNo: 1,
      startedAt: 1000,
    });
    store.finishRun("run-1", {
      status: "failed",
      failureClass: "gate",
      finishedAt: 2000,
      tokensIn: 10,
      tokensOut: 5,
      summary: "failed",
    });
    store.insertRun({
      id: "run-2",
      jobId: "job-a",
      occurrenceId: "occ",
      idempotencyKey: "k2",
      triggerKind: "manual",
      attemptNo: 2,
      parentRunId: "run-1",
      resumeFromStep: "verify",
      startedAt: 3000,
    });
    store.insertStep(
      "run-1",
      {
        stepId: "verify",
        runner: "shell",
        status: "failed",
        exitCode: 1,
        stdout: "",
        stderr: "boom",
        output: "",
        tokensIn: 0,
        tokensOut: 0,
        durationMs: 12,
        failureClass: "gate",
        errorMessage: "boom",
      },
      0,
      0,
      "fp-1",
    );
    const runs = store.listRuns("job-a", 10);
    expect(runs.length).toBe(2);
    const retryRun = runs.find((run) => run.id === "run-2");
    expect(retryRun?.parentRunId).toBe("run-1");
    expect(retryRun?.resumeFromStep).toBe("verify");
    const steps = store.listSteps("run-1");
    expect(steps.length).toBe(1);
    expect(steps[0]?.errorMessage).toBe("boom");
    expect(store.recentFingerprints("job-a", 5)).toEqual(["fp-1"]);
  });

  test("Token 汇总与运行计数", () => {
    for (let i = 0; i < 3; i++) {
      store.insertRun({
        id: `run-${i}`,
        jobId: "job-a",
        occurrenceId: `occ-${i}`,
        idempotencyKey: `k-${i}`,
        triggerKind: "interval",
        attemptNo: 1,
        startedAt: 1000 + i,
      });
      store.finishRun(`run-${i}`, {
        status: "succeeded",
        finishedAt: 2000 + i,
        tokensIn: 100,
        tokensOut: 20,
        summary: "ok",
      });
    }
    expect(store.sumTokensSince("job-a", 0)).toBe(360);
  });

  test("租约互斥与过期接管", () => {
    expect(store.acquireLease("lock:repo", "holder-a", 60, 1000)).toBe(true);
    expect(store.acquireLease("lock:repo", "holder-b", 60, 1000)).toBe(false);
    expect(store.acquireLease("lock:repo", "holder-a", 60, 2000)).toBe(true);
    expect(store.acquireLease("lock:repo", "holder-b", 60, 1000 + 61_000)).toBe(true);
    store.releaseLease("lock:repo", "holder-b");
    expect(store.hasLease("lock:repo", 1000)).toBe(false);
  });

  test("kv 读写覆盖", () => {
    expect(store.kvGet("k")).toBeNull();
    store.kvSet("k", "v1", 1);
    store.kvSet("k", "v2", 2);
    expect(store.kvGet("k")).toBe("v2");
  });

  test("任务状态更新与移除", () => {
    store.upsertJob(
      {
        specVersion: 1,
        id: "job-a",
        name: "job-a",
        enabled: true,
        status: "active",
        rulesVersion: 1,
        trigger: { kind: "manual", catchUp: false, overlap: "skip" },
        pipeline: [],
        guard: { maxConsecutiveFailures: 3 },
        delivery: { silentOnNoop: true, channels: ["session_only"] },
        grants: {},
        retention: { history: "30d", artifacts: "7d" },
      },
      "spec",
      5000,
      1000,
    );
    const row = store.getJobRow("job-a");
    expect(row?.next_due_at).toBe(5000);
    store.updateJobState("job-a", { status: "paused", consecutiveFailures: 2, nextDueAt: null }, 2000);
    const updated = store.getJobRow("job-a");
    expect(updated?.status).toBe("paused");
    expect(updated?.consecutive_failures).toBe(2);
    store.removeJob("job-a");
    expect(store.getJobRow("job-a")).toBeNull();
  });
});
