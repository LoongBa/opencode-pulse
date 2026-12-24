import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.ts";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("v2.3.1 重启对账（U-01）", () => {
  test("working 标 failed/interrupted，已完成不动", () => {
    const store = new Store(":memory:");
    store.createA2aTask({ id: "t-working", messageId: "m1", jobId: "j", occurrenceId: "o1", state: "working", now: 1 });
    store.createA2aTask({ id: "t-done", messageId: "m2", jobId: "j", occurrenceId: "o2", state: "completed", now: 2 });
    const changed = store.failStaleA2aTasks(1000);
    expect(changed).toBe(1);
    expect(store.getA2aTask("t-working")?.state).toBe("failed");
    expect(store.getA2aTask("t-working")?.summary).toBe("interrupted");
    expect(store.getA2aTask("t-done")?.state).toBe("completed");
    store.close();
  });

  test("删除任务同时清 exposure", () => {
    const store = new Store(":memory:");
    store.upsertExposure({ jobId: "job-a", capability: "job-a", now: 1 });
    expect(store.listExposures().length).toBe(1);
    store.deleteExposure("job-a");
    expect(store.listExposures().length).toBe(0);
    store.close();
  });
});

describe("v2.3.1 旧库只读兼容（U-03）", () => {
  test("缺少 a2a_tasks/exposures 时 statsSnapshot 返回 0", () => {
    const dir = tempDir("pulse-legacy-stats-");
    const path = join(dir, "pulse.db");
    const legacy = new Database(path, { create: true });
    legacy.exec(`
      CREATE TABLE jobs (id TEXT PRIMARY KEY, name TEXT NOT NULL, spec_yaml TEXT NOT NULL, enabled INTEGER NOT NULL,
        status TEXT NOT NULL, rules_version INTEGER NOT NULL, next_due_at INTEGER,
        consecutive_failures INTEGER NOT NULL DEFAULT 0, iteration INTEGER NOT NULL DEFAULT 0,
        source_path TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE runs (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, occurrence_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE, trigger_kind TEXT NOT NULL, status TEXT NOT NULL,
        failure_class TEXT, skipped_reason TEXT, attempt_no INTEGER NOT NULL DEFAULT 1,
        parent_run_id TEXT, resume_from_step TEXT, started_at INTEGER NOT NULL, finished_at INTEGER,
        tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0,
        summary TEXT, session_id TEXT);
      CREATE TABLE notifications (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, run_id TEXT, channel TEXT NOT NULL,
        kind TEXT NOT NULL, fingerprint TEXT, severity TEXT NOT NULL, created_at INTEGER NOT NULL,
        suppressed INTEGER NOT NULL DEFAULT 0, ack_at INTEGER, delivery_state TEXT NOT NULL DEFAULT 'delivered');
      CREATE TABLE kv_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
    `);
    legacy.close();
    const store = new Store(path, { readonly: true });
    const stats = store.statsSnapshot(1000);
    expect(stats.a2aTasks).toBe(0);
    expect(stats.a2aWorking).toBe(0);
    expect(stats.runsTotal).toBe(0);
    store.close();
  });
});
