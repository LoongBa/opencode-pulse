import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Store } from "../src/store.ts";
import { createGovernedNotifier, parseQuietHours } from "../src/notify-governance.ts";
import { createWorktree, removeWorktree, resolveRepoRoot } from "../src/worktree.ts";
import { installGitHook, removeGitHook, startFsWatcher, webhookAuthorized } from "../src/watchers.ts";
import { Scheduler } from "../src/scheduler.ts";
import { makeDeps, makeJob, tempDir } from "./helpers.ts";
import type { NotifyPayload } from "../src/types.ts";

const SECRETS: string[] = [];

describe("v2 通知治理", () => {
  test("去重窗口内相同指纹只发一次", async () => {
    const store = new Store(":memory:");
    const sent: NotifyPayload[] = [];
    const notifier = createGovernedNotifier({
      store,
      log: () => {},
      now: () => Date.parse("2026-12-23T10:00:00Z"),
      secrets: SECRETS,
      notify: async (payload) => {
        sent.push(payload);
      },
    });
    const job = makeJob({ delivery: { silentOnNoop: true, channels: ["session_only"], dedupeWindowMin: 60 } });
    const payload: NotifyPayload = {
      jobId: job.id,
      jobName: job.name,
      runId: "r1",
      status: "failed",
      severity: "warn",
      summary: "boom",
      tokens: 0,
      durationMs: 1,
      fingerprint: "fp-1",
    };
    const first = await notifier(payload, job);
    const second = await notifier({ ...payload, runId: "r2" }, job);
    expect(first.delivered).toBe(true);
    expect(second.delivered).toBe(false);
    expect(second.reason).toBe("dedupe");
    expect(sent.length).toBe(1);
    store.close();
  });

  test("免打扰时段抑制非 critical，critical 穿透", async () => {
    const store = new Store(":memory:");
    const sent: NotifyPayload[] = [];
    const now = new Date(2026, 0, 5, 23, 30).getTime();
    const notifier = createGovernedNotifier({
      store,
      log: () => {},
      now: () => now,
      secrets: SECRETS,
      notify: async (payload) => {
        sent.push(payload);
      },
    });
    const job = makeJob({ delivery: { silentOnNoop: true, channels: ["session_only"], quietHours: "23:00-08:00" } });
    const base: NotifyPayload = {
      jobId: job.id,
      jobName: job.name,
      runId: "r1",
      status: "failed",
      severity: "warn",
      summary: "夜间噪音",
      tokens: 0,
      durationMs: 1,
    };
    const quiet = await notifier(base, job);
    expect(quiet.suppressed).toBe(true);
    expect(quiet.reason).toBe("quiet_hours");
    const critical = await notifier({ ...base, severity: "critical", fingerprint: "crit-1" }, job);
    expect(critical.delivered).toBe(true);
    expect(sent.length).toBe(1);
    expect(parseQuietHours("23:00-08:00", now)).toBe(true);
    expect(parseQuietHours("08:00-23:00", now)).toBe(false);
    store.close();
  });

  test("critical 记录后可 ACK", async () => {
    const store = new Store(":memory:");
    const notifier = createGovernedNotifier({ store, log: () => {}, now: () => 1000, secrets: SECRETS, notify: async () => {} });
    const job = makeJob();
    await notifier(
      { jobId: job.id, jobName: job.name, runId: "r1", status: "failed", severity: "critical", summary: "x", tokens: 0, durationMs: 1 },
      job,
    );
    const list = store.listNotifications(10);
    expect(list.length).toBe(1);
    expect(list[0]?.ackAt).toBeNull();
    expect(store.pendingAcks(2000).length).toBe(1);
    expect(store.ackNotification(list[0]!.id, 2000)).toBe(true);
    expect(store.pendingAcks(2000).length).toBe(0);
    store.close();
  });
});

describe("v2 worktree", () => {
  test("创建与清理 worktree", () => {
    const repo = tempDir("pulse-repo-");
    const git = (args: string[]): void => {
      const proc = Bun.spawnSync({ cmd: ["git", ...args], cwd: repo, stdout: "pipe", stderr: "pipe" });
      if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
    };
    git(["init"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "tester"]);
    writeFileSync(join(repo, "a.txt"), "hello", "utf8");
    git(["add", "."]);
    git(["commit", "-m", "init"]);
    expect(resolveRepoRoot(repo)).not.toBeNull();
    const info = createWorktree(repo, "job-wt", Date.parse("2026-12-23T00:00:00Z"));
    expect(info.branch.startsWith("pulse/job-wt-")).toBe(true);
    expect(require("node:fs").existsSync(info.path)).toBe(true);
    removeWorktree(info, true);
    expect(require("node:fs").existsSync(info.path)).toBe(false);
  });
});

describe("v2 watchers", () => {
  test("hook 安装与移除", () => {
    const repo = tempDir("pulse-hook-");
    mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
    const target = installGitHook(repo, "pre-push", "pulse run pre-push-check");
    const content = require("node:fs").readFileSync(target, "utf8");
    expect(content).toContain("# >>> opencode-pulse");
    expect(content).toContain("pulse run pre-push-check");
    expect(removeGitHook(repo, "pre-push")).toBe(true);
  });

  test("fs watcher 命中 glob 后触发回调", async () => {
    const root = tempDir("pulse-watch-");
    const hits: string[] = [];
    const handle = startFsWatcher(root, "**/*.txt", (path) => hits.push(path), 30);
    writeFileSync(join(root, "note.md"), "ignore", "utf8");
    writeFileSync(join(root, "note.txt"), "hit", "utf8");
    await Bun.sleep(150);
    handle.close();
    expect(hits.length).toBe(1);
    expect(hits[0]).toContain("note.txt");
  });

  test("webhook token 校验", () => {
    expect(webhookAuthorized("abc", "abc")).toBe(true);
    expect(webhookAuthorized("abc", "abcd")).toBe(false);
    expect(webhookAuthorized(null, "abc")).toBe(false);
    expect(webhookAuthorized("abc", null)).toBe(false);
  });
});

describe("v2 调度重叠策略", () => {
  test("queue_one：运行中再次到期会排队一次并在结束后补跑", async () => {
    const store = new Store(":memory:");
    const now = Date.parse("2026-12-23T09:00:00Z");
    const slow = {
      kind: "builtin" as const,
      execute: async (step: { id: string }) => {
        await Bun.sleep(80);
        return {
          stepId: step.id,
          runner: "builtin" as const,
          status: "succeeded" as const,
          exitCode: 0,
          stdout: "ok",
          stderr: "",
          output: "ok",
          tokensIn: 0,
          tokensOut: 0,
          durationMs: 80,
        };
      },
    };
    const deps = makeDeps(store, { builtin: slow }, { now: () => now });
    const job = makeJob({
      trigger: { kind: "interval", intervalSec: 60, catchUp: false, overlap: "queue_one" },
      pipeline: [{ id: "slow", runner: "builtin", command: "echo x", timeoutSec: 5 }],
    });
    store.upsertJob(job, "spec", now - 1000, now);
    const scheduler = new Scheduler({ store, deps, jobs: [job], maxConcurrent: 2 });
    const firstTick = scheduler.tick(now);
    await Bun.sleep(20);
    const secondTick = scheduler.tick(now);
    await Promise.all([firstTick, secondTick]);
    const runs = store.listRuns(job.id, 10);
    expect(runs.length).toBe(2);
    store.close();
  });
});
