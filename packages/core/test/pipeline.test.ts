import { describe, expect, test } from "bun:test";
import { runPipeline } from "../src/pipeline.ts";
import type { RunContext, Runner, RunnerKind, StepOutcome } from "../src/types.ts";
import { echoRunner, makeJob, tempDir } from "./helpers.ts";

function ctxFor(job: ReturnType<typeof makeJob>, patch: Partial<RunContext> = {}): RunContext {
  return {
    job,
    runId: "run-1",
    attemptNo: 1,
    workdir: tempDir("pulse-pipe-"),
    startedAt: Date.parse("2026-12-23T09:00:00Z"),
    signal: new AbortController().signal,
    now: () => Date.parse("2026-12-23T09:00:00Z"),
    env: {},
    outcomes: [],
    kv: (() => {
      const map = new Map<string, string>();
      return {
        get: (key: string) => map.get(key) ?? null,
        set: (key: string, value: string) => {
          map.set(key, value);
        },
      };
    })(),
    log: () => {},
    artifactsDir: tempDir("pulse-artifacts-"),
    secrets: [],
    dryRun: false,
    ...patch,
  };
}

function scriptedRunner(statuses: Array<StepOutcome["status"]>): Runner & { calls: number } {
  let index = 0;
  const runner: Runner & { calls: number } = {
    kind: "builtin",
    calls: 0,
    execute: async (step) => {
      runner.calls += 1;
      const status = statuses[Math.min(index, statuses.length - 1)] ?? "succeeded";
      index += 1;
      return {
        stepId: step.id,
        runner: "builtin",
        status,
        exitCode: status === "succeeded" ? 0 : 1,
        stdout: status === "succeeded" ? "ok" : "",
        stderr: status === "succeeded" ? "" : "boom-should-be-long-enough",
        output: status === "succeeded" ? "ok" : "",
        tokensIn: 0,
        tokensOut: 0,
        durationMs: 1,
        failureClass: status === "succeeded" ? undefined : "gate",
        errorMessage: status === "succeeded" ? undefined : "boom",
      };
    },
  };
  return runner;
}

describe("pipeline", () => {
  test("when 为假时跳过并标记", async () => {
    const job = makeJob({
      pipeline: [
        { id: "a", runner: "builtin", command: "echo a", timeoutSec: 5, when: "env.CI == 'true'" },
      ],
    });
    const ctx = ctxFor(job);
    const result = await runPipeline(ctx, { builtin: echoRunner });
    expect(result.steps[0]?.status).toBe("skipped");
    expect(result.steps[0]?.errorMessage).toBe("when_false");
    expect(result.failed).toBe(false);
  });

  test("依赖未满足时后续步骤跳过", async () => {
    const job = makeJob({
      pipeline: [
        { id: "a", runner: "builtin", command: "echo a", timeoutSec: 5, when: "false" },
        { id: "b", runner: "builtin", command: "echo b", timeoutSec: 5, dependsOn: ["a"] },
      ],
    });
    const result = await runPipeline(ctxFor(job), { builtin: echoRunner });
    expect(result.steps[0]?.status).toBe("skipped");
    expect(result.steps[1]?.status).toBe("skipped");
    expect(result.steps[1]?.errorMessage).toBe("dependency_not_satisfied");
  });

  test("步骤重试直到成功", async () => {
    const job = makeJob({
      pipeline: [
        {
          id: "a",
          runner: "builtin",
          command: "echo a",
          timeoutSec: 5,
          retry: { max: 2, backoff: "fixed", onFail: "abort" },
        },
      ],
    });
    const runner = scriptedRunner(["failed", "succeeded"]);
    const result = await runPipeline(ctxFor(job), { builtin: runner });
    expect(runner.calls).toBe(2);
    expect(result.steps[0]?.status).toBe("succeeded");
  });

  test("副作用步骤不自动重试", async () => {
    const job = makeJob({
      pipeline: [
        {
          id: "a",
          runner: "builtin",
          command: "echo a",
          timeoutSec: 5,
          sideEffect: true,
          retry: { max: 3, backoff: "fixed", onFail: "abort" },
        },
      ],
    });
    const runner = scriptedRunner(["failed"]);
    await runPipeline(ctxFor(job), { builtin: runner });
    expect(runner.calls).toBe(1);
  });

  test("gate 失败不视为成功", async () => {
    const job = makeJob({
      pipeline: [
        { id: "a", runner: "builtin", command: "echo a", timeoutSec: 5 },
        { id: "verify", runner: "builtin", command: "echo v", timeoutSec: 5, gate: true },
      ],
    });
    const runner: Runner = {
      kind: "builtin",
      execute: async (step) => ({
        stepId: step.id,
        runner: "builtin",
        status: step.gate ? "failed" : "succeeded",
        exitCode: step.gate ? 2 : 0,
        stdout: "",
        stderr: "assert failed",
        output: "",
        tokensIn: 0,
        tokensOut: 0,
        durationMs: 1,
        failureClass: "gate",
      }),
    };
    const result = await runPipeline(ctxFor(job), { builtin: runner });
    expect(result.failed).toBe(true);
    expect(result.gatePassed).toBe(false);
  });

  test("onFail=continue 继续后续步骤", async () => {
    const job = makeJob({
      pipeline: [
        { id: "a", runner: "builtin", command: "echo a", timeoutSec: 5, retry: { max: 0, backoff: "fixed", onFail: "continue" } },
        { id: "b", runner: "builtin", command: "echo b", timeoutSec: 5 },
      ],
    });
    const runner = scriptedRunner(["failed", "succeeded"]);
    const result = await runPipeline(ctxFor(job), { builtin: runner });
    expect(result.steps.length).toBe(2);
    expect(result.steps[1]?.status).toBe("succeeded");
  });

  test("断点续跑跳过前置步骤", async () => {
    const job = makeJob({
      pipeline: [
        { id: "a", runner: "builtin", command: "echo a", timeoutSec: 5 },
        { id: "b", runner: "builtin", command: "echo b", timeoutSec: 5 },
      ],
    });
    const runner = scriptedRunner(["succeeded"]);
    const result = await runPipeline(ctxFor(job, { skipUntilStep: "b" }), { builtin: runner });
    expect(result.steps[0]?.errorMessage).toBe("resumed");
    expect(result.steps[1]?.status).toBe("succeeded");
    expect(runner.calls).toBe(1);
  });

  test("未注册 runner 明确失败", async () => {
    const job = makeJob({
      pipeline: [{ id: "a", runner: "builtin", command: "echo a", timeoutSec: 5 }],
    });
    const runners: Partial<Record<RunnerKind, Runner>> = {};
    const result = await runPipeline(ctxFor(job), runners);
    expect(result.failed).toBe(true);
    expect(result.steps[0]?.errorMessage).toContain("未注册");
  });
});
