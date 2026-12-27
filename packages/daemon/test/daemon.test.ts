import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { saveJobFile, validateJob } from "@pulse/core";
import { writeFileSync } from "node:fs";
import type { PulseJob } from "@pulse/core";
import { renderDashboard, startDaemon } from "../src/server.ts";
import { buildLaunchdPlist, buildSystemdUnit, buildWindowsCommand } from "../src/install.ts";
import { tempDir } from "../../core/test/helpers.ts";

const homes: string[] = [];

function tempHome(): string {
  const dir = tempDir("pulse-daemon-");
  homes.push(dir);
  return dir;
}

function sampleJob(): PulseJob {
  const result = validateJob({
    specVersion: 1,
    id: "daemon-job",
    name: "daemon-job",
    trigger: { kind: "manual", catchUp: false, overlap: "skip" },
    pipeline: [{ id: "run", runner: "builtin", command: "echo daemon", timeoutSec: 5 }],
    guard: { maxConsecutiveFailures: 3 },
    delivery: { silentOnNoop: true, channels: ["session_only"] },
    retention: { history: "30d", artifacts: "7d" },
  });
  if (!result.ok || !result.job) throw new Error("sample job invalid");
  return result.job as PulseJob;
}

afterAll(() => {
  for (const dir of homes.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      void 0;
    }
  }
});

describe("v2 daemon 控制面", () => {
  test("health 公开、业务端点需 token", async () => {
    const home = tempHome();
    const job = sampleJob();
    saveJobFile(join(home, "jobs"), job);
    const handle = await startDaemon({ home, port: 0, tokenOverride: "test-token-1234567890", tickMs: 10_000_000, log: () => {} });
    try {
      const health = await fetch(`${handle.baseUrl}/health`);
      expect(health.status).toBe(200);
      const healthBody = (await health.json()) as { ok: boolean; jobs: number };
      expect(healthBody.ok).toBe(true);
      expect(healthBody.jobs).toBe(1);

      const unauthorized = await fetch(`${handle.baseUrl}/jobs`);
      expect(unauthorized.status).toBe(401);

      const jobs = await fetch(`${handle.baseUrl}/jobs`, { headers: { "x-pulse-token": "test-token-1234567890" } });
      expect(jobs.status).toBe(200);
      const jobsBody = (await jobs.json()) as { jobs: Array<{ id: string }> };
      expect(jobsBody.jobs[0]?.id).toBe("daemon-job");

      const pause = await fetch(`${handle.baseUrl}/jobs/daemon-job/control`, {
        method: "POST",
        headers: { "x-pulse-token": "test-token-1234567890", "content-type": "application/json" },
        body: JSON.stringify({ action: "pause" }),
      });
      expect(pause.status).toBe(200);
      expect(handle.store.getJobRow("daemon-job")?.status).toBe("paused");
    } finally {
      await handle.stop();
    }
  });

  test("Bearer 鉴权与 run 触发", async () => {
    const home = tempHome();
    const job = sampleJob();
    saveJobFile(join(home, "jobs"), job);
    const handle = await startDaemon({ home, port: 0, tokenOverride: "bearer-token-1234567890", tickMs: 10_000_000, log: () => {} });
    try {
      const run = await fetch(`${handle.baseUrl}/jobs/daemon-job/control`, {
        method: "POST",
        headers: { authorization: "Bearer bearer-token-1234567890", "content-type": "application/json" },
        body: JSON.stringify({ action: "run" }),
      });
      expect(run.status).toBe(200);
      const body = (await run.json()) as { ok: boolean; run: { status: string } };
      expect(body.ok).toBe(true);
      expect(body.run.status).toBe("succeeded");
    } finally {
      await handle.stop();
    }
  });

  test("webhook 入站只允许 event 任务触发", async () => {
    const home = tempHome();
    const manual = sampleJob();
    saveJobFile(join(home, "jobs"), manual);
    const eventJob = validateJob({
      specVersion: 1,
      id: "event-job",
      name: "event-job",
      trigger: { kind: "event", event: { type: "webhook", pattern: "ci-failure" }, catchUp: false, overlap: "skip" },
      pipeline: [{ id: "run", runner: "builtin", command: "echo event", timeoutSec: 5 }],
      guard: { maxConsecutiveFailures: 3 },
      delivery: { silentOnNoop: true, channels: ["session_only"] },
      retention: { history: "30d", artifacts: "7d" },
    });
    expect(eventJob.ok).toBe(true);
    if (eventJob.job) saveJobFile(join(home, "jobs"), eventJob.job);
    const handle = await startDaemon({ home, port: 0, tokenOverride: "event-token-1234567890", tickMs: 10_000_000, log: () => {} });
    try {
      const rejected = await fetch(`${handle.baseUrl}/events/daemon-job`, {
        method: "POST",
        headers: { "x-pulse-token": "event-token-1234567890" },
      });
      expect(rejected.status).toBe(409);

      const accepted = await fetch(`${handle.baseUrl}/events/event-job`, {
        method: "POST",
        headers: { "x-pulse-token": "event-token-1234567890" },
      });
      expect(accepted.status).toBe(200);
      expect(handle.store.listRuns("event-job", 5).length).toBe(1);
      expect(handle.store.listRuns("event-job", 5)[0]?.triggerKind).toBe("event");
      expect(handle.store.listRuns("daemon-job", 5).length).toBe(0);
    } finally {
      await handle.stop();
    }
  });

  test("DELETE 会删除 YAML 真相源，避免下一 tick 复活", async () => {
    const home = tempHome();
    const job = sampleJob();
    const file = saveJobFile(join(home, "jobs"), job);
    const handle = await startDaemon({ home, port: 0, tokenOverride: "delete-token-1234567890", tickMs: 10_000_000, log: () => {} });
    try {
      handle.store.upsertExposure({ jobId: "daemon-job", capability: "daemon-job", now: Date.now() });
      expect(handle.store.listExposures().length).toBe(1);
      const response = await fetch(`${handle.baseUrl}/jobs/daemon-job`, {
        method: "DELETE",
        headers: { "x-pulse-token": "delete-token-1234567890" },
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { ok: boolean; deleted: string[] };
      expect(body.ok).toBe(true);
      expect(body.deleted[0]).toBe(file);
      expect(await Bun.file(file).exists()).toBe(false);
      expect(handle.store.listExposures().length).toBe(0);
      await handle.tickOnce();
      expect(handle.store.getJobRow("daemon-job")).toBeNull();
    } finally {
      await handle.stop();
    }
  });

  test("dead-man 只通知一次（critical 不入去重但按未 ACK 抑制）", async () => {
    const home = tempHome();
    const overdue = validateJob({
      specVersion: 1,
      id: "overdue-job",
      name: "overdue-job",
      trigger: { kind: "interval", intervalSec: 60, catchUp: false, overlap: "skip" },
      pipeline: [{ id: "run", runner: "builtin", command: "echo x", timeoutSec: 5 }],
      guard: { maxConsecutiveFailures: 3, expectRunWithin: "5m" },
      delivery: { silentOnNoop: true, channels: ["session_only"] },
      retention: { history: "30d", artifacts: "7d" },
    });
    if (overdue.job) saveJobFile(join(home, "jobs"), overdue.job);
    const handle = await startDaemon({ home, port: 0, tokenOverride: "deadman-token-1234567890", tickMs: 10_000_000, log: () => {} });
    try {
      await handle.tickOnce();
      await handle.tickOnce();
      const notifications = handle.store.listNotifications(20).filter((item) => item.jobId === "overdue-job");
      expect(notifications.length).toBe(1);
      expect(notifications[0]?.severity).toBe("critical");
      expect(handle.store.pendingAcks(Date.now() + 1000).length).toBe(1);
    } finally {
      await handle.stop();
    }
  });
});

describe("v1.2.1 fs 事件接线（J-01/J-02）", () => {
  test("匹配文件触发一次；不匹配与 .pulse 不触发", async () => {
    const home = tempHome();
    const watchRoot = tempHome();
    const eventJob = validateJob({
      specVersion: 1,
      id: "fs-job",
      name: "fs-job",
      trigger: {
        kind: "event",
        event: { type: "fs", path: watchRoot, pattern: "**/*.txt" },
        catchUp: false,
        overlap: "skip",
      },
      pipeline: [{ id: "run", runner: "builtin", command: "echo fs", timeoutSec: 5 }],
      guard: { maxConsecutiveFailures: 3 },
      delivery: { silentOnNoop: true, channels: ["session_only"] },
      retention: { history: "30d", artifacts: "7d" },
    });
    if (eventJob.job) saveJobFile(join(home, "jobs"), eventJob.job);
    const handle = await startDaemon({ home, port: 0, tokenOverride: "fs-token-1234567890", tickMs: 10_000_000, fsPollMs: 100, log: () => {} });
    try {
      await handle.tickOnce();
      writeFileSync(join(watchRoot, "ignored.md"), "x", "utf8");
      await Bun.sleep(150);
      expect(handle.store.listRuns("fs-job", 5).length).toBe(0);

      writeFileSync(join(watchRoot, "note.txt"), "a", "utf8");
      await Bun.sleep(2600);
      const runs = handle.store.listRuns("fs-job", 5);
      expect(runs.length).toBe(1);
      expect(runs[0]?.triggerKind).toBe("event");

      const pulseDir = join(watchRoot, ".pulse");
      require("node:fs").mkdirSync(pulseDir, { recursive: true });
      writeFileSync(join(pulseDir, "tool.txt"), "b", "utf8");
      await Bun.sleep(2600);
      expect(handle.store.listRuns("fs-job", 5).length).toBe(1);
    } finally {
      await handle.stop();
    }
  }, 20000);
});

describe("v1.2.1 展示脱敏（J-07）", () => {
  test("/jobs 掩码 webhook 与 headers，POST 拒绝掩码写回", async () => {
    const home = tempHome();
    const raw = validateJob({
      specVersion: 1,
      id: "mask-job",
      name: "mask-job",
      trigger: { kind: "manual", catchUp: false, overlap: "skip" },
      pipeline: [
        {
          id: "call",
          runner: "http",
          timeoutSec: 10,
          http: { url: "https://example.com/hook/SECRETPATHTOKEN", headers: { authorization: "Bearer SECRET-VALUE" } },
        },
      ],
      guard: { maxConsecutiveFailures: 3 },
      delivery: {
        silentOnNoop: true,
        channels: ["webhook"],
        webhook: { url: "https://hooks.example.com/services/SECRETWEBHOOK", kind: "generic" },
      },
      retention: { history: "30d", artifacts: "7d" },
    });
    expect(raw.ok).toBe(true);
    if (raw.job) saveJobFile(join(home, "jobs"), raw.job);
    const handle = await startDaemon({ home, port: 0, tokenOverride: "mask-token-1234567890", tickMs: 10_000_000, log: () => {} });
    try {
      const response = await fetch(`${handle.baseUrl}/jobs`, { headers: { "x-pulse-token": "mask-token-1234567890" } });
      const text = await response.text();
      expect(text).not.toContain("SECRETWEBHOOK");
      expect(text).not.toContain("SECRET-VALUE");
      expect(text).toContain("{{PULSE_MASKED}}");

      const storedText = await Bun.file(join(home, "jobs", "mask-job.yaml")).text();
      expect(storedText).toContain("SECRETWEBHOOK");
      expect(storedText).toContain("SECRET-VALUE");
      expect(storedText).not.toContain("{{PULSE_MASKED}}");

      const rejected = await fetch(`${handle.baseUrl}/jobs`, {
        method: "POST",
        headers: { "x-pulse-token": "mask-token-1234567890", "content-type": "application/json" },
        body: JSON.stringify({ id: "x-job", name: "x", delivery: { webhook: { url: "{{PULSE_MASKED}}" } } }),
      });
      expect(rejected.status).toBe(400);
    } finally {
      await handle.stop();
    }
  });
});

describe("v1.2.2 /runs 出口脱敏（K-05）", () => {
  test("run.summary 与 steps 文本不含 secret", async () => {
    const home = tempHome();
    const token = "redact-token-1234567890";
    const handle = await startDaemon({ home, port: 0, tokenOverride: token, tickMs: 10_000_000, log: () => {} });
    try {
      handle.store.insertRun({
        id: "run-secret",
        jobId: "job-x",
        occurrenceId: "occ",
        idempotencyKey: "k-secret",
        triggerKind: "manual",
        attemptNo: 1,
        startedAt: 1000,
      });
      handle.store.insertStep(
        "run-secret",
        {
          stepId: "s1",
          runner: "shell",
          status: "failed",
          exitCode: 1,
          stdout: "token=ghp_LEAKEDSECRET1234567890",
          stderr: "Authorization: Bearer ghp_LEAKEDSECRET1234567890",
          output: "",
          tokensIn: 0,
          tokensOut: 0,
          durationMs: 1,
          errorMessage: "token=ghp_LEAKEDSECRET1234567890",
        },
        0,
        0,
      );
      handle.store.finishRun("run-secret", {
        status: "failed",
        failureClass: "gate",
        finishedAt: 2000,
        tokensIn: 0,
        tokensOut: 0,
        summary: "failed token=ghp_LEAKEDSECRET1234567890",
      });
      const response = await fetch(`${handle.baseUrl}/runs/run-secret`, { headers: { "x-pulse-token": token } });
      const text = await response.text();
      expect(text).not.toContain("ghp_LEAKEDSECRET1234567890");
      expect(text).toContain("***");
    } finally {
      await handle.stop();
    }
  });
});

describe("v2.0 mcp 事件源（P-05）", () => {
  test("mcp 事件只接受 source=mcp；fs 任务拒绝 mcp 触发", async () => {
    const home = tempHome();
    const token = "mcp-token-1234567890";
    const mcpJob = validateJob({
      specVersion: 1,
      id: "mcp-job",
      name: "mcp-job",
      trigger: { kind: "event", event: { type: "mcp" }, catchUp: false, overlap: "skip" },
      pipeline: [{ id: "run", runner: "builtin", command: "echo mcp", timeoutSec: 5 }],
      guard: { maxConsecutiveFailures: 3 },
      delivery: { silentOnNoop: true, channels: ["session_only"] },
      retention: { history: "30d", artifacts: "7d" },
    });
    const fsJob = validateJob({
      specVersion: 1,
      id: "fs-job2",
      name: "fs-job2",
      trigger: { kind: "event", event: { type: "fs", path: home, pattern: "**/*.nomatch" }, catchUp: false, overlap: "skip" },
      pipeline: [{ id: "run", runner: "builtin", command: "echo fs", timeoutSec: 5 }],
      guard: { maxConsecutiveFailures: 3 },
      delivery: { silentOnNoop: true, channels: ["session_only"] },
      retention: { history: "30d", artifacts: "7d" },
    });
    if (mcpJob.job) saveJobFile(join(home, "jobs"), mcpJob.job);
    if (fsJob.job) saveJobFile(join(home, "jobs"), fsJob.job);
    const handle = await startDaemon({ home, port: 0, tokenOverride: token, tickMs: 10_000_000, fsPollMs: 10_000_000, log: () => {} });
    try {
      const noSource = await fetch(`${handle.baseUrl}/events/mcp-job`, {
        method: "POST",
        headers: { "x-pulse-token": token },
      });
      expect(noSource.status).toBe(409);
      const withSource = await fetch(`${handle.baseUrl}/events/mcp-job`, {
        method: "POST",
        headers: { "x-pulse-token": token, "x-pulse-event-source": "mcp" },
      });
      expect(withSource.status).toBe(200);
      expect(handle.store.listRuns("mcp-job", 5).length).toBe(1);
      const wrongSource = await fetch(`${handle.baseUrl}/events/fs-job2`, {
        method: "POST",
        headers: { "x-pulse-token": token, "x-pulse-event-source": "mcp" },
      });
      expect(wrongSource.status).toBe(409);
    } finally {
      await handle.stop();
    }
  });
});

describe("v2.1 A2A 子集（R-01…R-05）", () => {
  const a2aJob = (id: string, a2a: boolean, command: string) =>
    validateJob({
      specVersion: 1,
      id,
      name: id,
      a2a,
      grants: { shell: [{ command: "echo *" }] },
      trigger: { kind: "manual", catchUp: false, overlap: "skip" },
      pipeline: [{ id: "run", runner: "builtin", command, timeoutSec: 10 }],
      guard: { maxConsecutiveFailures: 3 },
      delivery: { silentOnNoop: true, channels: ["session_only"] },
      retention: { history: "30d", artifacts: "7d" },
    });

  async function rpc(baseUrl: string, token: string, body: unknown): Promise<{
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
  }> {
    const response = await fetch(`${baseUrl}/a2a`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-pulse-token": token },
      body: JSON.stringify(body),
    });
    return (await response.json()) as { result?: Record<string, unknown>; error?: { code: number; message: string } };
  }

  test("agent card 仅列暴露任务；未暴露任务被拒", async () => {
    const home = tempHome();
    const token = "a2a-token-1234567890";
    const exposed = a2aJob("a2a-job", true, "echo ok");
    const hidden = a2aJob("hidden-job", false, "echo ok");
    if (exposed.job) saveJobFile(join(home, "jobs"), exposed.job);
    if (hidden.job) saveJobFile(join(home, "jobs"), hidden.job);
    const handle = await startDaemon({ home, port: 0, tokenOverride: token, tickMs: 10_000_000, log: () => {} });
    try {
      const card = await fetch(`${handle.baseUrl}/.well-known/agent-card.json`);
      expect(card.status).toBe(200);
      const cardBody = (await card.json()) as { skills: Array<{ id: string }> };
      expect(cardBody.skills.map((skill) => skill.id)).toEqual(["a2a-job"]);

      const rejected = await rpc(handle.baseUrl, token, {
        jsonrpc: "2.0",
        id: 1,
        method: "message/send",
        params: { message: { role: "user", messageId: "m-hidden", metadata: { jobId: "hidden-job" }, parts: [{ type: "text", text: "go" }] } },
      });
      expect(rejected.error?.code).toBe(-32004);
    } finally {
      await handle.stop();
    }
  });

  test("agent card 使用 a2aSkill 元数据（T-02）", async () => {
    const home = tempHome();
    const token = "a2a-token-1234567890";
    const job = validateJob({
      specVersion: 1,
      id: "skill-job",
      name: "skill-job",
      a2a: true,
      a2aSkill: {
        description: "生成日报",
        inputSchema: { type: "object", properties: { day: { type: "string" } } },
        outputSchema: { type: "object", properties: { text: { type: "string" } } },
      },
      grants: { shell: [{ command: "echo *" }] },
      trigger: { kind: "manual", catchUp: false, overlap: "skip" },
      pipeline: [{ id: "run", runner: "builtin", command: "echo ok", timeoutSec: 10 }],
      guard: { maxConsecutiveFailures: 3 },
      delivery: { silentOnNoop: true, channels: ["session_only"] },
      retention: { history: "30d", artifacts: "7d" },
    });
    expect(job.ok).toBe(true);
    if (job.job) saveJobFile(join(home, "jobs"), job.job);
    const handle = await startDaemon({ home, port: 0, tokenOverride: token, tickMs: 10_000_000, log: () => {} });
    try {
      const card = await fetch(`${handle.baseUrl}/.well-known/agent-card.json`);
      const body = (await card.json()) as {
        skills: Array<{ id: string; description?: string; inputSchema?: { type?: string } }>;
      };
      const skill = body.skills.find((item) => item.id === "skill-job");
      expect(skill?.description).toBe("生成日报");
      expect(skill?.inputSchema?.type).toBe("object");
    } finally {
      await handle.stop();
    }
  });

  test("全局 A2A 配额用尽返回 -32005（T-03）", async () => {
    const home = tempHome();
    const token = "a2a-token-1234567890";
    const a = a2aJob("quota-a", true, "echo a");
    const b = a2aJob("quota-b", true, "echo b");
    if (a.job) saveJobFile(join(home, "jobs"), a.job);
    if (b.job) saveJobFile(join(home, "jobs"), b.job);
    const previous = process.env.PULSE_A2A_GLOBAL_PER_HOUR;
    process.env.PULSE_A2A_GLOBAL_PER_HOUR = "1";
    const handle = await startDaemon({ home, port: 0, tokenOverride: token, tickMs: 10_000_000, log: () => {} });
    try {
      const first = await rpc(handle.baseUrl, token, {
        jsonrpc: "2.0",
        id: 1,
        method: "message/send",
        params: { message: { role: "user", messageId: "q-1", metadata: { jobId: "quota-a" }, parts: [{ type: "text", text: "go" }] } },
      });
      expect(first.result).toBeTruthy();
      const second = await rpc(handle.baseUrl, token, {
        jsonrpc: "2.0",
        id: 2,
        method: "message/send",
        params: { message: { role: "user", messageId: "q-2", metadata: { jobId: "quota-b" }, parts: [{ type: "text", text: "go" }] } },
      });
      expect(second.error?.code).toBe(-32005);
      expect(second.error?.message ?? "").toContain("global");
    } finally {
      if (previous === undefined) delete process.env.PULSE_A2A_GLOBAL_PER_HOUR;
      else process.env.PULSE_A2A_GLOBAL_PER_HOUR = previous;
      await handle.stop();
    }
  });

  test("不同 job 使用同一 messageId 互不冲突（V-01）", async () => {
    const home = tempHome();
    const token = "a2a-token-1234567890";
    const a = a2aJob("dup-a", true, "echo a");
    const b = a2aJob("dup-b", true, "echo b");
    if (a.job) saveJobFile(join(home, "jobs"), a.job);
    if (b.job) saveJobFile(join(home, "jobs"), b.job);
    const handle = await startDaemon({ home, port: 0, tokenOverride: token, tickMs: 10_000_000, log: () => {} });
    try {
      const send = async (jobId: string, rpcId: number) =>
        rpc(handle.baseUrl, token, {
          jsonrpc: "2.0",
          id: rpcId,
          method: "message/send",
          params: { message: { role: "user", messageId: "same-id", metadata: { jobId }, parts: [{ type: "text", text: "go" }] } },
        });
      const first = await send("dup-a", 1);
      const second = await send("dup-b", 2);
      const idA = (first.result as { id?: string } | undefined)?.id ?? "";
      const idB = (second.result as { id?: string } | undefined)?.id ?? "";
      expect(idA).toContain("dup-a:");
      expect(idB).toContain("dup-b:");
      expect(idA).not.toBe(idB);
      const replayA = await send("dup-a", 3);
      expect((replayA.result as { id?: string } | undefined)?.id).toBe(idA);
    } finally {
      await handle.stop();
    }
  });

  test("message/send 异步完成，artifact 含摘要；同 messageId 幂等", async () => {
    const home = tempHome();
    const token = "a2a-token-1234567890";
    const exposed = a2aJob("a2a-job", true, "echo ok");
    if (exposed.job) saveJobFile(join(home, "jobs"), exposed.job);
    const handle = await startDaemon({ home, port: 0, tokenOverride: token, tickMs: 10_000_000, log: () => {} });
    try {
      const sent = await rpc(handle.baseUrl, token, {
        jsonrpc: "2.0",
        id: 1,
        method: "message/send",
        params: { message: { role: "user", messageId: "m-1", metadata: { jobId: "a2a-job" }, parts: [{ type: "text", text: "go" }] } },
      });
      const taskId = String((sent.result as { id?: string } | undefined)?.id ?? "");
      expect(taskId).toContain("a2a-job:");
      const waitState = async (state: string): Promise<void> => {
        for (let i = 0; i < 40; i++) {
          const poll = await rpc(handle.baseUrl, token, { jsonrpc: "2.0", id: 99, method: "tasks/get", params: { id: taskId } });
          if ((poll.result as { status?: { state?: string } } | undefined)?.status?.state === state) return;
          await Bun.sleep(50);
        }
        throw new Error(`task did not reach ${state}`);
      };
      await waitState("completed");
      const got = await rpc(handle.baseUrl, token, { jsonrpc: "2.0", id: 2, method: "tasks/get", params: { id: taskId } });
      const task = got.result as { status?: { state?: string }; artifacts?: Array<{ parts: Array<{ text: string }> }> } | undefined;
      expect(task?.status?.state).toBe("completed");
      expect(task?.artifacts?.[0]?.parts[0]?.text ?? "").toContain("a2a-job");
      const again = await rpc(handle.baseUrl, token, {
        jsonrpc: "2.0",
        id: 3,
        method: "message/send",
        params: { message: { role: "user", messageId: "m-1", metadata: { jobId: "a2a-job" }, parts: [{ type: "text", text: "go" }] } },
      });
      expect((again.result as { id?: string } | undefined)?.id).toBe(taskId);

      const unknown = await rpc(handle.baseUrl, token, { jsonrpc: "2.0", id: 4, method: "tasks/get", params: { id: "nope" } });
      expect(unknown.error?.code).toBe(-32602);
      const method = await rpc(handle.baseUrl, token, { jsonrpc: "2.0", id: 5, method: "nope", params: {} });
      expect(method.error?.code).toBe(-32601);
    } finally {
      await handle.stop();
    }
  });

  test("a2aLimitPerHour 生效且幂等重放不计数", async () => {
    const home = tempHome();
    const token = "a2a-token-1234567890";
    const limited = validateJob({
      specVersion: 1,
      id: "limited-job",
      name: "limited-job",
      a2a: true,
      a2aLimitPerHour: 1,
      grants: { shell: [{ command: "echo *" }] },
      trigger: { kind: "manual", catchUp: false, overlap: "skip" },
      pipeline: [{ id: "run", runner: "builtin", command: "echo ok", timeoutSec: 10 }],
      guard: { maxConsecutiveFailures: 3 },
      delivery: { silentOnNoop: true, channels: ["session_only"] },
      retention: { history: "30d", artifacts: "7d" },
    });
    expect(limited.ok).toBe(true);
    if (limited.job) saveJobFile(join(home, "jobs"), limited.job);
    const handle = await startDaemon({ home, port: 0, tokenOverride: token, tickMs: 10_000_000, log: () => {} });
    try {
      const first = await rpc(handle.baseUrl, token, {
        jsonrpc: "2.0",
        id: 1,
        method: "message/send",
        params: { message: { role: "user", messageId: "lim-1", metadata: { jobId: "limited-job" }, parts: [{ type: "text", text: "go" }] } },
      });
      expect((first.result as { id?: string } | undefined)?.id).toBeTruthy();
      const replay = await rpc(handle.baseUrl, token, {
        jsonrpc: "2.0",
        id: 2,
        method: "message/send",
        params: { message: { role: "user", messageId: "lim-1", metadata: { jobId: "limited-job" }, parts: [{ type: "text", text: "go" }] } },
      });
      expect((replay.result as { id?: string } | undefined)?.id).toBe((first.result as { id?: string } | undefined)?.id);
      const second = await rpc(handle.baseUrl, token, {
        jsonrpc: "2.0",
        id: 3,
        method: "message/send",
        params: { message: { role: "user", messageId: "lim-2", metadata: { jobId: "limited-job" }, parts: [{ type: "text", text: "go" }] } },
      });
      expect(second.error?.code).toBe(-32005);
    } finally {
      await handle.stop();
    }
  });

  test("message/stream 以 SSE 返回 working 到 completed（Y-01）", async () => {
    const home = tempHome();
    const token = "a2a-token-1234567890";
    const job = a2aJob("stream-job", true, "echo stream");
    if (job.job) saveJobFile(join(home, "jobs"), job.job);
    const handle = await startDaemon({ home, port: 0, tokenOverride: token, tickMs: 10_000_000, log: () => {} });
    try {
      const response = await fetch(`${handle.baseUrl}/a2a`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-pulse-token": token, accept: "text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "message/stream",
          params: {
            message: { role: "user", messageId: "stream-1", metadata: { jobId: "stream-job" }, parts: [{ type: "text", text: "go" }] },
          },
        }),
      });
      expect(response.headers.get("content-type") ?? "").toContain("text/event-stream");
      const reader = response.body?.getReader();
      expect(reader).toBeTruthy();
      const decoder = new TextDecoder();
      let text = "";
      for (let i = 0; i < 60; i++) {
        const chunk = await reader!.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
        if (text.includes('"state":"completed"')) break;
      }
      await reader!.cancel();
      expect(text).toContain('"state":"working"');
      expect(text).toContain('"state":"completed"');
    } finally {
      await handle.stop();
    }
  });

  test("已终态 messageId 重放 stream 立即终态（Y-02）", async () => {
    const home = tempHome();
    const token = "a2a-token-1234567890";
    const job = a2aJob("stream-job2", true, "echo stream2");
    if (job.job) saveJobFile(join(home, "jobs"), job.job);
    const handle = await startDaemon({ home, port: 0, tokenOverride: token, tickMs: 10_000_000, log: () => {} });
    try {
      const send = (method: string, rpcId: number) =>
        fetch(`${handle.baseUrl}/a2a`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-pulse-token": token },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: rpcId,
            method,
            params: {
              message: { role: "user", messageId: "stream-2", metadata: { jobId: "stream-job2" }, parts: [{ type: "text", text: "go" }] },
            },
          }),
        });
      const first = await send("message/send", 1);
      const firstBody = (await first.json()) as { result?: { id?: string } };
      const taskId = firstBody.result?.id ?? "";
      expect(taskId).toContain("stream-job2:");
      for (let i = 0; i < 40; i++) {
        const poll = await rpc(handle.baseUrl, token, { jsonrpc: "2.0", id: 9, method: "tasks/get", params: { id: taskId } });
        const state = (poll.result as { status?: { state?: string } } | undefined)?.status?.state;
        if (state === "completed") break;
        await Bun.sleep(50);
      }
      const stream = await send("message/stream", 2);
      const text = await stream.text();
      expect(text).toContain('"state":"completed"');
      expect(text.match(/data:/g)?.length ?? 0).toBeGreaterThanOrEqual(1);
    } finally {
      await handle.stop();
    }
  });

  test("未暴露任务 stream 返回 error 帧（Y-03）", async () => {
    const home = tempHome();
    const token = "a2a-token-1234567890";
    const hidden = a2aJob("hidden-stream", false, "echo x");
    if (hidden.job) saveJobFile(join(home, "jobs"), hidden.job);
    const handle = await startDaemon({ home, port: 0, tokenOverride: token, tickMs: 10_000_000, log: () => {} });
    try {
      const response = await fetch(`${handle.baseUrl}/a2a`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-pulse-token": token },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "message/stream",
          params: {
            message: { role: "user", messageId: "h-1", metadata: { jobId: "hidden-stream" }, parts: [{ type: "text", text: "go" }] },
          },
        }),
      });
      const text = await response.text();
      expect(text).toContain("-32004");
    } finally {
      await handle.stop();
    }
  });

  test("A2A 完成回调：白名单 + HMAC 签名（Y-05）", async () => {
    const home = tempHome();
    const token = "a2a-token-1234567890";
    const job = a2aJob("callback-job", true, "echo cb");
    if (job.job) saveJobFile(join(home, "jobs"), job.job);
    const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: String(init?.body ?? ""),
      });
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    const previousAllow = process.env.PULSE_A2A_CALLBACK_ALLOWLIST;
    const previousSecret = process.env.PULSE_A2A_CALLBACK_SECRET;
    process.env.PULSE_A2A_CALLBACK_ALLOWLIST = "127.0.0.1,hooks.example.com";
    process.env.PULSE_A2A_CALLBACK_SECRET = "test-secret";
    const handle = await startDaemon({
      home,
      port: 0,
      tokenOverride: token,
      tickMs: 10_000_000,
      a2aFetch: fakeFetch,
      log: () => {},
    });
    try {
      const send = await rpc(handle.baseUrl, token, {
        jsonrpc: "2.0",
        id: 1,
        method: "message/send",
        params: {
          message: {
            role: "user",
            messageId: "cb-1",
            metadata: { jobId: "callback-job", callbackUrl: "http://127.0.0.1:9999/hook" },
            parts: [{ type: "text", text: "go" }],
          },
        },
      });
      const taskId = (send.result as { id?: string } | undefined)?.id ?? "";
      expect(taskId).toBeTruthy();
      for (let i = 0; i < 40; i++) {
        const poll = await rpc(handle.baseUrl, token, { jsonrpc: "2.0", id: 9, method: "tasks/get", params: { id: taskId } });
        const state = (poll.result as { status?: { state?: string } } | undefined)?.status?.state;
        if (state === "completed") break;
        await Bun.sleep(50);
      }
      for (let i = 0; i < 5 && calls.length === 0; i++) {
        await handle.runDueCallbacksOnce();
        await Bun.sleep(50);
      }
      expect(calls.length).toBe(1);
      expect(calls[0]?.headers["x-pulse-signature"] ?? "").toStartWith("sha256=");
      expect(calls[0]?.headers["Idempotency-Key"]).toBe(taskId);
      expect(calls[0]?.body).toContain("a2a.task");

      const rejected = await rpc(handle.baseUrl, token, {
        jsonrpc: "2.0",
        id: 2,
        method: "message/send",
        params: {
          message: {
            role: "user",
            messageId: "cb-2",
            metadata: { jobId: "callback-job", callbackUrl: "https://evil.example.org/hook" },
            parts: [{ type: "text", text: "go" }],
          },
        },
      });
      expect(rejected.error?.code).toBe(-32602);
    } finally {
      if (previousAllow === undefined) delete process.env.PULSE_A2A_CALLBACK_ALLOWLIST;
      else process.env.PULSE_A2A_CALLBACK_ALLOWLIST = previousAllow;
      if (previousSecret === undefined) delete process.env.PULSE_A2A_CALLBACK_SECRET;
      else process.env.PULSE_A2A_CALLBACK_SECRET = previousSecret;
      await handle.stop();
    }
  });

  test("tasks/cancel 对运行中任务生效并落 canceled（R-03）", async () => {
    const home = tempHome();
    const token = "a2a-token-1234567890";
    const slow = a2aJob("slow-job", true, "sleep 1");
    if (slow.job) saveJobFile(join(home, "jobs"), slow.job);
    const handle = await startDaemon({ home, port: 0, tokenOverride: token, tickMs: 10_000_000, log: () => {} });
    try {
      const sent = await rpc(handle.baseUrl, token, {
        jsonrpc: "2.0",
        id: 1,
        method: "message/send",
        params: { message: { role: "user", messageId: "m-slow", metadata: { jobId: "slow-job" }, parts: [{ type: "text", text: "go" }] } },
      });
      const taskId = String((sent.result as { id?: string } | undefined)?.id ?? "");
      const canceled = await rpc(handle.baseUrl, token, { jsonrpc: "2.0", id: 2, method: "tasks/cancel", params: { id: taskId } });
      expect((canceled.result as { status?: { state?: string } } | undefined)?.status?.state).toBe("canceled");
      await Bun.sleep(1300);
      const got = await rpc(handle.baseUrl, token, { jsonrpc: "2.0", id: 3, method: "tasks/get", params: { id: taskId } });
      expect((got.result as { status?: { state?: string } } | undefined)?.status?.state).toBe("canceled");
    } finally {
      await handle.stop();
    }
  });
});

describe("v2.6.0 A2A 调用方 ACL", () => {
  const sendAs = async (baseUrl: string, token: string, messageId: string, jobId: string) => {
    const response = await fetch(`${baseUrl}/a2a`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-pulse-token": token },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "message/send",
        params: { message: { role: "user", messageId, metadata: { jobId }, parts: [{ type: "text", text: "go" }] } },
      }),
    });
    return { status: response.status, body: (await response.json()) as { result?: unknown; error?: { code: number } } };
  };

  test("a2aCallers 白名单：agent-a 允许，agent-b 拒绝，未知 token 401", async () => {
    const home = tempHome();
    const ownerToken = "owner-token-1234567890";
    const agentA = "agent-a-token-1234567890";
    const agentB = "agent-b-token-1234567890";
    const restricted = validateJob({
      specVersion: 1,
      id: "restricted-job",
      name: "restricted-job",
      a2a: true,
      a2aCallers: ["agent-a"],
      grants: { shell: [{ command: "echo *" }] },
      trigger: { kind: "manual", catchUp: false, overlap: "skip" },
      pipeline: [{ id: "run", runner: "builtin", command: "echo ok", timeoutSec: 10 }],
      guard: { maxConsecutiveFailures: 3 },
      delivery: { silentOnNoop: true, channels: ["session_only"] },
      retention: { history: "30d", artifacts: "7d" },
    });
    const open = validateJob({
      specVersion: 1,
      id: "open-job",
      name: "open-job",
      a2a: true,
      grants: { shell: [{ command: "echo *" }] },
      trigger: { kind: "manual", catchUp: false, overlap: "skip" },
      pipeline: [{ id: "run", runner: "builtin", command: "echo open", timeoutSec: 10 }],
      guard: { maxConsecutiveFailures: 3 },
      delivery: { silentOnNoop: true, channels: ["session_only"] },
      retention: { history: "30d", artifacts: "7d" },
    });
    if (restricted.job) saveJobFile(join(home, "jobs"), restricted.job);
    if (open.job) saveJobFile(join(home, "jobs"), open.job);
    const previous = process.env.PULSE_A2A_TOKENS;
    process.env.PULSE_A2A_TOKENS = `agent-a:${agentA},agent-b:${agentB}`;
    const handle = await startDaemon({ home, port: 0, tokenOverride: ownerToken, tickMs: 10_000_000, log: () => {} });
    try {
      const allowed = await sendAs(handle.baseUrl, agentA, "acl-a-1", "restricted-job");
      expect(allowed.status).toBe(200);
      expect(allowed.body.result).toBeTruthy();

      const denied = await sendAs(handle.baseUrl, agentB, "acl-b-1", "restricted-job");
      expect(denied.status).toBe(200);
      expect(denied.body.error?.code).toBe(-32004);
      expect(handle.store.findA2aTaskByMessageId("restricted-job", "acl-b-1")).toBeNull();

      const unknown = await sendAs(handle.baseUrl, "nope-token-1234567890", "acl-x-1", "restricted-job");
      expect(unknown.status).toBe(401);

      const openAllowed = await sendAs(handle.baseUrl, agentB, "acl-b-2", "open-job");
      expect(openAllowed.body.result).toBeTruthy();

      const ownerAllowed = await sendAs(handle.baseUrl, ownerToken, "acl-owner-1", "restricted-job");
      expect(ownerAllowed.body.result).toBeTruthy();
      expect(handle.store.listRuns("restricted-job", 5).length).toBe(2);
    } finally {
      if (previous === undefined) delete process.env.PULSE_A2A_TOKENS;
      else process.env.PULSE_A2A_TOKENS = previous;
      await handle.stop();
    }
  });
});

describe("v2.3.4 /status 与 /stats 口径一致", () => {
  test("summary 与 stats 的计数相同，且 stats 含 exposuresTotal", async () => {
    const home = tempHome();
    const token = "stats-token-1234567890";
    const job = sampleJob();
    saveJobFile(join(home, "jobs"), job);
    const handle = await startDaemon({ home, port: 0, tokenOverride: token, tickMs: 10_000_000, log: () => {} });
    try {
      handle.store.upsertExposure({ jobId: "daemon-job", capability: "daemon-job", now: Date.now() });
      const status = await fetch(`${handle.baseUrl}/status`, { headers: { "x-pulse-token": token } });
      const statusBody = (await status.json()) as { summary?: Record<string, unknown> };
      const stats = await fetch(`${handle.baseUrl}/stats`, { headers: { "x-pulse-token": token } });
      const statsBody = (await stats.json()) as Record<string, unknown>;
      expect(statsBody.exposuresTotal).toBe(1);
      expect(statusBody.summary?.a2aTasks).toBe(statsBody.a2aTasks);
      expect(statusBody.summary?.exposuresTotal).toBe(statsBody.exposuresTotal);
      expect(statusBody.summary?.runsTotal).toBe(statsBody.runsTotal);
    } finally {
      await handle.stop();
    }
  });
});

describe("v1.3 面板增强（L-05）", () => {
  test("包含最近运行与未 ACK，转义 HTML，不渲染 webhook 真值", () => {
    const home = tempHome();
    const store = new (require("@pulse/core").Store)(join(home, "pulse.db"));
    const job = validateJob({
      specVersion: 1,
      id: "dash-job",
      name: "dash-job",
      trigger: { kind: "manual", catchUp: false, overlap: "skip" },
      pipeline: [{ id: "run", runner: "builtin", command: "echo x", timeoutSec: 5 }],
      guard: { maxConsecutiveFailures: 3 },
      delivery: { silentOnNoop: true, channels: ["webhook"], webhook: { url: "https://hook.example.com/SECRET", kind: "generic" } },
      retention: { history: "30d", artifacts: "7d" },
    });
    expect(job.ok).toBe(true);
    store.insertRun({
      id: "run-dash",
      jobId: "dash-job",
      occurrenceId: "occ",
      idempotencyKey: "k-dash",
      triggerKind: "manual",
      attemptNo: 1,
      startedAt: 1000,
    });
    store.finishRun("run-dash", {
      status: "failed",
      failureClass: "gate",
      finishedAt: 2000,
      tokensIn: 1,
      tokensOut: 2,
      summary: "failed <script>alert(1)</script>",
    });
    store.recordNotification({
      id: "n-dash",
      jobId: "dash-job",
      runId: "run-dash",
      channel: "webhook",
      kind: "critical",
      fingerprint: "fp",
      severity: "critical",
      createdAt: 1000,
      suppressed: false,
      deliveryState: "delivered",
      summary: "unacked",
    });
    const html = renderDashboard(job.job ? [job.job] : [], store, 1000, 5000);
    expect(html).toContain("run-dash".slice(0, 8));
    expect(html).toContain("未 ACK 告警");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("SECRET");
    store.close();
  });
});

describe("v2 OS 保活生成", () => {
  const spec = {
    platform: "linux" as NodeJS.Platform,
    entryPath: "/opt/pulse/packages/daemon/src/main.ts",
    bunPath: "/usr/local/bin/bun",
    home: "/home/user/.config/opencode/pulse",
    logPath: "/home/user/.config/opencode/pulse/pulsed.log",
  };

  test("launchd plist 含 KeepAlive 与 PULSE_HOME", () => {
    const plist = buildLaunchdPlist({ ...spec, platform: "darwin" });
    expect(plist).toContain("<key>KeepAlive</key>");
    expect(plist).toContain("PULSE_HOME");
    expect(plist).toContain(spec.entryPath);
  });

  test("systemd unit 含 Restart=always", () => {
    const unit = buildSystemdUnit(spec);
    expect(unit).toContain("Restart=always");
    expect(unit).toContain("ExecStart=");
    expect(unit).toContain("WantedBy=default.target");
  });

  test("Windows 生成 schtasks 命令", () => {
    const command = buildWindowsCommand({ ...spec, platform: "win32" });
    expect(command).toContain("schtasks /Create");
    expect(command).toContain("OpenCodePulse");
  });
});

describe("v2.7.0 A2A 回调持久队列与 job 级 ACL", () => {
  const post = async (baseUrl: string, token: string, method: string, params: Record<string, unknown>) => {
    const response = await fetch(`${baseUrl}/a2a`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-pulse-token": token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return (await response.json()) as { result?: unknown; error?: { code: number } };
  };
  const jobFor = (id: string, callers?: string[]) => {
    const result = validateJob({
      specVersion: 1,
      id,
      name: id,
      a2a: true,
      ...(callers ? { a2aCallers: callers } : {}),
      grants: { shell: [{ command: "echo *" }] },
      trigger: { kind: "manual", catchUp: false, overlap: "skip" },
      pipeline: [{ id: "run", runner: "builtin", command: "echo ok", timeoutSec: 10 }],
      guard: { maxConsecutiveFailures: 3 },
      delivery: { silentOnNoop: true, channels: ["session_only"] },
      retention: { history: "30d", artifacts: "7d" },
    });
    if (!result.job) throw new Error("job invalid");
    return result.job;
  };
  const send = (baseUrl: string, token: string, jobId: string, messageId: string, callbackUrl?: string) =>
    post(baseUrl, token, "message/send", {
      message: {
        role: "user",
        messageId,
        metadata: callbackUrl ? { jobId, callbackUrl } : { jobId },
        parts: [{ type: "text", text: "go" }],
      },
    });
  const waitState = async (baseUrl: string, token: string, taskId: string, target: string) => {
    for (let i = 0; i < 40; i++) {
      const poll = await post(baseUrl, token, "tasks/get", { id: taskId });
      const state = (poll.result as { status?: { state?: string } } | undefined)?.status?.state;
      if (state === target) return true;
      await Bun.sleep(50);
    }
    return false;
  };

  test("CB-06 tasks/get|cancel 对非白名单 caller 返回 -32602", async () => {
    const home = tempHome();
    const owner = "owner-token-1234567890";
    const agentA = "agent-a-token-1234567890";
    const agentB = "agent-b-token-1234567890";
    const job = jobFor("acl-task-job", ["agent-a"]);
    saveJobFile(join(home, "jobs"), job);
    const previous = process.env.PULSE_A2A_TOKENS;
    process.env.PULSE_A2A_TOKENS = `agent-a:${agentA},agent-b:${agentB}`;
    const handle = await startDaemon({ home, port: 0, tokenOverride: owner, tickMs: 10_000_000, log: () => {} });
    try {
      const sent = await send(handle.baseUrl, agentA, "acl-task-job", "acl-task-1");
      const taskId = (sent.result as { id?: string } | undefined)?.id ?? "";
      expect(taskId).toBeTruthy();
      await waitState(handle.baseUrl, agentA, taskId, "completed");

      const denied = await post(handle.baseUrl, agentB, "tasks/get", { id: taskId });
      expect(denied.error?.code).toBe(-32602);
      const deniedCancel = await post(handle.baseUrl, agentB, "tasks/cancel", { id: taskId });
      expect(deniedCancel.error?.code).toBe(-32602);
      const ownerGet = await post(handle.baseUrl, owner, "tasks/get", { id: taskId });
      expect(ownerGet.result).toBeTruthy();
      const agentGet = await post(handle.baseUrl, agentA, "tasks/get", { id: taskId });
      expect(agentGet.result).toBeTruthy();

      handle.store.createA2aTask({
        id: "disabled-task",
        messageId: "disabled-job|m1",
        jobId: "disabled-job",
        occurrenceId: "occ-disabled",
        state: "working",
        now: Date.now(),
      });
      const ownerDisabled = await post(handle.baseUrl, owner, "tasks/get", { id: "disabled-task" });
      expect(ownerDisabled.result).toBeTruthy();
      const agentDisabled = await post(handle.baseUrl, agentA, "tasks/get", { id: "disabled-task" });
      expect(agentDisabled.error?.code).toBe(-32602);
    } finally {
      if (previous === undefined) delete process.env.PULSE_A2A_TOKENS;
      else process.env.PULSE_A2A_TOKENS = previous;
      await handle.stop();
    }
  });

  test("CB-02 5xx 后重试成功且幂等头存在", async () => {
    const home = tempHome();
    const token = "callback-token-1234567890";
    const job = jobFor("cb-retry-job");
    saveJobFile(join(home, "jobs"), job);
    const calls: Array<Record<string, string>> = [];
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push((init?.headers ?? {}) as Record<string, string>);
      return new Response("x", { status: calls.length === 1 ? 503 : 200 });
    }) as unknown as typeof fetch;
    const previousAllow = process.env.PULSE_A2A_CALLBACK_ALLOWLIST;
    process.env.PULSE_A2A_CALLBACK_ALLOWLIST = "127.0.0.1";
    const handle = await startDaemon({
      home,
      port: 0,
      tokenOverride: token,
      tickMs: 10_000_000,
      a2aFetch: fakeFetch,
      log: () => {},
    });
    try {
      const sent = await send(handle.baseUrl, token, "cb-retry-job", "cb-retry-1", "http://127.0.0.1:9999/hook");
      const taskId = (sent.result as { id?: string } | undefined)?.id ?? "";
      await waitState(handle.baseUrl, token, taskId, "completed");
      expect(handle.store.getA2aCallback(taskId)?.state).toBe("pending");
      await handle.runDueCallbacksOnce();
      expect(handle.store.getA2aCallback(taskId)?.attempts).toBe(1);
      expect(handle.store.getA2aCallback(taskId)?.state).toBe("pending");
      await Bun.sleep(2100);
      await handle.runDueCallbacksOnce();
      expect(calls.length).toBe(2);
      expect(calls[1]?.["Idempotency-Key"]).toBe(taskId);
      expect(handle.store.getA2aCallback(taskId)?.state).toBe("delivered");
    } finally {
      if (previousAllow === undefined) delete process.env.PULSE_A2A_CALLBACK_ALLOWLIST;
      else process.env.PULSE_A2A_CALLBACK_ALLOWLIST = previousAllow;
      await handle.stop();
    }
  });

  test("CB-08 白名单后置清空则不入网并标记失败", async () => {
    const home = tempHome();
    const token = "callback-token-0987654321";
    const job = jobFor("cb-blocked-job");
    saveJobFile(join(home, "jobs"), job);
    const calls: number[] = [];
    const fakeFetch = (async () => {
      calls.push(1);
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    const previousAllow = process.env.PULSE_A2A_CALLBACK_ALLOWLIST;
    process.env.PULSE_A2A_CALLBACK_ALLOWLIST = "127.0.0.1";
    const handle = await startDaemon({
      home,
      port: 0,
      tokenOverride: token,
      tickMs: 10_000_000,
      a2aFetch: fakeFetch,
      log: () => {},
    });
    try {
      const sent = await send(handle.baseUrl, token, "cb-blocked-job", "cb-blocked-1", "http://127.0.0.1:9999/hook");
      const taskId = (sent.result as { id?: string } | undefined)?.id ?? "";
      await waitState(handle.baseUrl, token, taskId, "completed");
      delete process.env.PULSE_A2A_CALLBACK_ALLOWLIST;
      await handle.runDueCallbacksOnce();
      expect(calls.length).toBe(0);
      expect(handle.store.getA2aCallback(taskId)?.state).toBe("failed");
    } finally {
      if (previousAllow === undefined) delete process.env.PULSE_A2A_CALLBACK_ALLOWLIST;
      else process.env.PULSE_A2A_CALLBACK_ALLOWLIST = previousAllow;
      await handle.stop();
    }
  });
});

describe("v2.7.1 /jobs/validate（向导本地校验）", () => {
  test("合法草稿返回 nextDueAt，非法返回 errors", async () => {
    const home = tempHome();
    const token = "validate-token-1234567890";
    const handle = await startDaemon({ home, port: 0, tokenOverride: token, tickMs: 10_000_000, log: () => {} });
    const post = async (body: unknown) => {
      const response = await fetch(`${handle.baseUrl}/jobs/validate`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-pulse-token": token },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as any };
    };
    try {
      const draft = {
        specVersion: 1,
        id: "wizard-job",
        name: "wizard-job",
        trigger: { kind: "interval", intervalSec: 300, catchUp: false, overlap: "skip" },
        pipeline: [{ id: "run", runner: "builtin", command: "echo ok", timeoutSec: 10 }],
        guard: { maxConsecutiveFailures: 3 },
        delivery: { silentOnNoop: true, channels: ["session_only"] },
        retention: { history: "30d", artifacts: "7d" },
      };
      const ok = await post(draft);
      expect(ok.status).toBe(200);
      expect(ok.body.ok).toBe(true);
      expect(typeof ok.body.nextDueAt).toBe("number");
      expect(handle.store.getJobRow("wizard-job")).toBeNull();

      const bad = await post({ ...draft, id: "Bad_ID" });
      expect(bad.status).toBe(400);
      expect(bad.body.ok).toBe(false);
      expect(bad.body.errors.length).toBeGreaterThan(0);
    } finally {
      await handle.stop();
    }
  });
});