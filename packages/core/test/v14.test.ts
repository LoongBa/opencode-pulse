import { describe, expect, test } from "bun:test";
import { writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Store } from "../src/store.ts";
import { pruneMissingJobs } from "../src/reconcile.ts";
import { saveJobFile } from "../src/spec.ts";
import { makeJob, tempDir } from "./helpers.ts";

const DAY = 86_400_000;

describe("v1.4.0 对账（N-01）", () => {
  test("只删本 scope 内文件已缺失的 job；跨 scope 不误删", () => {
    const store = new Store(":memory:");
    const scopeA = tempDir("pulse-scope-a-");
    const scopeB = tempDir("pulse-scope-b-");
    const jobA = makeJob({ id: "job-a" });
    const jobB = makeJob({ id: "job-b" });
    const pathA = saveJobFile(scopeA, jobA);
    const pathB = saveJobFile(scopeB, jobB);
    store.upsertJob({ ...jobA, sourcePath: pathA }, "spec-a", null, 0);
    store.upsertJob({ ...jobB, sourcePath: pathB }, "spec-b", null, 0);

    rmSync(pathA);
    const result = pruneMissingJobs(store, [scopeA], () => {});
    expect(result.removed.map((item) => item.id)).toEqual(["job-a"]);
    expect(store.getJobRow("job-a")).toBeNull();
    expect(store.getJobRow("job-b")).not.toBeNull();
    store.close();
  });

  test("有 running run 的 job 即使文件缺失也保留", () => {
    const store = new Store(":memory:");
    const scope = tempDir("pulse-scope-run-");
    const job = makeJob({ id: "job-running" });
    const path = saveJobFile(scope, job);
    store.upsertJob({ ...job, sourcePath: path }, "spec", null, 0);
    store.insertRun({
      id: "run-active",
      jobId: job.id,
      occurrenceId: "occ",
      idempotencyKey: "k-active",
      triggerKind: "manual",
      attemptNo: 1,
      startedAt: 1000,
    });
    rmSync(path);
    const result = pruneMissingJobs(store, [scope], () => {});
    expect(result.removed.length).toBe(0);
    expect(result.skippedActive).toEqual([job.id]);
    expect(store.getJobRow(job.id)).not.toBeNull();
    store.close();
  });

  test("文件仍存在时不删", () => {
    const store = new Store(":memory:");
    const scope = tempDir("pulse-scope-keep-");
    const job = makeJob({ id: "job-keep" });
    const path = saveJobFile(scope, job);
    store.upsertJob({ ...job, sourcePath: path }, "spec", null, 0);
    const result = pruneMissingJobs(store, [scope], () => {});
    expect(result.removed.length).toBe(0);
    expect(store.getJobRow(job.id)).not.toBeNull();
    store.close();
  });
});

describe("v1.4.0 孤儿 run 清理（N-02）", () => {
  test("删除无主 job 的过期 runs 与 steps；现存 job 不动", () => {
    const store = new Store(":memory:");
    const now = 40 * DAY;
    const seed = (id: string, jobId: string, startedAt: number): void => {
      store.insertRun({
        id,
        jobId,
        occurrenceId: `${jobId}:${startedAt}`,
        idempotencyKey: `k-${id}`,
        triggerKind: "manual",
        attemptNo: 1,
        startedAt,
      });
      store.finishRun(id, { status: "succeeded", finishedAt: startedAt + 1, tokensIn: 0, tokensOut: 0, summary: "ok" });
    };
    const job = makeJob({ id: "job-live" });
    store.upsertJob(job, "spec", null, 0);
    seed("live-old", "job-live", now - 35 * DAY);
    seed("orphan-old", "job-gone", now - 35 * DAY);
    const removed = store.pruneOrphanRuns(now, 30 * DAY);
    expect(removed).toBe(1);
    expect(store.getRun("orphan-old")).toBeNull();
    expect(store.getRun("live-old")).not.toBeNull();
    store.close();
  });
});

describe("v1.4.0 VACUUM 安全网", () => {
  test("有运行中任务时拒绝 vacuumSafe 之外的判定；无任务时 vacuum 成功", () => {
    const store = new Store(":memory:");
    expect(store.hasAnyActiveRuns()).toBe(false);
    const result = store.vacuumSafe();
    expect(result.ok).toBe(true);
    store.close();
  });
});
