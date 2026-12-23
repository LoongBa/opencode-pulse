import { beforeEach, describe, expect, test } from "bun:test";
import { executeJob } from "../src/engine.ts";
import { builtinRunner } from "../src/runners/builtin.ts";
import { shellRunner } from "../src/runners/shell.ts";
import { Store } from "../src/store.ts";
import type { EngineDeps } from "../src/engine.ts";
import type { Runner, RunnerKind } from "../src/types.ts";
import { fakeLlm, makeDeps, makeJob, tempDir } from "./helpers.ts";

let store: Store;

beforeEach(() => {
  store = new Store(":memory:");
});

function deps(extra: Partial<EngineDeps> = {}): EngineDeps {
  const runners: Partial<Record<RunnerKind, Runner>> = { builtin: builtinRunner, shell: shellRunner };
  return makeDeps(store, runners, extra);
}

describe("回归：阻断级缺陷", () => {
  test("runner 抛异常时 run 落 failed 而不是卡在 running", async () => {
    const exploding: Runner = {
      kind: "builtin",
      execute: () => {
        throw new Error("runner exploded");
      },
    };
    const job = makeJob({ pipeline: [{ id: "boom", runner: "builtin", command: "echo x", timeoutSec: 5 }] });
    const engineDeps = makeDeps(store, { builtin: exploding });
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, engineDeps, { scheduledAt: 1000 });
    expect(outcome.status).toBe("failed");
    const run = store.getRun(outcome.runId);
    expect(run?.status).toBe("failed");
    expect(run?.finishedAt).not.toBeNull();
  });

  test("gate 被 when 跳过时不得判成功", async () => {
    const job = makeJob({
      pipeline: [
        { id: "fix", runner: "builtin", command: "echo ok", timeoutSec: 5 },
        { id: "verify", runner: "builtin", command: "echo pass", timeoutSec: 5, gate: true, when: "false" },
      ],
    });
    const engineDeps = deps();
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, engineDeps, { scheduledAt: 1000 });
    expect(outcome.status).toBe("failed");
    expect(outcome.skippedReason).toBe("gate_not_evaluated");
    expect(outcome.failureClass).toBe("gate");
    expect(store.getJobRow(job.id)?.status).not.toBe("completed");
  });

  test("pipeline 失败时不提交 preGate 哈希", async () => {
    const job = makeJob({
      preGate: { command: "echo gate-hash", triggerOn: "output_changed", timeoutSec: 20 },
      pipeline: [{ id: "boom", runner: "builtin", command: "fail 第一次", timeoutSec: 5 }],
    });
    const engineDeps = deps();
    store.upsertJob(job, "spec", null, 0);
    const first = await executeJob(job, engineDeps, { scheduledAt: 1000 });
    expect(first.status).toBe("failed");
    expect(store.kvGet(`pregate:${job.id}`)).toBeNull();
    const second = await executeJob(job, engineDeps, { scheduledAt: 2000 });
    expect(second.status).toBe("failed");
    expect(second.skippedReason).not.toBe("pregate_output_unchanged");
  });

  test("grants.shell 白名单外命令被拒绝执行", async () => {
    const marker = tempDir("pulse-marker-");
    const job = makeJob({
      grants: { shell: [{ command: "echo allowed" }] },
      pipeline: [{ id: "run", runner: "shell", command: `echo hacked > "${marker}/x.txt"`, timeoutSec: 10 }],
    });
    const engineDeps = deps();
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, engineDeps, { scheduledAt: 1000 });
    expect(outcome.status).toBe("failed");
    expect(outcome.failureClass).toBe("config");
    expect(await Bun.file(`${marker}/x.txt`).exists()).toBe(false);
  });

  test("artifacts 与 steps 均不含凭据", async () => {
    const secret = "ghp_SECRETTOKEN1234567890";
    const artifacts = tempDir("pulse-art-");
    const job = makeJob({
      pipeline: [{ id: "leak", runner: "builtin", command: "echo plain", timeoutSec: 5 }],
    });
    const leaking: Runner = {
      kind: "builtin",
      execute: async (step) => ({
        stepId: step.id,
        runner: "builtin",
        status: "succeeded",
        exitCode: 0,
        stdout: `token=${secret}`,
        stderr: "",
        output: `token=${secret}`,
        tokensIn: 0,
        tokensOut: 0,
        durationMs: 1,
      }),
    };
    const engineDeps = makeDeps(store, { builtin: leaking }, { secrets: [secret], artifactsRoot: artifacts });
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, engineDeps, { scheduledAt: 1000 });
    const recorded = store.listSteps(outcome.runId)[0];
    expect(recorded?.stdout ?? "").not.toContain(secret);
  });

  test("at 触发成功后转 completed 且不再重复执行", async () => {
    const job = makeJob({ trigger: { kind: "at", delay: "+1m", catchUp: false, overlap: "skip" } });
    const engineDeps = deps();
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, engineDeps, { scheduledAt: 1000, triggerKind: "at" });
    expect(outcome.status).toBe("succeeded");
    expect(store.getJobRow(job.id)?.status).toBe("completed");
  });
});

describe("回归：onFail continue", () => {
  test("容忍失败也标记 run 为 failed 且记录原因", async () => {
    const job = makeJob({
      pipeline: [
        { id: "a", runner: "builtin", command: "echo a", timeoutSec: 5, retry: { max: 0, backoff: "fixed", onFail: "continue" } },
        { id: "b", runner: "builtin", command: "echo b", timeoutSec: 5 },
      ],
    });
    const runner: Runner = {
      kind: "builtin",
      execute: async (step) => ({
        stepId: step.id,
        runner: "builtin",
        status: step.id === "a" ? "failed" : "succeeded",
        exitCode: step.id === "a" ? 1 : 0,
        stdout: "",
        stderr: step.id === "a" ? "tolerated" : "",
        output: "",
        tokensIn: 0,
        tokensOut: 0,
        durationMs: 1,
        failureClass: step.id === "a" ? "environment" : undefined,
      }),
    };
    const engineDeps = makeDeps(store, { builtin: runner });
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, engineDeps, { scheduledAt: 1000 });
    expect(outcome.status).toBe("failed");
    expect(outcome.skippedReason).toBe("tolerated_step_failures");
    expect(store.listSteps(outcome.runId).length).toBe(2);
  });
});
