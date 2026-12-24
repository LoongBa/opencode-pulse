import { describe, expect, test } from "bun:test";
import { Store } from "../src/store.ts";

describe("v2.3.2 复合幂等键（V-01）", () => {
  test("不同 job 同 messageId 各自独立；同 job 重放命中自身", () => {
    const store = new Store(":memory:");
    store.createA2aTask({
      id: "task-a",
      messageId: "job-a|m-1",
      jobId: "job-a",
      occurrenceId: "o-a",
      state: "completed",
      now: 1,
    });
    store.createA2aTask({
      id: "task-b",
      messageId: "job-b|m-1",
      jobId: "job-b",
      occurrenceId: "o-b",
      state: "completed",
      now: 2,
    });
    expect(store.findA2aTaskByMessageId("job-a", "m-1")?.id).toBe("task-a");
    expect(store.findA2aTaskByMessageId("job-b", "m-1")?.id).toBe("task-b");
    expect(store.findA2aTaskByMessageId("job-c", "m-1")).toBeNull();
    store.close();
  });

  test("旧数据纯 messageId 仍可命中", () => {
    const store = new Store(":memory:");
    store.createA2aTask({
      id: "legacy",
      messageId: "m-legacy",
      jobId: "job-a",
      occurrenceId: "o",
      state: "completed",
      now: 1,
    });
    expect(store.findA2aTaskByMessageId("job-a", "m-legacy")?.id).toBe("legacy");
    store.close();
  });
});

describe("v2.3.2 stale 计数与统计别名（V-02/V-03）", () => {
  test("countStaleRuns 与 stats tokens24h", async () => {
    const store = new Store(":memory:");
    const now = Date.parse("2026-12-24T10:00:00Z");
    store.insertRun({
      id: "stale",
      jobId: "job-a",
      occurrenceId: "occ",
      idempotencyKey: "k-stale",
      triggerKind: "manual",
      attemptNo: 1,
      startedAt: now - 20 * 60_000,
    });
    expect(store.countStaleRuns(now - 10 * 60_000)).toBe(1);
    const stats = store.statsSnapshot(now);
    expect(stats.tokens24h).toBe(stats.todayTokens);
    store.close();
  });
});
