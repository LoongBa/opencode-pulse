import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { executeJob } from "../src/engine.ts";
import { echoRunner, makeDeps, makeJob, tempDir } from "./helpers.ts";
import { builtinRunner } from "../src/runners/builtin.ts";
import { shellRunner } from "../src/runners/shell.ts";
import { Store } from "../src/store.ts";
import { validateJob } from "../src/spec.ts";
import { evaluate } from "../src/expr.ts";
import type { Runner, RunnerKind } from "../src/types.ts";

let store: Store;

beforeEach(() => {
  store = new Store(":memory:");
});

describe("复评补充回归", () => {
  test("dry-run 不获取 guard.lock 租约", async () => {
    const job = makeJob({
      guard: { maxConsecutiveFailures: 3, lock: { scope: "global", waitSec: 0 } },
    });
    const deps = makeDeps(store, { builtin: builtinRunner });
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, deps, { dryRun: true, scheduledAt: 1000 });
    expect(outcome.status).toBe("skipped");
    expect(store.hasLease("lock:global", 1000)).toBe(false);
  });

  test("dry-run 不执行 preGate 命令", async () => {
    const marker = tempDir("pulse-dry-gate-");
    const job = makeJob({
      preGate: { command: `echo touched > "${marker}/side-effect.txt"`, triggerOn: "non_zero", timeoutSec: 20 },
      pipeline: [{ id: "run", runner: "builtin", command: "echo ok", timeoutSec: 5 }],
    });
    const deps = makeDeps(store, { builtin: builtinRunner });
    store.upsertJob(job, "spec", null, 0);
    await executeJob(job, deps, { dryRun: true, scheduledAt: 1000 });
    expect(await Bun.file(`${marker}/side-effect.txt`).exists()).toBe(false);
  });

  test("artifacts 文件同样脱敏", async () => {
    const secret = "ghp_ARTIFACTSECRET1234567";
    const artifacts = tempDir("pulse-art2-");
    const job = makeJob({
      pipeline: [{ id: "leak", runner: "shell", command: `echo ${secret}`, timeoutSec: 10 }],
    });
    const deps = makeDeps(store, { shell: shellRunner }, { secrets: [secret], artifactsRoot: artifacts });
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, deps, { scheduledAt: 1000 });
    const file = readFileSync(`${artifacts}/${outcome.runId}/leak.stdout.txt`, "utf8");
    expect(file).not.toContain(secret);
    expect(outcome.steps[0]?.stdout ?? "").not.toContain(secret);
  });
  test("表达式禁止原型链访问", () => {
    expect(() => evaluate("env.__proto__", { env: { A: "1" } })).toThrow();
    expect(() => evaluate("job.constructor", { job: { id: "x" } })).toThrow();
  });

  test("YAML 改 cron 后 next_due_at 刷新", () => {
    const job = makeJob({ trigger: { kind: "cron", cron: "0 12 * * *", catchUp: false, overlap: "skip" } });
    const from = Date.parse("2026-12-23T09:00:00");
    store.upsertJob(job, "cron:0 12", Date.parse("2026-12-23T12:00:00"), from);
    expect(store.getJobRow(job.id)?.next_due_at).toBe(Date.parse("2026-12-23T12:00:00"));
    store.upsertJob(job, "cron:0 3", Date.parse("2026-12-24T03:00:00"), from);
    expect(store.getJobRow(job.id)?.next_due_at).toBe(Date.parse("2026-12-24T03:00:00"));
  });

  test("成功 run 会触发通知", async () => {
    const calls: Array<{ status: string }> = [];
    const job = makeJob({ delivery: { silentOnNoop: true, channels: ["session_only"] } });
    const deps = makeDeps(store, { builtin: echoRunner }, {
      notify: async (payload) => {
        calls.push({ status: payload.status });
      },
    });
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, deps, { scheduledAt: 1000 });
    expect(outcome.status).toBe("succeeded");
    expect(calls.map((item) => item.status)).toContain("succeeded");
  });

  test("overlap queue_one / parallel 在 v2 被接受", () => {
    const result = validateJob({
      specVersion: 1,
      id: "job-ov",
      name: "ov",
      trigger: { kind: "interval", intervalSec: 60, overlap: "queue_one", catchUp: false },
      pipeline: [{ id: "a", runner: "builtin", command: "echo a", timeoutSec: 5 }],
      guard: { maxConsecutiveFailures: 3 },
      delivery: { silentOnNoop: true, channels: ["session_only"] },
      retention: { history: "30d", artifacts: "7d" },
    });
    expect(result.ok).toBe(true);
    expect(result.job?.trigger.overlap).toBe("queue_one");
  });
});
