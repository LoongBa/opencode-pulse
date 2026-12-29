import { describe, expect, test } from "bun:test";
import { OcV2Client, resolveOcService } from "../src/oc-v2.ts";
import { parseDoneMarker } from "../../core/src/bg.ts";

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

describe("oc v2 service 解析", () => {
  test("优先使用环境变量", () => {
    expect(resolveOcService({ PULSE_OC_URL: "http://127.0.0.1:1234/", PULSE_OC_PASSWORD: "p" })).toEqual({
      url: "http://127.0.0.1:1234",
      password: "p",
    });
  });

  test("service 文件缺失时返回 null", () => {
    expect(resolveOcService({ PULSE_OC_SERVICE_FILE: "Z:/definitely/missing/service.json" })).toBeNull();
  });
});

describe("oc v2 客户端", () => {
  test("建会话带 parentID，注入强制 queue", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (url.endsWith("/api/session")) return jsonResponse({ data: { id: "ses_child" } });
      if (url.includes("/prompt")) return jsonResponse({ data: { id: "msg_1", delivery: "queue" } });
      return jsonResponse({ data: [] });
    }) as unknown as typeof fetch;
    const client = new OcV2Client({ url: "http://oc", password: "p" }, { fetchImpl });
    const session = await client.createSession({ title: "t", parentID: "ses_parent" });
    expect(session.id).toBe("ses_child");
    const result = await client.prompt("ses_child", { text: "hi", noReply: false, delivery: "queue" });
    expect(result.messageId).toBe("msg_1");
    expect(calls[0]?.body).toEqual({ title: "t", parentID: "ses_parent" });
    expect(calls[1]?.body).toMatchObject({ text: "hi", noReply: false, delivery: "queue" });
  });

  test("默认 delivery 也是 queue（不 steer）", async () => {
    let body: Record<string, unknown> | null = null;
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      return jsonResponse({ data: { id: "msg_2", delivery: "queue" } });
    }) as unknown as typeof fetch;
    const client = new OcV2Client({ url: "http://oc", password: "p" }, { fetchImpl });
    await client.prompt("ses_c", { text: "x" });
    expect(body).toMatchObject({ delivery: "queue" });
  });

  test("消息解包 {data}", async () => {
    const fetchImpl = (async () =>
      jsonResponse({
        data: [
          { id: "msg_u", type: "user", text: "q" },
          { id: "msg_a", type: "assistant", text: "a" },
        ],
      })) as unknown as typeof fetch;
    const client = new OcV2Client({ url: "http://oc", password: "p" }, { fetchImpl });
    const last = await client.lastAssistantText("ses_c");
    expect(last).toEqual({ messageId: "msg_a", text: "a" });
  });

  test("assistant 文本在 content 数组里，且列表是新到旧", async () => {
    const fetchImpl = (async () =>
      jsonResponse({
        data: [
          {
            id: "msg_new",
            time: { created: 2000 },
            type: "assistant",
            content: [
              { type: "reasoning", text: "思考" },
              { type: "text", text: "完成，见 docs/a.md\n[pulse:done] 完成" },
            ],
          },
          { id: "msg_old", time: { created: 1000 }, type: "assistant", content: [{ type: "text", text: "旧的" }] },
          { id: "msg_idle", time: { created: 2100 }, type: "idle", outcome: "succeeded" },
        ],
      })) as unknown as typeof fetch;
    const client = new OcV2Client({ url: "http://oc", password: "p" }, { fetchImpl });
    const last = await client.lastAssistantText("ses_c");
    expect(last?.messageId).toBe("msg_new");
    expect(last?.text).toContain("[pulse:done]");
    expect(parseDoneMarker(last?.text ?? "")).toBe("完成");
  });

  test("会话 404 返回 null", async () => {
    const fetchImpl = (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch;
    const client = new OcV2Client({ url: "http://oc", password: "p" }, { fetchImpl });
    expect(await client.getSession("ses_missing")).toBeNull();
  });

  test("toast 走 /api/tui/show-toast 且失败不抛", async () => {
    let body: Record<string, unknown> | null = null;
    let url = "";
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      url = String(input);
      body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      return new Response("true", { status: 200 });
    }) as unknown as typeof fetch;
    const client = new OcV2Client({ url: "http://oc", password: "p" }, { fetchImpl });
    expect(await client.showToast({ message: "hello", variant: "warning" })).toBe(true);
    expect(url).toEndWith("/api/tui/show-toast");
    expect(body).toMatchObject({ message: "hello", variant: "warning" });

    const failing = new OcV2Client(
      { url: "http://oc", password: "p" },
      {
        fetchImpl: (async () => {
          throw new Error("boom");
        }) as unknown as typeof fetch,
      },
    );
    expect(await failing.showToast({ message: "x" })).toBe(false);
  });

  test("SSE 解析 data 帧并忽略心跳", async () => {
    const frames = [
      ": heartbeat\n\n",
      `data: ${JSON.stringify({ type: "server.connected", data: { stream: "s" } })}\n\n`,
      `data: ${JSON.stringify({ type: "session.idle", created: 5, data: { sessionID: "ses_c" } })}\n\n`,
    ];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        for (const frame of frames) controller.enqueue(encoder.encode(frame));
        controller.close();
      },
    });
    const fetchImpl = (async () => new Response(stream, { status: 200 })) as unknown as typeof fetch;
    const client = new OcV2Client({ url: "http://oc", password: "p" }, { fetchImpl });
    const events: string[] = [];
    await client.subscribe((event) => events.push(event.type), new AbortController().signal);
    expect(events).toEqual(["server.connected", "session.idle"]);
  });
});
