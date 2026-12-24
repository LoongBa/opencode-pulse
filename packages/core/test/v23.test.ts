import { describe, expect, test } from "bun:test";
import { Store } from "../src/store.ts";
import { syncExposures } from "../src/reconcile.ts";
import { validateJob } from "../src/spec.ts";
import { makeJob } from "./helpers.ts";

const DAY = 86_400_000;

function a2aJob(id: string, patch: Record<string, unknown> = {}) {
  const result = validateJob({
    specVersion: 1,
    id,
    name: id,
    a2a: true,
    grants: { shell: [{ command: "echo *" }] },
    trigger: { kind: "manual", catchUp: false, overlap: "skip" },
    pipeline: [{ id: "run", runner: "builtin", command: "echo ok", timeoutSec: 5 }],
    guard: { maxConsecutiveFailures: 3 },
    delivery: { silentOnNoop: true, channels: ["session_only"] },
    retention: { history: "30d", artifacts: "7d" },
    ...patch,
  });
  if (!result.ok || !result.job) throw new Error(result.errors.join("; "));
  return result.job;
}

describe("v2.3 exposures 元数据（T-02）", () => {
  test("a2aSkill 同步到 exposures，非 a2a 清理", () => {
    const store = new Store(":memory:");
    const job = a2aJob("skill-job", {
      a2aSkill: {
        description: "生成日报",
        inputSchema: { type: "object", properties: { day: { type: "string" } } },
        outputSchema: { type: "object", properties: { text: { type: "string" } } },
      },
    });
    syncExposures(store, [job], 1000);
    const list = store.listExposures();
    expect(list.length).toBe(1);
    expect(list[0]?.jobId).toBe("skill-job");
    expect(list[0]?.description).toBe("生成日报");
    expect(list[0]?.inputSchema?.type).toBe("object");

    const plain = makeJob({ id: "plain-job" });
    syncExposures(store, [plain], 2000);
    expect(store.listExposures().length).toBe(0);
    store.close();
  });

  test("a2aSkill 在非 a2a 任务上被拒", () => {
    const result = validateJob({
      specVersion: 1,
      id: "no-a2a",
      name: "no-a2a",
      a2aSkill: { description: "x" },
      trigger: { kind: "manual", catchUp: false, overlap: "skip" },
      pipeline: [{ id: "run", runner: "builtin", command: "echo ok", timeoutSec: 5 }],
      guard: { maxConsecutiveFailures: 3 },
      delivery: { silentOnNoop: true, channels: ["session_only"] },
      retention: { history: "30d", artifacts: "7d" },
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join()).toContain("a2aSkill");
  });
});

describe("v2.3 A2A 任务保留（T-01）", () => {
  test("过期已完成任务被清理，working 保留", () => {
    const store = new Store(":memory:");
    const now = 30 * DAY;
    const seed = (id: string, state: string, createdAt: number): void => {
      store.createA2aTask({
        id,
        messageId: `m-${id}`,
        jobId: "job-a",
        occurrenceId: `occ-${id}`,
        state,
        now: createdAt,
      });
    };
    seed("old-done", "completed", now - 20 * DAY);
    seed("old-working", "working", now - 20 * DAY);
    seed("fresh-done", "completed", now);
    const removed = store.pruneA2aTasks(now, 10 * DAY);
    expect(removed).toBe(1);
    expect(store.getA2aTask("old-done")).toBeNull();
    expect(store.getA2aTask("old-working")).not.toBeNull();
    expect(store.getA2aTask("fresh-done")).not.toBeNull();
    store.close();
  });
});

describe("v2.3 stats 中的 A2A 计数（T-04）", () => {
  test("statsSnapshot 含 a2aTasks/a2aWorking", () => {
    const store = new Store(":memory:");
    store.createA2aTask({ id: "t1", messageId: "m1", jobId: "j", occurrenceId: "o1", state: "working", now: 1 });
    store.createA2aTask({ id: "t2", messageId: "m2", jobId: "j", occurrenceId: "o2", state: "completed", now: 2 });
    const stats = store.statsSnapshot(10);
    expect(stats.a2aTasks).toBe(2);
    expect(stats.a2aWorking).toBe(1);
    store.close();
  });
});
