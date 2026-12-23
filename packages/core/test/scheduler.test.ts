import { beforeEach, describe, expect, test } from "bun:test";
import { Scheduler } from "../src/scheduler.ts";
import { builtinRunner } from "../src/runners/builtin.ts";
import { Store } from "../src/store.ts";
import type { EngineDeps } from "../src/engine.ts";
import type { RunnerKind } from "../src/types.ts";
import { makeDeps, makeJob } from "./helpers.ts";

let store: Store;
let now: number;

beforeEach(() => {
  store = new Store(":memory:");
  now = Date.parse("2026-12-23T09:00:00Z");
});

function deps(): EngineDeps {
  const runners: Partial<Record<RunnerKind, typeof builtinRunner>> = { builtin: builtinRunner };
  return makeDeps(store, runners, { now: () => now });
}

describe("调度器", () => {
  test("到期任务执行并重算下次时间", async () => {
    const job = makeJob({ trigger: { kind: "interval", intervalSec: 60, catchUp: false, overlap: "skip" } });
    store.upsertJob(job, "spec", now - 1000, now);
    const scheduler = new Scheduler({ store, deps: deps(), jobs: [job] });
    const result = await scheduler.tick(now);
    expect(result.executed.length).toBe(1);
    const row = store.getJobRow(job.id);
    expect(row?.next_due_at).toBe(now + 60_000);
  });

  test("未到期不执行", async () => {
    const job = makeJob({ trigger: { kind: "interval", intervalSec: 3600, catchUp: false, overlap: "skip" } });
    store.upsertJob(job, "spec", now + 60_000, now);
    const scheduler = new Scheduler({ store, deps: deps(), jobs: [job] });
    const result = await scheduler.tick(now);
    expect(result.executed.length).toBe(0);
  });

  test("非 active 任务不执行", async () => {
    const job = makeJob({ trigger: { kind: "interval", intervalSec: 60, catchUp: false, overlap: "skip" } });
    store.upsertJob(job, "spec", now - 1000, now);
    store.updateJobState(job.id, { status: "paused" }, now);
    const scheduler = new Scheduler({ store, deps: deps(), jobs: [job] });
    const result = await scheduler.tick(now);
    expect(result.executed.length).toBe(0);
  });

  test("单实例租约阻止并行调度", async () => {
    const job = makeJob({ trigger: { kind: "interval", intervalSec: 60, catchUp: false, overlap: "skip" } });
    store.upsertJob(job, "spec", now - 1000, now);
    const first = new Scheduler({ store, deps: deps(), jobs: [job], holder: "a" });
    const second = new Scheduler({ store, deps: deps(), jobs: [job], holder: "b" });
    await first.tick(now);
    const blocked = await second.tick(now + 1000);
    expect(blocked.skipped.some((item) => item.reason === "lease_held_by_other")).toBe(true);
  });

  test("频次护栏暂停异常高频任务", async () => {
    const job = makeJob({ trigger: { kind: "interval", intervalSec: 5, catchUp: false, overlap: "skip" } });
    store.upsertJob(job, "spec", now - 1000, now);
    for (let i = 0; i < 60; i++) {
      store.insertRun({
        id: `seed-${i}`,
        jobId: job.id,
        occurrenceId: `occ-${i}`,
        idempotencyKey: `seed-${i}`,
        triggerKind: "interval",
        attemptNo: 1,
        startedAt: now - i * 1000,
      });
    }
    const scheduler = new Scheduler({ store, deps: deps(), jobs: [job], frequencyGuardPerHour: 60 });
    const result = await scheduler.tick(now);
    expect(result.skipped.some((item) => item.reason === "frequency_guard")).toBe(true);
    expect(store.getJobRow(job.id)?.status).toBe("paused");
  });

  test("仓库锁冲突时任务被阻塞", async () => {
    const job = makeJob({
      guard: { maxConsecutiveFailures: 3, lock: { scope: "repo", waitSec: 0 } },
      trigger: { kind: "interval", intervalSec: 60, catchUp: false, overlap: "skip" },
    });
    store.upsertJob(job, "spec", now - 1000, now);
    const engineDeps = deps();
    const lockKey = `lock:${engineDeps.workdir(job)}`;
    store.acquireLease(lockKey, "other-holder", 300, now);
    const { executeJob } = await import("../src/engine.ts");
    const outcome = await executeJob(job, engineDeps, { scheduledAt: now });
    expect(outcome.status).toBe("blocked");
    expect(outcome.skippedReason).toBe("blocked_by_lock");
  });
});
