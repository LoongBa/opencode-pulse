import { describe, expect, test } from "bun:test";
import { Store } from "../src/store.ts";

describe("v2.3.3 兼容与孤儿清理", () => {
  test("旧纯 messageId 按 job 作用域匹配，不串任务", () => {
    const store = new Store(":memory:");
    store.createA2aTask({ id: "legacy-b", messageId: "m-legacy", jobId: "job-b", occurrenceId: "o", state: "completed", now: 2 });
    expect(store.findA2aTaskByMessageId("job-a", "m-legacy")).toBeNull();
    expect(store.findA2aTaskByMessageId("job-b", "m-legacy")?.id).toBe("legacy-b");
    store.close();
  });

  test("删除任务清理 a2a_rate kv；孤儿任务回收", () => {
    const store = new Store(":memory:");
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
      null,
      0,
    );
    store.bumpA2aWindow("job-a", 0, 10);
    store.bumpA2aWindow("gone-job", 0, 10);
    expect(store.kvGet("a2a_rate:job-a")).not.toBeNull();
    store.removeJob("job-a");
    expect(store.kvGet("a2a_rate:job-a")).toBeNull();

    const now = 40 * 86_400_000;
    store.createA2aTask({ id: "orphan", messageId: "gone-job|m", jobId: "gone-job", occurrenceId: "o", state: "completed", now: now - 8 * 86_400_000 });
    expect(store.pruneOrphanA2aTasks(now, 7 * 86_400_000)).toBe(1);
    expect(store.getA2aTask("orphan")).toBeNull();
    expect(store.kvGet("a2a_rate:gone-job")).toBeNull();
    store.close();
  });
});
