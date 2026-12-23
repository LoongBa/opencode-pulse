import { describe, expect, test } from "bun:test";
import { Store } from "../src/store.ts";
import { getZonedParts, zonedTimeToUtc } from "../src/zoned.ts";
import { nextCronRun, nextCronRuns } from "../src/cron.ts";

describe("v1.2 用量按行精确分日（H-01）", () => {
  test("NY 春跳日 04:30Z 归到本地 3/9", () => {
    const store = new Store(":memory:");
    store.insertRun({
      id: "r1",
      jobId: "job-a",
      occurrenceId: "occ-1",
      idempotencyKey: "k1",
      triggerKind: "cron",
      attemptNo: 1,
      startedAt: Date.UTC(2026, 2, 9, 4, 30),
    });
    store.finishRun("r1", { status: "succeeded", finishedAt: Date.UTC(2026, 2, 9, 4, 31), tokensIn: 10, tokensOut: 2, summary: "ok" });
    const byDay = store.usageByDay(0, "America/New_York");
    expect(byDay.length).toBe(1);
    expect(byDay[0]?.key).toBe("2026-03-09");
    const utc = store.usageByDay(0, "UTC");
    expect(utc[0]?.key).toBe("2026-03-09");
    store.close();
  });
});

describe("v1.2 迁移时钟注入（H-04）", () => {
  test("applied_at 使用注入时钟", () => {
    const store = new Store(":memory:", { now: () => 1234 });
    const rows = (store as unknown as { db: { query: (sql: string) => { all: () => Array<{ applied_at: number }> } } }).db
      .query("SELECT applied_at FROM schema_migrations")
      .all();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]?.applied_at).toBe(1234);
    store.close();
  });
});

describe("v1.2 LRU 时区缓存（H-03）", () => {
  test("超过 32 个时区后仍能正确取用", () => {
    const zones = [
      "UTC", "Asia/Shanghai", "America/New_York", "Europe/London", "Europe/Berlin", "Asia/Tokyo",
      "Asia/Kolkata", "Asia/Kathmandu", "Australia/Eucla", "Australia/Lord_Howe", "Pacific/Auckland",
      "Pacific/Kiritimati", "Pacific/Midway", "America/Los_Angeles", "America/Sao_Paulo", "Africa/Cairo",
      "Africa/Lagos", "Asia/Dubai", "Asia/Jakarta", "Asia/Seoul", "Asia/Bangkok", "Asia/Taipei",
      "Europe/Moscow", "Europe/Paris", "Europe/Madrid", "Europe/Rome", "America/Chicago", "America/Denver",
      "America/Toronto", "America/Mexico_City", "America/Bogota", "America/Lima", "Pacific/Honolulu",
      "Pacific/Fiji", "Pacific/Apia", "Pacific/Tongatapu", "Asia/Karachi", "Asia/Dhaka", "Asia/Tehran", "Asia/Riyadh",
    ];
    const instant = Date.UTC(2026, 5, 1, 12, 0);
    const first = getZonedParts(instant, zones[0]!);
    for (const zone of zones) {
      const parts = getZonedParts(instant, zone);
      expect(parts.year).toBe(2026);
      expect(parts.month).toBe(6);
    }
    const again = getZonedParts(instant, zones[0]!);
    expect(again).toEqual(first);
  });
});

describe("v1.2 Lord Howe 30 分钟 DST（H-05）", () => {
  const zone = "Australia/Lord_Howe";

  test("春季跳变 2026-10-04 02:15 不存在 → 跳过", () => {
    const from = Date.UTC(2026, 9, 3, 12, 0);
    const next = nextCronRun("15 2 * * *", from, zone);
    const parts = getZonedParts(next, zone);
    expect(parts.day).toBe(5);
    expect(parts.hour).toBe(2);
    expect(parts.minute).toBe(15);
    const missing = zonedTimeToUtc({ year: 2026, month: 10, day: 4, hour: 2, minute: 15, second: 0 }, zone);
    expect(missing.kind).toBe("nonexistent");
  });

  test("秋季重叠 2026-04-05 01:45 只取较早一次", () => {
    const from = Date.UTC(2026, 3, 4, 0, 0);
    const runs = nextCronRuns("45 1 * * *", from, 2, zone);
    const first = getZonedParts(runs[0]!, zone);
    expect(first).toMatchObject({ month: 4, day: 5, hour: 1, minute: 45 });
    expect(runs[0]).toBe(Date.UTC(2026, 3, 4, 14, 45));
    const second = getZonedParts(runs[1]!, zone);
    expect(second.day).toBe(6);
  });
});
