export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export type ZoneResolutionKind = "exact" | "ambiguous" | "nonexistent";

export interface ZoneResolution {
  instant: number | null;
  kind: ZoneResolutionKind;
}

const FORMATTER_CACHE_LIMIT = 32;
const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(zone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(zone);
  if (cached) {
    formatterCache.delete(zone);
    formatterCache.set(zone, cached);
    return cached;
  }
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  if (formatterCache.size >= FORMATTER_CACHE_LIMIT) {
    const oldest = formatterCache.keys().next().value;
    if (oldest !== undefined) formatterCache.delete(oldest);
  }
  formatterCache.set(zone, formatter);
  return formatter;
}

export function systemZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function isValidZone(zone: string): boolean {
  try {
    formatterFor(zone);
    return true;
  } catch {
    return false;
  }
}

export function getZonedParts(instant: number, zone?: string): ZonedParts {
  const effective = zone ?? systemZone();
  const parts = formatterFor(effective).formatToParts(new Date(instant));
  const read = (type: string): number => {
    const found = parts.find((item) => item.type === type);
    return found ? Number(found.value) : 0;
  };
  return {
    year: read("year"),
    month: read("month"),
    day: read("day"),
    hour: read("hour"),
    minute: read("minute"),
    second: read("second"),
  };
}

export function zonedPartsToUtcMs(parts: ZonedParts): number {
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

export function zoneOffsetMs(instant: number, zone?: string): number {
  const truncated = Math.floor(instant / 1000) * 1000;
  return zonedPartsToUtcMs(getZonedParts(truncated, zone)) - truncated;
}

function sameWallClock(a: ZonedParts, b: ZonedParts): boolean {
  return (
    a.year === b.year &&
    a.month === b.month &&
    a.day === b.day &&
    a.hour === b.hour &&
    a.minute === b.minute &&
    a.second === b.second
  );
}

const CANDIDATE_SHIFTS_MS = [-2 * 3_600_000, -3_600_000, -1_800_000, -900_000, 0, 900_000, 1_800_000, 3_600_000, 2 * 3_600_000];

export function zonedTimeToUtc(parts: ZonedParts, zone?: string): ZoneResolution {
  const want = zonedPartsToUtcMs(parts);
  let guess = want;
  for (let i = 0; i < 4; i++) {
    const offset = zoneOffsetMs(guess, zone);
    const next = want - offset;
    if (Math.abs(next - guess) <= 1000) {
      guess = next;
      break;
    }
    guess = next;
  }
  const candidates = new Set<number>();
  for (const shift of CANDIDATE_SHIFTS_MS) {
    const instant = guess + shift;
    if (sameWallClock(getZonedParts(instant, zone), parts)) candidates.add(instant);
  }
  if (candidates.size === 0) return { instant: null, kind: "nonexistent" };
  const sorted = [...candidates].sort((a, b) => a - b);
  const earliest = sorted[0] ?? null;
  return { instant: earliest, kind: sorted.length > 1 ? "ambiguous" : "exact" };
}

export function zonedMinutes(parts: ZonedParts): number {
  return parts.hour * 60 + parts.minute;
}

export function windowContains(window: string, parts: ZonedParts): boolean {
  const match = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(window.trim());
  if (!match) return true;
  const start = Number(match[1]) * 60 + Number(match[2]);
  const end = Number(match[3]) * 60 + Number(match[4]);
  const current = zonedMinutes(parts);
  if (start === end) return true;
  if (start < end) return current >= start && current < end;
  return current >= start || current < end;
}

export function weekdayOf(parts: ZonedParts): number {
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay();
}
