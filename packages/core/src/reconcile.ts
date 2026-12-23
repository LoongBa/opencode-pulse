import { existsSync } from "node:fs";
import type { Store } from "./store.ts";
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
