import { describe, expect, test } from "bun:test";
import { Store } from "../src/store.ts";
import { validateJob } from "../src/spec.ts";

function rawJob(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    specVersion: 1,
    id: "job-tz",
    name: "tz",
    trigger: { kind: "cron", cron: "0 12 * * *", catchUp: false, overlap: "skip" },
    pipeline: [{ id: "a", runner: "builtin", command: "echo a", timeoutSec: 5 }],
    guard: { maxConsecutiveFailures: 3 },
    delivery: { silentOnNoop: true, channels: ["session_only"] },
    retention: { history: "30d", artifacts: "7d" },
    ...overrides,
  };
}

describe("cron 静态可行性（G-08）", () => {
  test("2 月 30 日被拒绝", () => {
    const result = validateJob(rawJob({ trigger: { kind: "cron", cron: "0 0 30 2 *", catchUp: false, overlap: "skip" } }));
    expect(result.ok).toBe(false);
    expect(result.errors.join()).toContain("不可能触发");
  });

  test("2 月 29 日必须接受（闰年）", () => {
    const result = validateJob(rawJob({ trigger: { kind: "cron", cron: "0 0 29 2 *", catchUp: false, overlap: "skip" } }));
    expect(result.ok).toBe(true);
  });

  test("4 月 31 日被拒绝，2 月 30 日 + 周一(OR) 被接受", () => {
    expect(validateJob(rawJob({ trigger: { kind: "cron", cron: "0 0 31 4 *", catchUp: false, overlap: "skip" } })).ok).toBe(false);
    expect(validateJob(rawJob({ trigger: { kind: "cron", cron: "0 0 30 2 1", catchUp: false, overlap: "skip" } })).ok).toBe(true);
  });

  test("非法时区被拒绝，合法时区被接受", () => {
    const bad = validateJob(rawJob({ trigger: { kind: "cron", cron: "0 12 * * *", timezone: "Mars/Olympus", catchUp: false, overlap: "skip" } }));
    expect(bad.ok).toBe(false);
    expect(bad.errors.join()).toContain("timezone");
    const good = validateJob(rawJob({ trigger: { kind: "cron", cron: "0 12 * * *", timezone: "Asia/Shanghai", catchUp: false, overlap: "skip" } }));
    expect(good.ok).toBe(true);
    expect(good.job?.trigger.timezone).toBe("Asia/Shanghai");
  });
});

describe("用量报表（G-10）", () => {
  test("usageByJob 与 usageByDay 聚合正确", () => {
    const store = new Store(":memory:");
    const seed = (id: string, jobId: string, startedAt: number, tokensIn: number, tokensOut: number): void => {
      store.insertRun({
        id,
        jobId,
        occurrenceId: `${jobId}:${startedAt}`,
        idempotencyKey: `k-${id}`,
        triggerKind: "cron",
        attemptNo: 1,
        startedAt,
      });
      store.finishRun(id, {
        status: "succeeded",
        finishedAt: startedAt + 1000,
        tokensIn,
        tokensOut,
        summary: "ok",
      });
    };
    const base = Date.UTC(2026, 11, 23, 2, 0);
    seed("r1", "job-a", base, 100, 20);
    seed("r2", "job-a", base + 1000, 50, 10);
    seed("r3", "job-b", base + 2000, 7, 3);

    const byJob = store.usageByJob(0);
    const jobA = byJob.find((row) => row.key === "job-a");
    expect(jobA?.runs).toBe(2);
    expect(jobA?.tokensIn).toBe(150);
    expect(jobA?.tokensOut).toBe(30);
    expect(byJob.reduce((sum, row) => sum + row.tokensIn + row.tokensOut, 0)).toBe(190);

    const byDay = store.usageByDay(0);
    expect(byDay.length).toBe(1);
    expect(byDay[0]?.runs).toBe(3);
    expect(byDay[0]?.tokensIn).toBe(157);
    store.close();
  });
});
