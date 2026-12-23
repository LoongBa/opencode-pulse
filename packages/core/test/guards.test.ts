import { describe, expect, test } from "bun:test";
import { evaluateGuards } from "../src/guards.ts";
import { makeJob } from "./helpers.ts";
import type { RunOutcome } from "../src/types.ts";

function outcome(patch: Partial<RunOutcome> = {}): RunOutcome {
  return {
    runId: "run-1",
    jobId: "job-a",
    status: "failed",
    failureClass: "gate",
    steps: [],
    gatePassed: false,
    tokensIn: 10,
    tokensOut: 5,
    startedAt: 1000,
    finishedAt: 2000,
    summary: "failed",
    attemptNo: 1,
    ...patch,
  };
}

describe("熔断与预算", () => {
  test("连续失败达到阈值熔断", () => {
    const job = makeJob({ guard: { maxConsecutiveFailures: 3 } });
    const decision = evaluateGuards({
      job,
      outcome: outcome(),
      previousFailures: 2,
      previousIteration: 2,
      dailyTokens: 15,
      recentFingerprints: [],
      now: 2000,
    });
    expect(decision.status).toBe("tripped");
    expect(decision.reason).toBe("consecutive_failures");
  });

  test("指纹连续一致优先熔断", () => {
    const job = makeJob({ guard: { maxConsecutiveFailures: 10 } });
    const decision = evaluateGuards({
      job,
      outcome: outcome({ fingerprint: "fp-same" }),
      previousFailures: 2,
      previousIteration: 2,
      dailyTokens: 15,
      recentFingerprints: ["fp-same", "fp-same"],
      now: 2000,
    });
    expect(decision.status).toBe("tripped");
    expect(decision.reason).toBe("error_fingerprint_loop");
  });

  test("混合指纹历史不应误判为死循环", () => {
    const job = makeJob({ guard: { maxConsecutiveFailures: 10 } });
    const decision = evaluateGuards({
      job,
      outcome: outcome({ fingerprint: "fp-a" }),
      previousFailures: 2,
      previousIteration: 2,
      dailyTokens: 15,
      recentFingerprints: ["fp-a", "fp-b"],
      now: 2000,
    });
    expect(decision.status).not.toBe("tripped");
  });

  test("日 Token 超限暂停", () => {
    const job = makeJob({ guard: { maxConsecutiveFailures: 3, maxDailyTokens: 100 } });
    const decision = evaluateGuards({
      job,
      outcome: outcome({ status: "succeeded", gatePassed: true }),
      previousFailures: 0,
      previousIteration: 0,
      dailyTokens: 150,
      recentFingerprints: [],
      now: 2000,
    });
    expect(decision.status).toBe("paused");
  });

  test("TTL 过期归档", () => {
    const job = makeJob({ guard: { maxConsecutiveFailures: 3, expiresAt: "2026-12-23T08:00:00Z" } });
    const decision = evaluateGuards({
      job,
      outcome: outcome(),
      previousFailures: 0,
      previousIteration: 0,
      dailyTokens: 0,
      recentFingerprints: [],
      now: Date.parse("2026-12-23T09:00:00Z"),
    });
    expect(decision.status).toBe("archived");
    expect(decision.reason).toBe("ttl_expired");
  });

  test("门禁通过且 stopOnPass 完成任务", () => {
    const job = makeJob({
      guard: { maxConsecutiveFailures: 3, stopOnPass: true },
      pipeline: [
        { id: "fix", runner: "builtin", command: "echo ok", timeoutSec: 5 },
        { id: "verify", runner: "builtin", command: "echo pass", timeoutSec: 5, gate: true },
      ],
    });
    const decision = evaluateGuards({
      job,
      outcome: outcome({ status: "succeeded", gatePassed: true }),
      previousFailures: 1,
      previousIteration: 1,
      dailyTokens: 10,
      recentFingerprints: [],
      now: 2000,
    });
    expect(decision.status).toBe("completed");
    expect(decision.notify).toBe("info");
  });

  test("迭代上限到达后归档", () => {
    const job = makeJob({ guard: { maxConsecutiveFailures: 5, stopOnPass: false, maxIterations: 3 } });
    const decision = evaluateGuards({
      job,
      outcome: outcome({ status: "succeeded", gatePassed: true }),
      previousFailures: 0,
      previousIteration: 2,
      dailyTokens: 10,
      recentFingerprints: [],
      now: 2000,
    });
    expect(decision.status).toBe("archived");
    expect(decision.reason).toBe("max_iterations_reached");
  });
});
