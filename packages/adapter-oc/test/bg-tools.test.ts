import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBgTools, createHttpBgToolService, resolveDaemonEndpoint } from "../src/bg-tools.ts";

function tempHome(): string {
  return mkdtempSync(join(tmpdir(), "pulse-bg-tools-"));
}

describe("daemon 端点解析", () => {
  test("无 token 文件时返回 null", () => {
    const home = tempHome();
    try {
      expect(resolveDaemonEndpoint({}, home)).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("有 token 时按 PULSE_PORT 解析", () => {
    const home = tempHome();
    try {
      writeFileSync(join(home, "token"), "tok\n");
      expect(resolveDaemonEndpoint({ PULSE_PORT: "9999" }, home)).toEqual({
        baseUrl: "http://127.0.0.1:9999",
        token: "tok",
      });
      expect(resolveDaemonEndpoint({ PULSE_DAEMON_URL: "http://127.0.0.1:8123/" }, home)?.baseUrl).toBe(
        "http://127.0.0.1:8123",
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("bg 工具映射", () => {
  test("spawn 把上下文 sessionId 映射为 ownerSessionId 并带 source=tool", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {});
      return new Response(JSON.stringify({ ok: true, task: { id: "bg_1" } }), { status: 200 });
    }) as unknown as typeof fetch;
    const tools = createBgTools(
      createHttpBgToolService({
        endpoint: { baseUrl: "http://daemon", token: "t" },
        fetchImpl,
      }),
    );
    const spawn = tools.find((tool) => tool.name === "bg_spawn")!;
    await spawn.handler({ prompt: "do", cwd: "F:/repo", agent: "deep" }, { sessionId: "ses_owner" });
    expect(bodies[0]?.ownerSessionId).toBe("ses_owner");
    expect(bodies[0]?.source).toBe("tool");
    expect(bodies[0]?.cwd).toBe("F:/repo");
    expect(String(bodies[0]?.idempotencyKey)).toStartWith("tool:ses_owner:");
  });

  test("显式 idempotencyKey 优先", async () => {
    let body: Record<string, unknown> = {};
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;
    const tools = createBgTools(
      createHttpBgToolService({ endpoint: { baseUrl: "http://daemon", token: "t" }, fetchImpl }),
    );
    await tools.find((tool) => tool.name === "bg_spawn")!.handler(
      { prompt: "do", idempotencyKey: "explicit" },
      { sessionId: "ses_owner" },
    );
    expect(body.idempotencyKey).toBe("explicit");
  });

  test("缺少会话上下文时拒绝", async () => {
    const tools = createBgTools({
      spawn: async () => ({}),
      cancel: async () => ({}),
      send: async () => ({}),
      notify: async () => ({}),
      attach: async () => ({}),
      list: async () => ({}),
      health: async () => ({}),
      payloadList: async () => ({}),
      payloadGet: async () => ({}),
      resultView: async () => ({}),
      thread: async () => ({}),
      payloadExtract: async () => ({}),
      notices: async () => ({}),
      inbox: async () => ({}),
    });
    const result = (await tools.find((tool) => tool.name === "bg_spawn")!.handler({ prompt: "do" }, {})) as {
      ok: boolean;
    };
    expect(result.ok).toBe(false);
  });

  test("daemon 连不上时返回可操作清单（含自动拉起提示）", async () => {
    const home = tempHome();
    try {
      const service = createHttpBgToolService({
        endpoint: { baseUrl: "http://127.0.0.1:59999", token: "t" },
        home,
        fetchImpl: (async () => {
          throw new Error("ECONNREFUSED: Unable to connect");
        }) as unknown as typeof fetch,
      });
      await expect(service.health()).rejects.toThrow(/不可达/);
      await expect(service.health()).rejects.toThrow(/pulsed\.cmd/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
