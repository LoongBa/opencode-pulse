import { beforeEach, describe, expect, test } from "bun:test";
import { executeJob } from "../src/engine.ts";
import { builtinRunner } from "../src/runners/builtin.ts";
import { llmRunner } from "../src/runners/llm.ts";
import { Store } from "../src/store.ts";
import type { EngineDeps } from "../src/engine.ts";
import type { RunnerKind } from "../src/types.ts";
import { fakeLlm, makeDeps, makeJob } from "./helpers.ts";

let store: Store;

beforeEach(() => {
  store = new Store(":memory:");
});

function depsWith(llmOutput = "done", extra: Partial<EngineDeps> = {}): EngineDeps {
  const runners: Partial<Record<RunnerKind, typeof builtinRunner>> = { builtin: builtinRunner, llm: llmRunner };
  return makeDeps(store, runners, { llm: fakeLlm(llmOutput), ...extra });
}

describe("引擎执行", () => {
  test("preGate output_changed：第二次无变更 0 Token", async () => {
    const job = makeJob({
      preGate: { command: "echo stable-output", triggerOn: "output_changed", timeoutSec: 20 },
      pipeline: [{ id: "think", runner: "llm", prompt: "分析", timeoutSec: 30 }],
    });
    const deps = depsWith("ok");
    store.upsertJob(job, "spec", null, 0);
    const first = await executeJob(job, deps, { scheduledAt: 1000 });
    expect(first.status).toBe("succeeded");
    const llm = deps.llm as unknown as { calls: number };
    expect(llm.calls).toBe(1);
    const second = await executeJob(job, deps, { scheduledAt: 2000 });
    expect(second.status).toBe("skipped");
    expect(second.skippedReason).toBe("pregate_output_unchanged");
    expect(llm.calls).toBe(1);
  });

  test("L1 onlyIf 不满足时跳过且不调用模型", async () => {
    const job = makeJob({
      trigger: { kind: "manual", onlyIf: "weekday == 6", catchUp: false, overlap: "skip" },
      pipeline: [{ id: "think", runner: "llm", prompt: "分析", timeoutSec: 30 }],
    });
    const deps = depsWith();
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, deps, { scheduledAt: 1000 });
    expect(outcome.status).toBe("skipped");
    expect(outcome.skippedReason).toBe("condition_onlyIf_false");
    expect((deps.llm as unknown as { calls: number }).calls).toBe(0);
  });

  test("skipIf 为真时跳过", async () => {
    const job = makeJob({
      trigger: {
        kind: "manual",
        skipIf: "kv.lastHash == 'same'",
        catchUp: false,
        overlap: "skip",
      },
    });
    store.kvSet("pulse:test", "1", 0);
    store.kvSet("lastHash", "same", 0);
    const deps = depsWith();
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, deps, { scheduledAt: 1000 });
    expect(outcome.status).toBe("skipped");
    expect(outcome.skippedReason).toBe("condition_skipIf_true");
  });

  test("gate 失败归类为 gate 且不伪造成功", async () => {
    const job = makeJob({
      pipeline: [
        { id: "fix", runner: "builtin", command: "echo fixed", timeoutSec: 10 },
        { id: "verify", runner: "builtin", command: "fail 类型错误仍在", timeoutSec: 10, gate: true },
      ],
    });
    const deps = depsWith();
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, deps, { scheduledAt: 1000 });
    expect(outcome.status).toBe("failed");
    expect(outcome.gatePassed).toBe(false);
    expect(outcome.failureClass).toBe("gate");
    const steps = store.listSteps(outcome.runId);
    expect(steps.find((step) => step.stepId === "verify")?.status).toBe("failed");
  });

  test("相同 occurrence 幂等", async () => {
    const job = makeJob();
    const deps = depsWith();
    store.upsertJob(job, "spec", null, 0);
    const first = await executeJob(job, deps, { scheduledAt: 5000 });
    const second = await executeJob(job, deps, { scheduledAt: 5000 });
    expect(second.runId).toBe(first.runId);
    expect(store.listRuns(job.id, 10).length).toBe(1);
  });

  test("日 Token 预算阻断", async () => {
    const job = makeJob({
      guard: { maxConsecutiveFailures: 3, maxDailyTokens: 10 },
      pipeline: [{ id: "think", runner: "llm", prompt: "x", timeoutSec: 30 }],
    });
    const deps = depsWith();
    store.upsertJob(job, "spec", null, 0);
    const first = await executeJob(job, deps, { scheduledAt: 1000 });
    expect(first.status).toBe("succeeded");
    const second = await executeJob(job, deps, { scheduledAt: 2000 });
    expect(second.status).toBe("skipped");
    expect(second.skippedReason).toBe("daily_token_budget_exceeded");
  });

  test("连续失败触发熔断", async () => {
    const job = makeJob({
      guard: { maxConsecutiveFailures: 3 },
      pipeline: [{ id: "boom", runner: "builtin", command: "fail 同样的错误", timeoutSec: 10 }],
    });
    const deps = depsWith();
    store.upsertJob(job, "spec", null, 0);
    for (let i = 0; i < 3; i++) {
      await executeJob(job, deps, { scheduledAt: 1000 + i * 1000 });
    }
    expect(store.getJobRow(job.id)?.status).toBe("tripped");
  });

  test("相同报错指纹 3 轮触发熔断", async () => {
    const job = makeJob({
      guard: { maxConsecutiveFailures: 10 },
      pipeline: [{ id: "boom", runner: "builtin", command: "fail TypeError at line 42:7", timeoutSec: 10 }],
    });
    const deps = depsWith();
    store.upsertJob(job, "spec", null, 0);
    for (let i = 0; i < 3; i++) {
      await executeJob(job, deps, { scheduledAt: 1000 + i * 1000 });
    }
    const row = store.getJobRow(job.id);
    expect(row?.status).toBe("tripped");
  });

  test("成功后 stopOnPass 完成任务", async () => {
    const job = makeJob({
      pipeline: [
        { id: "fix", runner: "builtin", command: "echo ok", timeoutSec: 10 },
        { id: "verify", runner: "builtin", command: "echo pass", timeoutSec: 10, gate: true },
      ],
    });
    const deps = depsWith();
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, deps, { scheduledAt: 1000 });
    expect(outcome.status).toBe("succeeded");
    expect(store.getJobRow(job.id)?.status).toBe("completed");
  });

  test("dry-run 不消耗 preGate 哈希", async () => {
    const job = makeJob({
      preGate: { command: "echo dry-stable", triggerOn: "output_changed", timeoutSec: 20 },
      pipeline: [{ id: "run", runner: "builtin", command: "echo ok", timeoutSec: 10 }],
    });
    const deps = depsWith();
    store.upsertJob(job, "spec", null, 0);
    const dry = await executeJob(job, deps, { dryRun: true, scheduledAt: 500 });
    expect(dry.steps.every((step) => step.status === "skipped")).toBe(true);
    const real = await executeJob(job, deps, { scheduledAt: 1000 });
    expect(real.status).toBe("succeeded");
  });

  test("dry-run 不落库且不执行副作用", async () => {
    const job = makeJob({
      pipeline: [
        { id: "plan", runner: "builtin", command: "echo plan", timeoutSec: 10 },
        { id: "push", runner: "builtin", command: "echo pushed", timeoutSec: 10, sideEffect: true },
      ],
    });
    const deps = depsWith();
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, deps, { dryRun: true, scheduledAt: 1000 });
    expect(outcome.runId.startsWith("dry-")).toBe(true);
    expect(store.listRuns(job.id, 10).length).toBe(0);
    expect(outcome.steps.every((step) => step.status === "skipped")).toBe(true);
  });

  test("无 LlmBridge 时明确失败而非静默成功", async () => {
    const job = makeJob({
      pipeline: [{ id: "think", runner: "llm", prompt: "x", timeoutSec: 10 }],
    });
    const runners: Partial<Record<RunnerKind, typeof builtinRunner>> = { builtin: builtinRunner, llm: llmRunner };
    const deps = makeDeps(store, runners);
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, deps, { scheduledAt: 1000 });
    expect(outcome.status).toBe("failed");
    expect(outcome.failureClass).toBe("environment");
  });

  test("NOOP 标记降级为 noop", async () => {
    const job = makeJob({
      pipeline: [{ id: "think", runner: "llm", prompt: "检查", timeoutSec: 10 }],
    });
    const deps = depsWith("[PULSE_NOOP] 无变化");
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, deps, { scheduledAt: 1000 });
    expect(outcome.status).toBe("noop");
  });
});
