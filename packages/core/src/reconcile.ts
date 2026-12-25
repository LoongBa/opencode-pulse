import type { Store } from "./store.ts";
import type { PulseJob } from "./types.ts";

import { existsSync } from "node:fs";
import type { LogFn } from "./types.ts";

export interface ReconcileResult {
  removed: Array<{ id: string; sourcePath: string }>;
  skippedActive: string[];
}

function insideScope(sourcePath: string, scopeDirs: string[]): boolean {
  const normalized = sourcePath.replace(/\\/g, "/");
  return scopeDirs.some((dir) => normalized.startsWith(`${dir.replace(/\\/g, "/").replace(/\/$/, "")}/`));
}

export function pruneMissingJobs(store: Store, scopeDirs: string[], log: LogFn): ReconcileResult {
  const result: ReconcileResult = { removed: [], skippedActive: [] };
  for (const row of store.listJobRows()) {
    if (!row.source_path) continue;
    if (!insideScope(row.source_path, scopeDirs)) continue;
    if (existsSync(row.source_path)) continue;
    if (store.hasActiveRuns(row.id)) {
      result.skippedActive.push(row.id);
      continue;
    }
    store.removeJob(row.id);
    result.removed.push({ id: row.id, sourcePath: row.source_path });
  }
  if (result.removed.length > 0) {
    log("info", "jobs.reconciled", { removed: result.removed.map((item) => item.id) });
  }
  if (result.skippedActive.length > 0) {
    log("warn", "jobs.reconcile_skipped_active", { jobs: result.skippedActive });
  }
  return result;
}

export function syncExposures(store: Store, jobs: PulseJob[], now: number): void {
  const keep: string[] = [];
  for (const job of jobs) {
    if (job.a2a !== true) continue;
    keep.push(job.id);
    store.upsertExposure({
      jobId: job.id,
      capability: job.id,
      description: job.a2aSkill?.description ?? `Pulse job ${job.id}`,
      inputSchema: job.a2aSkill?.inputSchema,
      outputSchema: job.a2aSkill?.outputSchema,
      allowedCallers: job.a2aCallers,
      now,
    });
  }
  store.deleteMissingExposures(keep);
}
