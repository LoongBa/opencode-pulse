import { describe, expect, test } from "bun:test";
import { Store } from "../src/store.ts";
import { executeJob } from "../src/engine.ts";
import { validateJob } from "../src/spec.ts";
import { collectDriverBinaries } from "../src/driver-info.ts";
import { createPulseTools } from "../src/tool-api.ts";
import { makeDeps, makeJob, tempDir } from "./helpers.ts";
import { llmRunner } from "../src/runners/llm.ts";
import type { LlmBridge } from "../src/types.ts";

function llmJob(overrides: Record<string, unknown> = {}) {
  return makeJob({
    pipeline: [{ id: "think", runner: "llm", prompt: "hi", timeoutSec: 10 }],
    ...overrides,
  });
}

function fakeBridge(output: string, calls: string[]): LlmBridge {
  return {
    run: async () => {
      calls.push(output);
      return { output, tokensIn: 1, tokensOut: 1 };
    },
  };
}

describe("v2 rc.2 驱动校规（Q-01）", () => {
  test("generic-cli 缺 driverCommand 被拒；有命令接受", () => {
    const missing = validateJob({
      specVersion: 1,
      id: "job-g1",
      name: "g",
      driver: "generic-cli",
      trigger: { kind: "manual", catchUp: false, overlap: "skip" },
      pipeline: [{ id: "a", runner: "llm", prompt: "x", timeoutSec: 5 }],
      guard: { maxConsecutiveFailures: 3 },
      delivery: { silentOnNoop: true, channels: ["session_only"] },
      retention: { history: "30d", artifacts: "7d" },
    });
    expect(missing.ok).toBe(false);
    expect(missing.errors.join()).toContain("driverCommand");
    const ok = validateJob({
      specVersion: 1,
      id: "job-g2",
      name: "g",
      driver: "generic-cli",
      driverCommand: ["claude", "-p", "{prompt}"],
      trigger: { kind: "manual", catchUp: false, overlap: "skip" },
      pipeline: [{ id: "a", runner: "llm", prompt: "x", timeoutSec: 5 }],
      guard: { maxConsecutiveFailures: 3 },
      delivery: { silentOnNoop: true, channels: ["session_only"] },
      retention: { history: "30d", artifacts: "7d" },
    });
    expect(ok.ok).toBe(true);
  });

  test("非 opencode 使用 inherit 被拒；named/reuse 缺 sessionId 被拒", () => {
    const inherit = validateJob({
      specVersion: 1,
      id: "job-inh",
      name: "inh",
      driver: "dsh",
      trigger: { kind: "manual", catchUp: false, overlap: "skip" },
      pipeline: [{ id: "a", runner: "llm", prompt: "x", timeoutSec: 5, session: "inherit" }],
      guard: { maxConsecutiveFailures: 3 },
      delivery: { silentOnNoop: true, channels: ["session_only"] },
      retention: { history: "30d", artifacts: "7d" },
    });
    expect(inherit.ok).toBe(false);
    expect(inherit.errors.join()).toContain("inherit");
    const named = validateJob({
      specVersion: 1,
      id: "job-named",
      name: "named",
      trigger: { kind: "manual", catchUp: false, overlap: "skip" },
      pipeline: [{ id: "a", runner: "llm", prompt: "x", timeoutSec: 5, session: "named" }],
      guard: { maxConsecutiveFailures: 3 },
      delivery: { silentOnNoop: true, channels: ["session_only"] },
      retention: { history: "30d", artifacts: "7d" },
    });
    expect(named.ok).toBe(false);
    expect(named.errors.join()).toContain("sessionId");
  });

  test("driver 枚举与可执行文件映射", () => {
    expect(collectDriverBinaries(llmJob())).toEqual(["opencode"]);
    expect(collectDriverBinaries(llmJob({ driver: "dsh" }))).toEqual(["dsh"]);
    expect(collectDriverBinaries(llmJob({ driver: "generic-cli", driverCommand: ["C:\\tools\\x.exe"] }))).toEqual([
      "C:\\tools\\x.exe",
    ]);
  });
});

describe("v2 rc.2 引擎按 job 选 bridge（Q-02）", () => {
  test("两个 job 命中不同 bridge，互不干扰", async () => {
    const store = new Store(":memory:");
    const callsA: string[] = [];
    const callsB: string[] = [];
    const jobA = llmJob({ id: "job-a" });
    const jobB = llmJob({ id: "job-b", driver: "dsh" });
    const deps = makeDeps(store, { llm: llmRunner }, {
      llmFor: (job) => ({
        bridge: job.id === "job-a" ? fakeBridge("A", callsA) : fakeBridge("B", callsB),
      }),
    });
    store.upsertJob(jobA, "spec-a", null, 0);
    store.upsertJob(jobB, "spec-b", null, 0);
    const outcomeA = await executeJob(jobA, deps, { scheduledAt: 1000 });
    expect(callsA).toEqual(["A"]);
    const outcomeB = await executeJob(jobB, deps, { scheduledAt: 2000 });
    expect(callsB).toEqual(["B"]);
    expect(outcomeA.status).toBe("succeeded");
    expect(outcomeB.status).toBe("succeeded");
    store.close();
  });

  test("driver 不可用 → failed(config) 且不执行 pipeline（Q-03）", async () => {
    const store = new Store(":memory:");
    const job = llmJob({ id: "job-missing" });
    const deps = makeDeps(store, { llm: llmRunner }, {
      llmFor: () => ({ error: "driver 可执行文件未找到：opencode" }),
    });
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, deps, { scheduledAt: 3000 });
    expect(outcome.status).toBe("failed");
    expect(outcome.failureClass).toBe("config");
    expect(store.listRuns(job.id, 5).length).toBe(1);
    store.close();
  });
});

describe("v2 rc.2 工具层 driver 透传（Q-01 工具路径）", () => {
  test("pulse_create 接受 driver/driverCommand 并交给 service", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const tools = createPulseTools({
      listJobs: () => [],
      createJob: (input) => {
        seen.push(input);
        return { ok: true };
      },
      control: () => ({ ok: true }),
      logs: () => [],
      doctor: () => ({ ok: true }),
    });
    const create = tools.find((tool) => tool.name === "pulse_create")!;
    await create.handler({
      id: "job-mcp-driver",
      prompt: "x",
      driver: "generic-cli",
      driverCommand: ["claude", "-p", "{prompt}"],
    });
    expect(seen[0]?.driver).toBe("generic-cli");
    expect(seen[0]?.driverCommand).toEqual(["claude", "-p", "{prompt}"]);
  });
});
