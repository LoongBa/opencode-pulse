import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LlmBridge, LogFn, PulseJob, Runner, RunnerKind } from "../src/types.ts";
import type { EngineDeps } from "../src/engine.ts";
import { validateJob } from "../src/spec.ts";
import { Store } from "../src/store.ts";

export function tempDir(prefix = "pulse-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function makeJob(overrides: Record<string, unknown> = {}): PulseJob {
  const base: Record<string, unknown> = {
    specVersion: 1,
    id: "job-a",
    name: "job-a",
    enabled: true,
    trigger: { kind: "manual", catchUp: false, overlap: "skip" },
    pipeline: [{ id: "run", runner: "builtin", command: "echo ok", timeoutSec: 30 }],
    guard: { maxConsecutiveFailures: 3 },
    delivery: { silentOnNoop: true, channels: ["session_only"] },
    retention: { history: "30d", artifacts: "7d" },
    ...overrides,
  };
  const result = validateJob(base);
  if (!result.ok || !result.job) throw new Error(`测试 job 非法：${result.errors.join("; ")}`);
  return result.job;
}

export interface FakeLlm extends LlmBridge {
  calls: number;
  prompts: string[];
  setOutput: (value: string) => void;
  setError: (error: Error) => void;
}

export function fakeLlm(initial = "done"): FakeLlm {
  let output = initial;
  let error: Error | null = null;
  const bridge: FakeLlm = {
    calls: 0,
    prompts: [],
    setOutput: (value: string) => {
      output = value;
    },
    setError: (value: Error) => {
      error = value;
    },
    run: async (request) => {
      bridge.calls += 1;
      bridge.prompts.push(request.prompt);
      if (error) throw error;
      return { output, tokensIn: 10, tokensOut: 5, sessionId: request.sessionId ?? "sess-1" };
    },
  };
  return bridge;
}

export const silentLog: LogFn = () => {};

export function makeDeps(store: Store, runners: Partial<Record<RunnerKind, Runner>>, overrides: Partial<EngineDeps> = {}): EngineDeps {
  const workdir = tempDir("pulse-wd-");
  return {
    now: () => Date.parse("2026-12-23T09:00:00Z"),
    store,
    runners,
    log: silentLog,
    workdir: () => workdir,
    artifactsRoot: tempDir("pulse-artifacts-"),
    ...overrides,
  };
}

export const echoRunner: Runner = {
  kind: "builtin",
  execute: async (step) => ({
    stepId: step.id,
    runner: "builtin",
    status: "succeeded",
    exitCode: 0,
    stdout: "ok",
    stderr: "",
    output: "ok",
    tokensIn: 0,
    tokensOut: 0,
    durationMs: 1,
  }),
};

export function failingRunner(message = "boom"): Runner {
  return {
    kind: "builtin",
    execute: async (step) => ({
      stepId: step.id,
      runner: "builtin",
      status: "failed",
      exitCode: 1,
      stdout: "",
      stderr: message,
      output: "",
      tokensIn: 0,
      tokensOut: 0,
      durationMs: 1,
      failureClass: "gate",
      errorMessage: message,
    }),
  };
}
