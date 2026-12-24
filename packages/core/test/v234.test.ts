import { describe, expect, test } from "bun:test";
import { Store } from "../src/store.ts";

describe("v2.3.4 指标口径统一", () => {
  test("statsSnapshot 同时给出 a2aTasks/a2aWorking/exposuresTotal", () => {
    const store = new Store(":memory:");
    store.createA2aTask({ id: "t1", messageId: "job|m1", jobId: "job", occurrenceId: "o1", state: "working", now: 1 });
    store.createA2aTask({ id: "t2", messageId: "job|m2", jobId: "job", occurrenceId: "o2", state: "completed", now: 2 });
    store.upsertExposure({ jobId: "job", capability: "job", now: 3 });
    const stats = store.statsSnapshot(10);
    expect(stats.a2aTasks).toBe(2);
    expect(stats.a2aWorking).toBe(1);
    expect(stats.exposuresTotal).toBe(1);
    const again = store.statsSnapshot(20);
    expect(again.a2aTasks).toBe(stats.a2aTasks);
    expect(again.exposuresTotal).toBe(stats.exposuresTotal);
    store.close();
  });
});
