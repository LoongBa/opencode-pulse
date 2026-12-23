import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Store } from "../src/store.ts";
import { executeJob } from "../src/engine.ts";
import { startFsPoller } from "../src/watchers.ts";
import { DigestAggregator } from "../src/digest.ts";
import { createWorktree, pruneKept, writeKeepNoteJson } from "../src/worktree.ts";
import { createGovernedNotifier } from "../src/notify-governance.ts";
import { makeDeps, makeJob, tempDir } from "./helpers.ts";
import type { NotifyPayload, Runner } from "../src/types.ts";

function gitInit(repo: string): void {
  const run = (args: string[]): void => {
    const proc = Bun.spawnSync({ cmd: ["git", ...args], cwd: repo, stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  };
  run(["init"]);
  run(["config", "user.email", "t@example.com"]);
  run(["config", "user.name", "tester"]);
  writeFileSync(join(repo, "seed.txt"), "seed", "utf8");
  run(["add", "."]);
  run(["commit", "-m", "init"]);
}

describe("v2.2 轮询兜底（K-01）", () => {
  test("快照 diff 命中子目录新文件，忽略 .pulse 与 node_modules", async () => {
    const batches: string[][] = [];
    let state = new Map<string, string>([["src/a.md", "1:1"]]);
    const handle = startFsPoller({
      root: "/virtual",
      pattern: "**/*.txt",
      intervalMs: 20,
      scan: () => state,
      onBatch: (paths) => batches.push(paths),
    });
    try {
      const next = new Map(state);
      next.set("src/deep/b.txt", "2:2");
      next.set(".pulse/tool.txt", "3:3");
      next.set("node_modules/x.txt", "4:4");
      state = next;
      await Bun.sleep(90);
      const flat = batches.flat();
      expect(flat).toContain("src/deep/b.txt");
      expect(flat.some((path) => path.startsWith(".pulse/"))).toBe(false);
      expect(flat.some((path) => path.startsWith("node_modules/"))).toBe(false);

      const manual = handle.scanOnce();
      expect(manual.length).toBe(0);
    } finally {
      handle.close();
    }
  });

  test("条目达上限时 degraded 并告警", () => {
    const warnings: string[] = [];
    const state = new Map<string, string>([["a.txt", "1:1"], ["b.txt", "2:2"]]);
    const handle = startFsPoller({
      root: "/virtual",
      pattern: "**/*.txt",
      intervalMs: 1000,
      maxEntries: 2,
      scan: () => state,
      onWarn: (message) => warnings.push(message),
    });
    expect(handle.degraded).toBe(true);
    expect(warnings.length).toBe(1);
    handle.close();
  });
});

describe("v2.2 digest 聚合（K-02/K-03/K-07）", () => {
  test("窗口内缓冲，flush 合并为一条摘要", async () => {
    let now = Date.parse("2026-12-23T10:00:10Z");
    const sent: NotifyPayload[] = [];
    const aggregator = new DigestAggregator({
      now: () => now,
      log: () => {},
      notify: async (payload) => {
        sent.push(payload);
      },
    });
    const job = makeJob({ delivery: { silentOnNoop: true, channels: ["session_only"], digestEveryMin: 1 } });
    const base: NotifyPayload = {
      jobId: job.id,
      jobName: job.name,
      runId: "r1",
      status: "failed",
      severity: "warn",
      summary: "boom",
      tokens: 1,
      durationMs: 1,
    };
    expect(aggregator.add(base, job)).toBe(true);
    expect(aggregator.add({ ...base, runId: "r2" }, job)).toBe(true);
    await aggregator.flush();
    expect(sent.length).toBe(0);
    now = Date.parse("2026-12-23T10:01:10Z");
    await aggregator.flush();
    expect(sent.length).toBe(1);
    expect(sent[0]?.summary).toContain("聚合 2 次");
    expect(sent[0]?.fingerprint).toContain("digest|");
    expect(sent[0]?.runId).toBe("r1");
  });

  test("critical 不进 digest；无 digest 配置直通", () => {
    let now = 0;
    const aggregator = new DigestAggregator({ now: () => now, log: () => {}, notify: async () => {} });
    const job = makeJob({ delivery: { silentOnNoop: true, channels: ["session_only"], digestEveryMin: 1 } });
    const critical: NotifyPayload = {
      jobId: job.id,
      jobName: job.name,
      runId: "r1",
      status: "failed",
      severity: "critical",
      summary: "crit",
      tokens: 0,
      durationMs: 0,
    };
    expect(aggregator.add(critical, job)).toBe(false);
    const plainJob = makeJob({ id: "job-plain" });
    expect(aggregator.add({ ...critical, severity: "warn", jobId: "job-plain" }, plainJob)).toBe(false);
  });
});

describe("v2.2 keep worktree 回收（K-04）", () => {
  test("过期 note 与 worktree 被清理，未过期保留", () => {
    const repo = tempDir("pulse-keep-repo-");
    gitInit(repo);
    const now = Date.now();
    const old = createWorktree(repo, "job-old", now - 10 * 86_400_000);
    const fresh = createWorktree(repo, "job-fresh", now);
    writeKeepNoteJson(repo, { name: "job-old", path: old.path, branch: old.branch, createdAt: now - 8 * 86_400_000 });
    writeKeepNoteJson(repo, { name: "job-fresh", path: fresh.path, branch: fresh.branch, createdAt: now });
    const result = pruneKept(repo, now, 7 * 86_400_000, () => {});
    expect(result.removed).toBe(1);
    expect(existsSync(old.path)).toBe(false);
    expect(existsSync(join(repo, ".pulse", "keep", "job-old.json"))).toBe(false);
    expect(existsSync(fresh.path)).toBe(true);
    expect(existsSync(join(repo, ".pulse", "keep", "job-fresh.json"))).toBe(true);
  });
});

describe("v2.2 存储即脱敏（K-05）", () => {
  test("异常信息中的 secret 不入库", async () => {
    const secret = "ghp_STORAGESECRET1234567890";
    const store = new Store(":memory:");
    const exploding: Runner = {
      kind: "builtin",
      execute: () => {
        throw new Error(`provider failed with token=${secret}`);
      },
    };
    const job = makeJob({ pipeline: [{ id: "boom", runner: "builtin", command: "echo x", timeoutSec: 5 }] });
    const deps = makeDeps(store, { builtin: exploding }, { secrets: [secret] });
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, deps, { scheduledAt: Date.now() });
    expect(outcome.status).toBe("failed");
    const run = store.getRun(outcome.runId);
    expect(run?.skippedReason ?? "").not.toContain(secret);
    expect(JSON.stringify(run)).not.toContain(secret);
    store.close();
  });
});

describe("v2.2 通知治理与 digest 组合", () => {
  test("digest 摘要仍走治理（去重生效）", async () => {
    const store = new Store(":memory:");
    const sent: NotifyPayload[] = [];
    const governed = createGovernedNotifier({
      store,
      log: () => {},
      now: () => 1000,
      secrets: [],
      notify: async (payload) => {
        sent.push(payload);
      },
    });
    let now = 1000;
    const aggregator = new DigestAggregator({ now: () => now, log: () => {}, notify: governed });
    const job = makeJob({ delivery: { silentOnNoop: true, channels: ["session_only"], digestEveryMin: 1 } });
    const payload: NotifyPayload = {
      jobId: job.id,
      jobName: job.name,
      runId: "r1",
      status: "failed",
      severity: "warn",
      summary: "x",
      tokens: 0,
      durationMs: 1,
    };
    aggregator.add(payload, job);
    now = 70_000;
    await aggregator.flush();
    expect(sent.length).toBe(1);
    const notifications = store.listNotifications(10);
    expect(notifications.length).toBe(1);
    expect(notifications[0]?.kind).toBe("normal");
    store.close();
  });
});
