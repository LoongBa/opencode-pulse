import type { LogFn, NotifyPayload, PulseJob } from "./types.ts";
import { parseDurationMs } from "./cron.ts";

interface DigestEntry {
  job: PulseJob;
  bucketStart: number;
  runs: string[];
  statuses: string[];
  severity: "info" | "warn" | "critical";
  tokens: number;
  durationMs: number;
}

export interface DigestOptions {
  now: () => number;
  log: LogFn;
  notify: (payload: NotifyPayload, job: PulseJob) => Promise<unknown>;
}

const SEVERITY_RANK: Record<DigestEntry["severity"], number> = { info: 0, warn: 1, critical: 2 };

export class DigestAggregator {
  private readonly entries = new Map<string, DigestEntry>();

  constructor(private readonly options: DigestOptions) {}

  add(payload: NotifyPayload, job: PulseJob): boolean {
    const window = job.delivery.digestEveryMin;
    if (!window || window <= 0) return false;
    if (payload.severity === "critical") return false;
    const intervalMs = window * 60_000;
    const now = this.options.now();
    const bucketStart = Math.floor(now / intervalMs) * intervalMs;
    const key = `${job.id}|${bucketStart}`;
    const entry = this.entries.get(key) ?? {
      job,
      bucketStart,
      runs: [],
      statuses: [],
      severity: "info",
      tokens: 0,
      durationMs: 0,
    };
    if (entry.runs.length < 10 && !entry.runs.includes(payload.runId)) entry.runs.push(payload.runId);
    entry.statuses.push(payload.status);
    if (SEVERITY_RANK[payload.severity] > SEVERITY_RANK[entry.severity]) entry.severity = payload.severity;
    entry.tokens += payload.tokens;
    entry.durationMs += payload.durationMs;
    this.entries.set(key, entry);
    this.options.log("debug", "digest.buffered", { jobId: job.id, bucketStart });
    return true;
  }

  async flush(force = false): Promise<number> {
    const now = this.options.now();
    let sent = 0;
    for (const [key, entry] of [...this.entries]) {
      const window = entry.job.delivery.digestEveryMin ?? 0;
      const intervalMs = window * 60_000;
      if (!force && now < entry.bucketStart + intervalMs) continue;
      this.entries.delete(key);
      const failed = entry.statuses.includes("failed") || entry.statuses.includes("timeout");
      const payload: NotifyPayload = {
        jobId: entry.job.id,
        jobName: entry.job.name,
        runId: entry.runs[0] ?? "digest",
        status: failed ? "failed" : (entry.statuses[entry.statuses.length - 1] as NotifyPayload["status"]),
        severity: entry.severity,
        summary: `聚合 ${entry.statuses.length} 次（run: ${entry.runs.join(", ")}）`,
        tokens: entry.tokens,
        durationMs: entry.durationMs,
        fingerprint: `digest|${entry.job.id}|${entry.bucketStart}`,
      };
      try {
        await this.options.notify(payload, entry.job);
        sent += 1;
      } catch (error) {
        this.options.log("warn", "digest.flush_error", {
          jobId: entry.job.id,
          error: (error as Error).message,
        });
        this.entries.set(key, entry);
      }
    }
    return sent;
  }

  size(): number {
    return this.entries.size;
  }
}
