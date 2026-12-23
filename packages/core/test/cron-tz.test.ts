import { describe, expect, test } from "bun:test";
import { nextCronRun, nextCronRuns, cronMatches } from "../src/cron.ts";
import { getZonedParts, isValidZone, zonedTimeToUtc } from "../src/zoned.ts";

const SH = "Asia/Shanghai";
const NY = "America/New_York";

describe("时区感知 cron", () => {
  test("G-01 上海 12:00 的绝对时刻", () => {
    const next = nextCronRun("0 12 * * *", Date.UTC(2026, 11, 23, 0, 0), SH);
    expect(next).toBe(Date.UTC(2026, 11, 23, 4, 0));
    const parts = getZonedParts(next, SH);
    expect(parts.hour).toBe(12);
    expect(parts.minute).toBe(0);
  });

  test("G-02 跨日：UTC 20:00 等于上海次日 04:00", () => {
    const from = Date.UTC(2026, 11, 23, 20, 0);
    expect(getZonedParts(from, SH).day).toBe(24);
    const next = nextCronRun("0 7 * * *", from, SH);
    expect(next).toBe(Date.UTC(2026, 11, 23, 23, 0));
    expect(getZonedParts(next, SH)).toMatchObject({ day: 24, hour: 7, minute: 0 });
  });

  test("G-03 春季跳变：02:30 当日跳过，落到次日", () => {
    const next = nextCronRun("30 2 * * *", Date.UTC(2026, 2, 8, 0, 0), NY);
    expect(next).toBe(Date.UTC(2026, 2, 9, 6, 30));
    const parts = getZonedParts(next, NY);
    expect(parts).toMatchObject({ month: 3, day: 9, hour: 2, minute: 30 });
  });

  test("G-04 秋季重叠：同一本地时刻只取较早一次", () => {
    const runs = nextCronRuns("30 1 * * *", Date.UTC(2026, 10, 1, 0, 0), 3, NY);
    const firstLocal = getZonedParts(runs[0]!, NY);
    expect(firstLocal).toMatchObject({ month: 11, day: 1, hour: 1, minute: 30 });
    expect(runs[0]).toBe(Date.UTC(2026, 10, 1, 5, 30));
    for (let i = 1; i < runs.length; i++) {
      expect(runs[i]!).toBeGreaterThan(runs[i - 1]!);
      const day = getZonedParts(runs[i]!, NY).day;
      expect(day).not.toBe(1);
    }
    const afterFirst = nextCronRun("30 1 * * *", Date.UTC(2026, 10, 1, 5, 30), NY);
    expect(getZonedParts(afterFirst, NY).day).toBe(2);
  });

  test("G-05 半小时 / 45 分钟时区的反解", () => {
    for (const zone of ["Asia/Kolkata", "Asia/Kathmandu", "Australia/Eucla"]) {
      const resolution = zonedTimeToUtc({ year: 2026, month: 12, day: 23, hour: 12, minute: 0, second: 0 }, zone);
      expect(resolution.kind).toBe("exact");
      expect(resolution.instant).not.toBeNull();
      expect(getZonedParts(resolution.instant as number, zone)).toMatchObject({ hour: 12, minute: 0 });
    }
  });

  test("utc 与系统时区结果差异可预测（G-05 job 级）", () => {
    const from = Date.UTC(2026, 11, 23, 0, 0);
    const utcNext = nextCronRun("0 12 * * *", from, "UTC");
    const shNext = nextCronRun("0 12 * * *", from, SH);
    expect(utcNext).toBe(Date.UTC(2026, 11, 23, 12, 0));
    expect(utcNext - shNext).toBe(8 * 3_600_000);
  });

  test("cronMatches 使用目标时区", () => {
    const instant = Date.UTC(2026, 11, 23, 4, 0);
    expect(cronMatches("0 12 * * *", instant, SH)).toBe(true);
    expect(cronMatches("0 12 * * *", instant, "UTC")).toBe(false);
  });

  test("非法时区被识别", () => {
    expect(isValidZone("Asia/Shanghai")).toBe(true);
    expect(isValidZone("Mars/Olympus")).toBe(false);
  });

  test("跨日遍历不因系统时区偏移", () => {
    const from = Date.UTC(2026, 0, 1, 0, 0);
    const runs = nextCronRuns("0 0 * * *", from, 3, "Pacific/Kiritimati");
    for (const run of runs) {
      expect(getZonedParts(run, "Pacific/Kiritimati")).toMatchObject({ hour: 0, minute: 0 });
    }
    expect(runs[0]).toBeGreaterThan(from);
  });
});
