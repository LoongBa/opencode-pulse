import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Store } from "../src/store.ts";
import { tempDir } from "./helpers.ts";

function createTask(store: Store, id: string, callbackUrl: string | null, now = 1000): void {
  store.createA2aTask({
    id,
    messageId: `job|${id}`,
    jobId: "job",
    occurrenceId: `occ-${id}`,
    state: "working",
    callbackUrl: callbackUrl ?? undefined,
    now,
  });
}

describe("v2.7.0 A2A 回调持久 outbox", () => {
  test("CB-01/CB-05 终态同事务入队；重复入队/已投递不复活", () => {
    const store = new Store(":memory:");
    createTask(store, "t1", "http://127.0.0.1/hook");
    store.finalizeA2aTaskAndEnqueue("t1", { state: "completed", summary: "ok", now: 2000 });
    const first = store.getA2aCallback("t1");
    expect(first?.state).toBe("pending");
    expect(first?.attempts).toBe(0);
    expect(first?.nextAttemptAt).toBe(2000);

    store.enqueueA2aCallback("t1", 3000);
    expect(store.getA2aCallback("t1")?.nextAttemptAt).toBe(3000);

    store.markA2aCallbackDelivered("t1", 4000);
    store.enqueueA2aCallback("t1", 5000);
    const delivered = store.getA2aCallback("t1");
    expect(delivered?.state).toBe("delivered");
    expect(delivered?.updatedAt).toBe(4000);
    store.close();
  });

  test("CB-01 无 callbackUrl 不入队", () => {
    const store = new Store(":memory:");
    createTask(store, "t2", null);
    store.finalizeA2aTaskAndEnqueue("t2", { state: "completed", now: 2000 });
    expect(store.getA2aCallback("t2")).toBeNull();
    store.close();
  });

  test("CB-01 入队失败时终态回滚（同事务）", () => {
    const store = new Store(":memory:");
    createTask(store, "t-rollback", "http://127.0.0.1/hook");
    const db = (store as unknown as { db: { exec: (sql: string) => void } }).db;
    db.exec("DROP TABLE a2a_callbacks");
    expect(() => store.finalizeA2aTaskAndEnqueue("t-rollback", { state: "completed", now: 2000 })).toThrow();
    expect(store.getA2aTask("t-rollback")?.state).toBe("working");
    store.close();
  });

  test("CB-03 第 9 次仍 pending，第 10 次失败终态", () => {
    const store = new Store(":memory:");
    createTask(store, "t3", "http://127.0.0.1/hook");
    store.finalizeA2aTaskAndEnqueue("t3", { state: "failed", now: 2000 });
    expect(store.markA2aCallbackFailure("t3", 9, 3000, "boom", 2000)).toBe("pending");
    expect(store.markA2aCallbackFailure("t3", 10, 3000, "boom", 2000)).toBe("failed");
    expect(store.getA2aCallback("t3")?.lastError).toBe("boom");
    store.close();
  });

  test("CB-07 认领后租约期内不可重复认领", () => {
    const store = new Store(":memory:");
    createTask(store, "t4", "http://127.0.0.1/hook");
    store.finalizeA2aTaskAndEnqueue("t4", { state: "completed", now: 2000 });
    const first = store.claimDueCallbacks(2000, 10, 120_000);
    expect(first).toEqual([{ taskId: "t4", attempts: 0 }]);
    expect(store.claimDueCallbacks(2000, 10, 120_000)).toEqual([]);
    expect(store.claimDueCallbacks(130_000, 10, 120_000).length).toBe(1);
    store.close();
  });

  test("CB-04 重开数据库后 pending 行仍在（崩溃恢复）", () => {
    const dir = tempDir("pulse-cb-");
    const path = join(dir, "pulse.db");
    const first = new Store(path);
    createTask(first, "t5", "http://127.0.0.1/hook");
    first.finalizeA2aTaskAndEnqueue("t5", { state: "completed", now: 2000 });
    first.close();

    const second = new Store(path);
    expect(second.getA2aCallback("t5")?.state).toBe("pending");
    expect(second.claimDueCallbacks(2000, 10, 120_000).length).toBe(1);
    second.close();
  });

  test("CB-04 failStale 全量置 failed，仅 callbackUrl 行入队", () => {
    const store = new Store(":memory:");
    createTask(store, "t6", "http://127.0.0.1/hook");
    createTask(store, "t7", null);
    expect(store.failStaleA2aTasks(3000)).toBe(2);
    expect(store.getA2aTask("t6")?.state).toBe("failed");
    expect(store.getA2aTask("t7")?.state).toBe("failed");
    expect(store.getA2aCallback("t6")?.state).toBe("pending");
    expect(store.getA2aCallback("t7")).toBeNull();
    store.close();
  });

  test("清理：pending 任务保留，孤儿 pending 置 failed 后可清理", () => {
    const store = new Store(":memory:");
    createTask(store, "t8", "http://127.0.0.1/hook");
    store.finalizeA2aTaskAndEnqueue("t8", { state: "completed", now: 1000 });
    expect(store.pruneA2aTasks(2_600_000_000, 30 * 24 * 3600_000)).toBe(0);
    expect(store.pruneOrphanA2aTasks(2_600_000_000, 30 * 24 * 3600_000)).toBe(1);
    expect(store.getA2aCallback("t8")).toBeNull();
    expect(store.getA2aTask("t8")).toBeNull();
    store.close();
  });
});
