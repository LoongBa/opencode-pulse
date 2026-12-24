import { parseDurationMs } from "./cron.ts";
import { executeJob, type EngineDeps, type ExecuteOptions } from "./engine.ts";
import { computeNextDue } from "./spec.ts";
import type { Store } from "./store.ts";
import type { JobStatus, PulseJob, RunOutcome } from "./types.ts";
import { readGitInfo } from "./scope.ts";
import { pruneKept } from "./worktree.ts";

export interface SchedulerOptions {
  store: Store;
  deps: EngineDeps;
  jobs: PulseJob[];
  tickMs?: number;
  maxConcurrent?: number;
  frequencyGuardPerHour?: number;
  holder?: string;
}

export interface TickResult {
  executed: RunOutcome[];
  skipped: Array<{ jobId: string; reason: string }>;
}

interface DueJob {
  job: PulseJob;
  dueAt: number;
  slot: number;
}

export class Scheduler {
  private readonly store: Store;
  private readonly deps: EngineDeps;
  private jobs: PulseJob[];
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly tickMs: number;
  private readonly maxConcurrent: number;
  private readonly frequencyGuardPerHour: number;
  private readonly holder: string;
  private readonly active = new Map<string, number>();
  private readonly queued = new Map<string, number>();

  constructor(options: SchedulerOptions) {
    this.store = options.store;
    this.deps = options.deps;
    this.jobs = options.jobs;
    this.tickMs = options.tickMs ?? 30_000;
    this.maxConcurrent = options.maxConcurrent ?? 2;
    this.frequencyGuardPerHour = options.frequencyGuardPerHour ?? 60;
    this.holder = options.holder ?? `scheduler-${process.pid}`;
  }

  setJobs(jobs: PulseJob[]): void {
    this.jobs = jobs;
  }

  private activeCount(jobId: string): number {
    return this.active.get(jobId) ?? 0;
  }

  private totalActive(): number {
    let total = 0;
    for (const count of this.active.values()) total += count;
    return total;
  }

  async tick(now = this.deps.now()): Promise<TickResult> {
    return this.tickInternal(now);
  }

  async dispatchEvent(
    job: PulseJob,
    options: { triggerKind?: PulseJob["trigger"]["kind"]; signal?: AbortSignal; now?: number } = {},
  ): Promise<RunOutcome | null> {
    const now = options.now ?? this.deps.now();
    const row = this.store.getJobRow(job.id);
    const status = (row?.status as JobStatus | undefined) ?? job.status;
    if (!job.enabled || status !== "active") return null;
    if (this.activeCount(job.id) > 0 && job.trigger.overlap === "skip") return null;
    if (this.totalActive() >= this.maxConcurrent) return null;
    const recent = this.store.countOccurrencesSince(job.id, now - 3_600_000);
    if (recent >= this.frequencyGuardPerHour) return null;
    this.active.set(job.id, this.activeCount(job.id) + 1);
    try {
      return await executeJob(job, this.deps, {
        triggerKind: options.triggerKind ?? "event",
        scheduledAt: now,
        slot: 0,
        signal: options.signal,
      });
    } finally {
      const remaining = this.activeCount(job.id) - 1;
      if (remaining > 0) this.active.set(job.id, remaining);
      else this.active.delete(job.id);
    }
  }

  private async tickInternal(now: number): Promise<TickResult> {
    const executed: RunOutcome[] = [];
    const skipped: Array<{ jobId: string; reason: string }> = [];
    if (!this.store.acquireLease("scheduler", this.holder, Math.max(30, Math.ceil(this.tickMs / 1000) * 6), now)) {
      return { executed, skipped: [{ jobId: "*", reason: "lease_held_by_other" }] };
    }
    this.store.kvSet("heartbeat_at", String(now), now);

    const due: DueJob[] = [];
    const slotAssignment = new Map<string, number>();
    const nextSlot = (jobId: string): number => {
      const current = slotAssignment.get(jobId) ?? this.activeCount(jobId);
      slotAssignment.set(jobId, current + 1);
      return current;
    };
    for (const job of this.jobs) {
      if (!job.enabled) continue;
      const row = this.store.getJobRow(job.id);
      const status = (row?.status as JobStatus | undefined) ?? job.status;
      if (status !== "active") continue;
      const dueAt = row?.next_due_at ?? computeNextDue(job, now);
      if (row && row.next_due_at === null) {
        this.store.updateJobState(job.id, { nextDueAt: dueAt }, now);
        continue;
      }
      if (dueAt === null || dueAt > now) continue;

      if (this.activeCount(job.id) > 0) {
        if (job.trigger.overlap === "parallel") {
          if (this.totalActive() >= this.maxConcurrent) {
            skipped.push({ jobId: job.id, reason: "max_concurrent" });
            continue;
          }
        } else if (job.trigger.overlap === "queue_one") {
          if (!this.queued.has(job.id)) this.queued.set(job.id, 1);
          skipped.push({ jobId: job.id, reason: "overlap_queued" });
          continue;
        } else {
          skipped.push({ jobId: job.id, reason: "overlap_running" });
          continue;
        }
      }

      const recent = this.store.countOccurrencesSince(job.id, now - 3_600_000);
      if (recent >= this.frequencyGuardPerHour) {
        this.store.updateJobState(
          job.id,
          { status: "paused", nextDueAt: null, pausedReason: "frequency_guard" },
          now,
        );
        this.deps.log("warn", "job.paused_frequency_guard", { jobId: job.id, recent });
        skipped.push({ jobId: job.id, reason: "frequency_guard" });
        continue;
      }
      due.push({ job, dueAt, slot: nextSlot(job.id) });
    }

    const queue: DueJob[] = [];
    for (const item of due) {
      if (this.totalActive() >= this.maxConcurrent) {
        if (item.job.trigger.overlap === "queue_one") {
          if (!this.queued.has(item.job.id)) this.queued.set(item.job.id, 1);
        }
        skipped.push({ jobId: item.job.id, reason: "max_concurrent" });
        continue;
      }
      queue.push(item);
    }

    const workers: Promise<void>[] = [];
    const next = (): DueJob | null => queue.shift() ?? null;
    for (let i = 0; i < Math.max(1, this.maxConcurrent); i++) {
      workers.push(
        (async () => {
          for (;;) {
            const item = next();
            if (!item) return;
            const { job, dueAt, slot } = item;
            this.active.set(job.id, this.activeCount(job.id) + 1);
            try {
              this.renewLease(now);
              const options: ExecuteOptions = { scheduledAt: dueAt, slot };
              const outcome = await executeJob(job, this.deps, options);
              if (!outcome.duplicated) executed.push(outcome);
              const current = this.store.getJobRow(job.id);
              if (current && current.status === "active") {
                const nextDue = computeNextDue(job, this.deps.now());
                this.store.updateJobState(job.id, { nextDueAt: nextDue }, this.deps.now());
              }
            } catch (error) {
              this.deps.log("error", "job.execute_error", { jobId: job.id, error: (error as Error).message });
              skipped.push({ jobId: job.id, reason: `execute_error: ${(error as Error).message}` });
            } finally {
              const remaining = this.activeCount(job.id) - 1;
              if (remaining > 0) this.active.set(job.id, remaining);
              else this.active.delete(job.id);
              this.renewLease(this.deps.now());
              if (this.queued.has(job.id) && this.activeCount(job.id) === 0) {
                this.queued.delete(job.id);
                const row = this.store.getJobRow(job.id);
                const status = row?.status ?? job.status;
                if (job.enabled && status === "active" && this.totalActive() < this.maxConcurrent) {
                  queue.push({ job, dueAt: this.deps.now(), slot: 0 });
                }
              }
            }
          }
        })(),
      );
    }
    await Promise.all(workers);

    this.maybePrune(now);
    return { executed, skipped };
  }

  private renewLease(now: number): void {
    this.store.acquireLease("scheduler", this.holder, Math.max(30, Math.ceil(this.tickMs / 1000) * 6), now);
  }

  private maybePrune(now: number): void {
    const last = Number(this.store.kvGet("last_prune_at") ?? "0");
    if (now - last < 3_600_000) return;
    for (const job of this.jobs) {
      try {
        const retentionMs = parseDurationMs(job.retention.history);
        this.store.prune(now, retentionMs, job.id);
        this.store.pruneNotifications(now, retentionMs, job.id);
      } catch (error) {
        this.deps.log("warn", "retention.invalid", { jobId: job.id, error: (error as Error).message });
      }
      if (job.retention.keepWorktree) {
        try {
          const keepMs = parseDurationMs(job.retention.keepWorktree);
          const repoRoot = readGitInfo(this.deps.workdir(job)).root || this.deps.workdir(job);
          const result = pruneKept(repoRoot, now, keepMs, (message, detail) =>
            this.deps.log("warn", "keep.prune", { jobId: job.id, message, ...detail }),
          );
          if (result.removed > 0 || result.failed > 0) {
            this.deps.log("info", "keep.pruned", { jobId: job.id, ...result });
          }
        } catch (error) {
          this.deps.log("warn", "keep.prune_error", { jobId: job.id, error: (error as Error).message });
        }
      }
    }
    this.store.pruneOrphanNotifications(now, 30 * 86_400_000);
    this.store.pruneA2aTasks(now, 7 * 86_400_000);
    this.store.pruneOrphanA2aTasks(now, 7 * 86_400_000);
    this.store.kvSet("last_prune_at", String(now), now);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch((error: unknown) => {
        this.deps.log("error", "scheduler.tick_error", { error: (error as Error).message });
      });
    }, this.tickMs);
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    this.store.releaseLease("scheduler", this.holder);
  }
}
