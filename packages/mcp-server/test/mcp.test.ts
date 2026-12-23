import { describe, expect, test } from "bun:test";
import { createPulseTools } from "@pulse/core";
import type { PulseToolService } from "@pulse/core";
import { createMcpHandler } from "../src/handler.ts";
import { createHttpToolService } from "../src/service-http.ts";

function service(overrides: Partial<PulseToolService> = {}): PulseToolService {
  return {
    listJobs: () => [{ id: "job-a" }],
    createJob: (input) => ({ ok: true, id: input.id }),
    control: (input) => ({ ok: true, action: input.action }),
    logs: (id) => [{ runId: "r1", jobId: id }],
    doctor: () => ({ ok: true }),
    ...overrides,
  };
}

function handlerWith(svc: PulseToolService = service()) {
  const tools = createPulseTools(svc);
  return createMcpHandler({ tools, version: "test" });
}

const INIT = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });

describe("v2 MCP stdio 协议（P-02）", () => {
  test("initialize / notifications / ping / tools/list", async () => {
    const handler = handlerWith();
    const init = JSON.parse((await handler.handleLine(INIT)) ?? "{}") as {
      result: { protocolVersion: string; serverInfo: { name: string } };
    };
    expect(init.result.protocolVersion).toBe("2024-11-05");
    expect(init.result.serverInfo.name).toBe("opencode-pulse");
    expect(await handler.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))).toBeNull();
    expect(JSON.parse((await handler.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }))) ?? "{}").result).toEqual({});
    const list = JSON.parse(
      (await handler.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }))) ?? "{}",
    ) as { result: { tools: Array<{ name: string }> } };
    expect(list.result.tools.map((tool) => tool.name)).toEqual([
      "pulse_create",
      "pulse_list",
      "pulse_control",
      "pulse_logs",
      "pulse_doctor",
    ]);
  });

  test("未 initialize 调用 tools 返回 -32002", async () => {
    const handler = handlerWith();
    const response = JSON.parse(
      (await handler.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }))) ?? "{}",
    ) as { error: { code: number } };
    expect(response.error.code).toBe(-32002);
  });

  test("tools/call 正常与 isError", async () => {
    const handler = handlerWith(
      service({
        listJobs: () => {
          throw new Error("boom");
        },
      }),
    );
    await handler.handleLine(INIT);
    const ok = JSON.parse(
      (await handler.handleLine(
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "pulse_doctor", arguments: {} } }),
      )) ?? "{}",
    ) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(ok.result.isError).toBe(false);
    const failed = JSON.parse(
      (await handler.handleLine(
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "pulse_list", arguments: {} } }),
      )) ?? "{}",
    ) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(failed.result.isError).toBe(true);
    expect(failed.result.content[0]?.text).toContain("boom");
  });

  test("错误码：parse / method / unknown tool", async () => {
    const handler = handlerWith();
    const parse = JSON.parse((await handler.handleLine("{not json")) ?? "{}") as { error: { code: number } };
    expect(parse.error.code).toBe(-32700);
    await handler.handleLine(INIT);
    const method = JSON.parse(
      (await handler.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "nope" }))) ?? "{}",
    ) as { error: { code: number } };
    expect(method.error.code).toBe(-32601);
    const unknown = JSON.parse(
      (await handler.handleLine(
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "pulse_nope", arguments: {} } }),
      )) ?? "{}",
    ) as { error: { code: number } };
    expect(unknown.error.code).toBe(-32602);
  });
});

describe("v2 MCP HTTP 服务（走 daemon 护栏）", () => {
  test("trigger-event 带 source 头，retry 命中 /runs/:id/retry", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const svc = createHttpToolService({ baseUrl: "http://127.0.0.1:8787", token: "t", fetchImpl: fakeFetch });
    await svc.control({ action: "trigger-event", jobId: "mcp-job" });
    expect(calls[0]?.url).toContain("/events/mcp-job");
    expect((calls[0]?.init?.headers as Record<string, string>)["x-pulse-event-source"]).toBe("mcp");
    await svc.control({ action: "retry", runId: "r1", from: "verify" });
    expect(calls[1]?.url).toContain("/runs/r1/retry");
    expect((calls[1]?.init?.headers as Record<string, string>)["x-pulse-token"]).toBe("t");
  });
});
