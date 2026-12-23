import { describe, expect, test } from "bun:test";
import { CronError, cronMatches, describeCron, nextCronRun, nextCronRuns, parseCron, parseDelayOrAt } from "../src/cron.ts";

function localDate(iso: string): number {
  return new Date(iso).getTime();
}

describe("cron 解析", () => {
  test("5 段校验", () => {
    expect(() => parseCron("* * * *")).toThrow(CronError);
    expect(() => parseCron("60 * * * *")).toThrow(CronError);
    expect(() => parseCron("* 24 * * *")).toThrow(CronError);
    expect(() => parseCron("*/0 * * * *")).toThrow(CronError);
    expect(() => parseCron("5-1 * * * *")).toThrow(CronError);
  });

  test("步长与列表", () => {
    const spec = parseCron("*/15 9-18 * * 1,3,5");
    expect(spec.minutes).toEqual([0, 15, 30, 45]);
    expect(spec.hours).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17, 18]);
    expect(spec.daysOfWeek).toEqual([1, 3, 5]);
  });

  test("周日 7 归一到 0", () => {
    expect(parseCron("0 0 * * 7").daysOfWeek).toEqual([0]);
  });
});

describe("cron 下次触发", () => {
  test("每天 12:00", () => {
    const from = localDate("2026-12-23T09:00:00");
    const next = nextCronRun("0 12 * * *", from);
    expect(new Date(next).getHours()).toBe(12);
    expect(new Date(next).getMinutes()).toBe(0);
    expect(next).toBeGreaterThan(from);
  });

  test("每分钟", () => {
    const from = localDate("2026-12-23T09:00:00");
    const next = nextCronRun("* * * * *", from);
    expect(next - from).toBe(60_000);
  });

  test("每 15 分钟对齐", () => {
    const from = localDate("2026-12-23T09:07:00");
    const next = nextCronRun("*/15 * * * *", from);
    const date = new Date(next);
    expect(date.getMinutes()).toBe(15);
    expect(cronMatches(parseCron("*/15 * * * *"), next)).toBe(true);
  });

  test("周一固定时刻跨周", () => {
    const from = localDate("2026-12-23T09:00:00");
    const next = nextCronRun("30 8 * * 1", from);
    expect(new Date(next).getDay()).toBe(1);
    expect(new Date(next).getHours()).toBe(8);
    expect(new Date(next).getMinutes()).toBe(30);
  });

  test("闰年 2 月 29 日", () => {
    const from = localDate("2027-03-01T00:00:00");
    const next = nextCronRun("0 0 29 2 *", from);
    const date = new Date(next);
    expect(date.getMonth()).toBe(1);
    expect(date.getDate()).toBe(29);
    expect(date.getFullYear()).toBe(2028);
  });

  test("连续 5 次严格递增", () => {
    const runs = nextCronRuns("0 12 * * *", localDate("2026-12-23T09:00:00"), 5);
    expect(runs.length).toBe(5);
    for (let i = 1; i < runs.length; i++) {
      expect(runs[i]!).toBeGreaterThan(runs[i - 1]!);
    }
  });
});

describe("说明与时间解析", () => {
  test("describeCron 覆盖常见形态", () => {
    expect(describeCron("* * * * *")).toContain("每分钟");
    expect(describeCron("30 7 * * *")).toContain("07:30");
    expect(describeCron("0 12 * * 1")).toContain("周一");
  });

  test("相对延迟与绝对时间", () => {
    const now = localDate("2026-12-23T09:00:00");
    expect(parseDelayOrAt("+40m", now) - now).toBe(40 * 60_000);
    expect(parseDelayOrAt("2026-12-24T00:00:00", now)).toBe(localDate("2026-12-24T00:00:00"));
    expect(() => parseDelayOrAt("明天", now)).toThrow(CronError);
  });
});
