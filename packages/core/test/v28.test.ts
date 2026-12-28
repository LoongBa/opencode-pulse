import { describe, expect, test } from "bun:test";
import { runPreGate } from "../src/pregate.ts";
import { validateJob } from "../src/spec.ts";
import type { RunContext } from "../src/types.ts";
import { makeJob, tempDir } from "./helpers.ts";

function context(job: ReturnType<typeof makeJob>, output: string): RunContext {
  return {
    job,
    runId: "preflight-test",
    attemptNo: 1,
    workdir: tempDir("pulse-llm-pregate-"),
    startedAt: 0,
    signal: new AbortController().signal,
    now: () => 0,
    env: {},
    outcomes: [],
    kv: { get: () => null, set: () => {} },
    log: () => {},
    llm: {
      run: async () => ({ output, tokensIn: 3, tokensOut: 2 }),
    },
    artifactsDir: tempDir("pulse-llm-artifacts-"),
    secrets: [],
    dryRun: false,
  };
}

describe("v2.8.0 LLM 前置条件", () => {
  test("规格：preGate.kind=llm 必须有 prompt", () => {
    const base = {
      specVersion: 1,
      id: "llm-gate",
      name: "llm-gate",
      trigger: { kind: "manual", catchUp: false, overlap: "skip" },
      pipeline: [{ id: "run", runner: "builtin", command: "echo ok", timeoutSec: 5 }],
      guard: { maxConsecutiveFailures: 3 },
      delivery: { silentOnNoop: true, channels: ["session_only"] },
      retention: { history: "30d", artifacts: "7d" },
    };
    const bad = validateJob({ ...base, preGate: { kind: "llm", timeoutSec: 30 } });
    expect(bad.ok).toBe(false);
    expect(bad.errors.join()).toContain("preGate.prompt");

    const good = validateJob({ ...base, preGate: { kind: "llm", prompt: "需要修复吗？只回答 PASS/FAIL", timeoutSec: 30 } });
    expect(good.ok).toBe(true);
    expect(good.job?.preGate?.kind).toBe("llm");
  });

  test("PASS 触发执行，FAIL 跳过", async () => {
    const job = makeJob({ preGate: { kind: "llm", prompt: "判断", timeoutSec: 30 } });
    const pass = await runPreGate(job.preGate!, context(job, "PASS"));
    expect(pass.hit).toBe(true);
    expect(pass.reason).toBe("pregate_llm_pass");
    expect(pass.tokensIn).toBe(3);

    const fail = await runPreGate(job.preGate!, context(job, "FAIL"));
    expect(fail.hit).toBe(false);
    expect(fail.reason).toBe("pregate_llm_fail");
  });

  test("无 LLM bridge 时明确失败而非放行", async () => {
    const job = makeJob({ preGate: { kind: "llm", prompt: "判断", timeoutSec: 30 } });
    const ctx = context(job, "PASS");
    ctx.llm = undefined;
    const result = await runPreGate(job.preGate!, ctx);
    expect(result.hit).toBe(false);
    expect(result.reason).toBe("pregate_llm_unavailable");
  });
});
