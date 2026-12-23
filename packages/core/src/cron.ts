import { getZonedParts, weekdayOf, zonedTimeToUtc, type ZonedParts } from "./zoned.ts";

export class CronError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CronError";
  }
}

export interface CronSpec {
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  daysOfWeek: number[];
  domRestricted: boolean;
  dowRestricted: boolean;
}

interface ParsedField {
  values: number[];
  restricted: boolean;
}

const MAX_SEARCH_DAYS = 3000;

function parseNumber(raw: string, min: number, max: number, fieldName: string): number {
  if (!/^\d+$/.test(raw)) throw new CronError(`${fieldName} 含非法数值 "${raw}"`);
  const value = Number(raw);
  if (value < min || value > max) throw new CronError(`${fieldName} 超出范围 ${min}-${max}："${raw}"`);
  return value;
}

function parseField(field: string, min: number, max: number, fieldName: string): ParsedField {
  if (field === "*") {
    const values: number[] = [];
    for (let i = min; i <= max; i++) values.push(i);
    return { values, restricted: false };
  }
  const coversWholeRange = /^\*\/1$/.test(field);
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const piece = part.trim();
    if (piece === "") throw new CronError(`${fieldName} 含空段`);
    const [rangePart, stepPart] = piece.split("/");
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) throw new CronError(`${fieldName} 步长非法："${piece}"`);
      step = Number(stepPart);
      if (step < 1) throw new CronError(`${fieldName} 步长必须 ≥ 1："${piece}"`);
    }
    if (rangePart === undefined) throw new CronError(`${fieldName} 非法段："${piece}"`);
    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const [a, b] = rangePart.split("-");
      if (a === undefined || b === undefined) throw new CronError(`${fieldName} 非法范围："${piece}"`);
      start = parseNumber(a, min, max, fieldName);
      end = parseNumber(b, min, max, fieldName);
      if (start > end) throw new CronError(`${fieldName} 范围起止颠倒："${piece}"`);
    } else {
      start = parseNumber(rangePart, min, max, fieldName);
      end = stepPart === undefined ? start : max;
    }
    for (let i = start; i <= end; i += step) values.add(i);
  }
  if (values.size === 0) throw new CronError(`${fieldName} 未解析出任何值`);
  return { values: [...values].sort((a, b) => a - b), restricted: !coversWholeRange };
}

export function parseCron(expr: string): CronSpec {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new CronError(`cron 必须是 5 段（分 时 日 月 周），实际 ${parts.length} 段`);
  }
  const [minutePart, hourPart, domPart, monthPart, dowPart] = parts;
  if (!minutePart || !hourPart || !domPart || !monthPart || !dowPart) {
    throw new CronError("cron 含空段");
  }
  const minutes = parseField(minutePart, 0, 59, "分");
  const hours = parseField(hourPart, 0, 23, "时");
  const daysOfMonth = parseField(domPart, 1, 31, "日");
  const months = parseField(monthPart, 1, 12, "月");
  const dowRaw = parseField(dowPart, 0, 7, "周");
  const daysOfWeek = [...new Set(dowRaw.values.map((v) => (v === 7 ? 0 : v)))].sort((a, b) => a - b);
  return {
    minutes: minutes.values,
    hours: hours.values,
    daysOfMonth: daysOfMonth.values,
    months: months.values,
    daysOfWeek,
    domRestricted: daysOfMonth.restricted,
    dowRestricted: dowRaw.restricted,
  };
}

const MONTH_DAYS: Record<number, number> = {
  1: 31,
  2: 29,
  3: 31,
  4: 30,
  5: 31,
  6: 30,
  7: 31,
  8: 31,
  9: 30,
  10: 31,
  11: 30,
  12: 31,
};

export function cronStaticallyFeasible(spec: CronSpec): boolean {
  if (!spec.domRestricted) return true;
  if (spec.dowRestricted) return true;
  return spec.months.some((month) => {
    const maxDay = MONTH_DAYS[month];
    if (maxDay === undefined) return false;
    return spec.daysOfMonth.some((day) => day <= maxDay);
  });
}

export function matchCalendarDay(spec: CronSpec, parts: ZonedParts): boolean {
  if (!spec.months.includes(parts.month)) return false;
  const domMatch = spec.daysOfMonth.includes(parts.day);
  const dowMatch = spec.daysOfWeek.includes(weekdayOf(parts));
  if (!spec.domRestricted && !spec.dowRestricted) return true;
  if (spec.domRestricted && spec.dowRestricted) return domMatch || dowMatch;
  return spec.domRestricted ? domMatch : dowMatch;
}

export function matchesParts(spec: CronSpec, parts: ZonedParts): boolean {
  if (!spec.minutes.includes(parts.minute)) return false;
  if (!spec.hours.includes(parts.hour)) return false;
  return matchCalendarDay(spec, parts);
}

export function cronMatches(expr: string | CronSpec, at: number, zone?: string): boolean {
  const spec = typeof expr === "string" ? parseCron(expr) : expr;
  return matchesParts(spec, getZonedParts(at, zone));
}

export function nextCronRun(expr: string | CronSpec, from: number, zone?: string): number {
  const spec = typeof expr === "string" ? parseCron(expr) : expr;
  if (!cronStaticallyFeasible(spec)) throw new CronError("cron 在日历上不可能触发");

  const startParts = getZonedParts(from, zone);

  for (let dayOffset = 0; dayOffset <= MAX_SEARCH_DAYS; dayOffset++) {
    const cursor = new Date(Date.UTC(startParts.year, startParts.month - 1, startParts.day + dayOffset));
    const dayParts = {
      year: cursor.getUTCFullYear(),
      month: cursor.getUTCMonth() + 1,
      day: cursor.getUTCDate(),
      hour: 0,
      minute: 0,
      second: 0,
    };
    if (!matchCalendarDay(spec, dayParts)) continue;

    for (const hour of spec.hours) {
      for (const minute of spec.minutes) {
        const resolution = zonedTimeToUtc({ ...dayParts, hour, minute }, zone);
        if (resolution.instant === null) continue;
        if (resolution.instant <= from) continue;
        return resolution.instant;
      }
    }
  }
  throw new CronError("在可搜索窗口内找不到下次触发");
}

export function nextCronRuns(expr: string, from: number, count: number, zone?: string): number[] {
  const spec = parseCron(expr);
  const result: number[] = [];
  let cursor = from;
  for (let i = 0; i < count; i++) {
    const next = nextCronRun(spec, cursor, zone);
    result.push(next);
    cursor = next;
  }
  return result;
}

export function parseDelayOrAt(input: string, now: number): number {
  const trimmed = input.trim();
  if (trimmed.startsWith("+")) {
    return now + parseDurationMs(trimmed.slice(1));
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) throw new CronError(`无法解析时间："${input}"（支持 ISO 8601 或 +40m）`);
  return parsed;
}

const DURATION_UNITS: Record<string, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

export function parseDurationMs(input: string): number {
  const match = /^(\d+)([smhd])$/.exec(input.trim());
  if (!match) throw new CronError(`无法解析时长："${input}"（支持 30s / 40m / 2h / 1d）`);
  const amount = Number(match[1]);
  const unit = match[2];
  const factor = unit ? DURATION_UNITS[unit] : undefined;
  if (factor === undefined) throw new CronError(`未知时长单位："${input}"`);
  return amount * factor;
}

const DOW_NAMES = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function pad(value: number): string {
  return value.toString().padStart(2, "0");
}

export function describeCron(expr: string, zone?: string): string {
  const spec = parseCron(expr);
  const minuteAll = spec.minutes.length === 60;
  const hourAll = spec.hours.length === 24;
  const parts: string[] = [];
  if (minuteAll && hourAll) parts.push("每分钟");
  else if (hourAll) parts.push(`每小时的第 ${spec.minutes.join(",")} 分`);
  else if (spec.minutes.length === 1 && spec.hours.length === 1) {
    const minute = spec.minutes[0] ?? 0;
    const hour = spec.hours[0] ?? 0;
    parts.push(`${pad(hour)}:${pad(minute)}`);
  } else {
    parts.push(`在 ${spec.hours.map(pad).join(",")} 时的第 ${spec.minutes.join(",")} 分`);
  }
  if (spec.months.length !== 12) parts.push(`仅 ${spec.months.join(",")} 月`);
  if (spec.domRestricted && !spec.dowRestricted) parts.push(`每月 ${spec.daysOfMonth.join(",")} 日`);
  if (spec.dowRestricted && !spec.domRestricted) {
    parts.push(`每周 ${spec.daysOfWeek.map((d) => DOW_NAMES[d] ?? String(d)).join("、")}`);
  }
  if (spec.domRestricted && spec.dowRestricted) {
    parts.push(`每月 ${spec.daysOfMonth.join(",")} 日或${spec.daysOfWeek.map((d) => DOW_NAMES[d] ?? String(d)).join("、")}`);
  }
  if (zone) parts.push(`时区 ${zone}`);
  return parts.join("，");
}
