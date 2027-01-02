import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.ts";
import { createGovernedNotifier } from "../src/notify-governance.ts";
import { installGitHook, removeGitHook } from "../src/watchers.ts";
import { Scheduler } from "../src/scheduler.ts";
import { makeDeps, makeJob } from "./helpers.ts";
import type { NotifyPayload } from "../src/types.ts";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("v2 复核：旧库迁移（B1）", () => {
  test("仅有 v1 表结构与 version=1 的旧库，打开后通知可用", () => {
    const path = join(tempDir("pulse-legacy-"), "pulse.db");
    const legacy = new Database(path, { create: true });
    legacy.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
      INSERT INTO schema_migrations (version, applied_at) VALUES (1, 1);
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
      CREATE TABLE steps (run_id TEXT NOT NULL, step_id TEXT NOT NULL, runner TEXT NOT NULL, status TEXT NOT NULL,
        exit_code INTEGER, stdout TEXT NOT NULL DEFAULT '', stderr TEXT NOT NULL DEFAULT '',
        stdout_ref TEXT, stderr_ref TEXT, tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0, error_fingerprint TEXT, failure_class TEXT, error_message TEXT,
        PRIMARY KEY (run_id, step_id));
      CREATE TABLE kv_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE leases (key TEXT PRIMARY KEY, holder TEXT NOT NULL, expires_at INTEGER NOT NULL);
    `);
    legacy.close();

    const store = new Store(path);
    expect(() =>
      store.recordNotification({
        id: "n1",
        jobId: "job-a",
        runId: "r1",
        channel: "session_only",
        kind: "normal",
        severity: "warn",
        createdAt: 1000,
        suppressed: false,
      }),
    ).not.toThrow();
    expect(store.listNotifications(5).length).toBe(1);
    const versions = (store as unknown as { db: Database }).db
      .query("SELECT version FROM schema_migrations ORDER BY version")
      .all() as Array<{ version: number }>;
    expect(versions.map((row) => row.version)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
    ]);
    const columns = (store as unknown as { db: Database }).db
      .query("PRAGMA table_info(a2a_callbacks)")
      .all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).toEqual([
      "task_id",
      "state",
      "attempts",
      "next_attempt_at",
      "last_error",
      "created_at",
      "updated_at",
    ]);
    store.close();
  });
});

describe("v2 复核：投递失败的状态（B5）", () => {
  test("投递失败记录为 failed 且不进 ACK 队列", async () => {
    const store = new Store(":memory:");
    const notifier = createGovernedNotifier({
      store,
      log: () => {},
      now: () => 1000,
      secrets: [],
      notify: async () => {
        throw new Error("network down");
      },
    });
    const job = makeJob({ delivery: { silentOnNoop: true, channels: ["session_only"] } });
    const payload: NotifyPayload = {
      jobId: job.id,
      jobName: job.name,
      runId: "r1",
      status: "failed",
      severity: "critical",
      summary: "boom",
      tokens: 0,
      durationMs: 1,
    };
    const result = await notifier(payload, job);
    expect(result.delivered).toBe(false);
    expect(result.reason).toContain("delivery_error");
    const rows = store.listNotifications(5);
    expect(rows.length).toBe(1);
    expect(rows[0]?.suppressed).toBe(false);
    expect(store.pendingAcks(2000).length).toBe(0);
    store.close();
  });
});

describe("v2 复核：queue_one 不再补跑已熔断任务（M4）", () => {
  test("tripped 后不补跑", async () => {
    const store = new Store(":memory:");
    const now = Date.parse("2026-12-23T09:00:00Z");
    const failing = {
      kind: "builtin" as const,
      execute: async (step: { id: string }) => {
        await Bun.sleep(40);
        return {
          stepId: step.id,
          runner: "builtin" as const,
          status: "failed" as const,
          exitCode: 1,
          stdout: "",
          stderr: "boom",
          output: "",
          tokensIn: 0,
          tokensOut: 0,
          durationMs: 40,
          failureClass: "environment" as const,
        };
      },
    };
    const deps = makeDeps(store, { builtin: failing }, { now: () => now });
    const job = makeJob({
      trigger: { kind: "interval", intervalSec: 60, catchUp: false, overlap: "queue_one" },
      guard: { maxConsecutiveFailures: 1 },
      pipeline: [{ id: "run", runner: "builtin", command: "echo x", timeoutSec: 5 }],
    });
    store.upsertJob(job, "spec", now - 1000, now);
    const scheduler = new Scheduler({ store, deps, jobs: [job], maxConcurrent: 2 });
    const firstTick = scheduler.tick(now);
    await Bun.sleep(10);
    const secondTick = scheduler.tick(now);
    await Promise.all([firstTick, secondTick]);
    expect(store.listRuns(job.id, 10).length).toBe(1);
    expect(store.getJobRow(job.id)?.status).toBe("tripped");
    store.close();
  });
});

describe("v2 复核：hook 幂等与移除（M8）", () => {
  test("重复安装只保留一份命令，移除后不留标记", () => {
    const repo = tempDir("pulse-hook2-");
    const hooks = join(repo, ".git", "hooks");
    require("node:fs").mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, "pre-push"), "#!/bin/sh\necho user-hook\n", "utf8");
    installGitHook(repo, "pre-push", "bun pulse run check");
    installGitHook(repo, "pre-push", "bun pulse run check");
    const content = readFileSync(join(hooks, "pre-push"), "utf8");
    const occurrences = content.split("bun pulse run check").length - 1;
    expect(occurrences).toBe(1);
    expect(content).toContain("echo user-hook");
    removeGitHook(repo, "pre-push");
    const cleaned = existsSync(join(hooks, "pre-push")) ? readFileSync(join(hooks, "pre-push"), "utf8") : "";
    expect(cleaned).not.toContain("bun pulse run check");
    expect(cleaned).not.toContain("managed by opencode-pulse");
  });
});

describe("v2 复核：崩溃残留对账（M7）", () => {
  test("启动对账把陈旧 running 标为 failed", () => {
    const store = new Store(":memory:");
    const now = 10_000_000;
    store.insertRun({
      id: "stale",
      jobId: "job-a",
      occurrenceId: "occ",
      idempotencyKey: "k-stale",
      triggerKind: "interval",
      attemptNo: 1,
      startedAt: now - 3_600_000,
    });
    const changed = store.failStaleRuns(now - 600_000, now);
    expect(changed).toBe(1);
    const run = store.getRun("stale");
    expect(run?.status).toBe("failed");
    expect(run?.failureClass).toBe("interrupted");
    store.close();
  });
});
