import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { startDaemon } from "../src/server.ts";
import { tempDir } from "../../core/test/helpers.ts";

interface FakeOc {
  url: string;
  prompts: Array<{ sessionId: string; body: Record<string, unknown> }>;
  toasts: Array<Record<string, unknown>>;
  sessions: Map<string, boolean>;
  messages: Map<string, Array<{ id: string; time: { created: number }; type: string; content: Array<{ type: string; text: string }> }>>;
  emit: (type: string, data: Record<string, unknown>) => void;
  close: () => void;
  nextId: () => string;
}

function startFakeOc(): FakeOc {
  let counter = 0;
  const clients = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const encoder = new TextEncoder();
  const state: FakeOc = {
    url: "",
    prompts: [],
    toasts: [],
    sessions: new Map(),
    messages: new Map(),
    emit: (type, data) => {
      const payload = `data: ${JSON.stringify({ id: `evt_${++counter}`, created: Date.now(), type, data })}\n\n`;
      for (const controller of clients) {
        try {
          controller.enqueue(encoder.encode(payload));
        } catch {
          clients.delete(controller);
        }
      }
    },
    close: () => {
      for (const controller of clients) {
        try {
          controller.close();
        } catch {
          void 0;
        }
      }
      server.stop(true);
    },
    nextId: () => `${++counter}`,
  };

  const json = (payload: unknown, status = 200): Response =>
    new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname;
      if (path === "/api/event") {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            clients.add(controller);
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ type: "server.connected", data: { stream: "s" } })}\n\n`),
            );
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
      if (path === "/api/agent") return json({ data: [] });
      if (path === "/api/session" && request.method === "GET") return json({ data: [] });
      if (path === "/api/session" && request.method === "POST") {
        const id = `ses_child_${state.nextId()}`;
        state.sessions.set(id, true);
        state.messages.set(id, []);
        return json({ data: { id } });
      }
      const sessionMatch = /^\/api\/session\/([^/]+)$/.exec(path);
      if (sessionMatch) {
        const id = decodeURIComponent(sessionMatch[1] ?? "");
        if (request.method === "GET") {
          return state.sessions.get(id) ? json({ data: { id } }) : json({ error: "not found" }, 404);
        }
        if (request.method === "DELETE") {
          state.sessions.delete(id);
          return json({ data: true });
        }
      }
      const promptMatch = /^\/api\/session\/([^/]+)\/prompt$/.exec(path);
      if (promptMatch && request.method === "POST") {
        const id = decodeURIComponent(promptMatch[1] ?? "");
        const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
        state.prompts.push({ sessionId: id, body });
        return json({ data: { id: `msg_${state.nextId()}`, delivery: body.delivery ?? "steer" } });
      }
      const abortMatch = /^\/api\/session\/([^/]+)\/abort$/.exec(path);
      if (abortMatch) return json({ data: true });
      const messageMatch = /^\/api\/session\/([^/]+)\/message$/.exec(path);
      if (messageMatch) {
        const id = decodeURIComponent(messageMatch[1] ?? "");
        return json({ data: state.messages.get(id) ?? [], cursor: {} });
      }
      if (path === "/api/tui/show-toast") {
        state.toasts.push((await request.json().catch(() => ({}))) as Record<string, unknown>);
        return json({ data: true });
      }
      return json({ error: "unhandled", path }, 404);
    },
  });
  state.url = `http://127.0.0.1:${server.port}`;
  return state;
}

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("waitFor timeout");
}

const homes: string[] = [];

afterAll(() => {
  for (const dir of homes.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      void 0;
    }
  }
});

describe("bg 端到端（fake OC server）", () => {
  test("spawn → idle → completed → 注入 owner（queue/noReply=false）", async () => {
    const oc = startFakeOc();
    const home = tempDir("pulse-bg-e2e-");
    homes.push(home);
    const daemon = await startDaemon({
      home,
      tickMs: 60_000,
      bg: {
        enabled: true,
        service: { url: oc.url, password: "p" },
        tickMs: 60,
        deliverMs: 60,
        silenceSec: 5,
      },
    });
    try {
      await waitFor(() => daemon.bg?.capability() === "ok");
      const spawned = (await daemon.bg!.spawn({
        idempotencyKey: "e2e-1",
        ownerSessionId: "ses_owner",
        prompt: "do it",
      })) as { task: { id: string; childSessionId: string | null } };
      const taskId = spawned.task.id;

      oc.sessions.set("ses_owner", true);
      await waitFor(() => daemon.store.getBgTask(taskId)?.status === "running");
      const childId = daemon.store.getBgTask(taskId)!.childSessionId!;
      expect(childId).toStartWith("ses_child_");

      oc.messages.set(childId, [
        {
          id: "msg_assistant",
          time: { created: Date.now() },
          type: "assistant",
          content: [{ type: "text", text: "pulse:done 完成，见 docs/e2e.md" }],
        },
      ]);
      oc.emit("session.idle", { sessionID: childId });

      await waitFor(() => daemon.store.getBgTask(taskId)?.status === "completed");
      const report = daemon.store.getBgReportByTask(taskId)!;
      expect(report.summary).toContain("完成");
      expect(report.artifacts).toContain("docs/e2e.md");

      await waitFor(() => oc.prompts.some((item) => item.sessionId === "ses_owner"));
      const injected = oc.prompts.find((item) => item.sessionId === "ses_owner")!;
      expect(injected.body.delivery).toBe("queue");
      expect(injected.body.noReply).toBe(false);
      expect(String(injected.body.text)).toContain("[bg-result");
      expect(String(injected.body.text)).toContain("status=completed");
    } finally {
      await daemon.stop();
      oc.close();
    }
  });

  test("owner 会话不存在 → dead:owner-lost", async () => {
    const oc = startFakeOc();
    const home = tempDir("pulse-bg-e2e-lost-");
    homes.push(home);
    const daemon = await startDaemon({
      home,
      tickMs: 60_000,
      bg: {
        enabled: true,
        service: { url: oc.url, password: "p" },
        tickMs: 60,
        deliverMs: 60,
        silenceSec: 5,
      },
    });
    try {
      await waitFor(() => daemon.bg?.capability() === "ok");
      const spawned = (await daemon.bg!.spawn({
        idempotencyKey: "e2e-lost",
        ownerSessionId: "ses_missing",
        prompt: "do it",
      })) as { task: { id: string } };
      const taskId = spawned.task.id;
      await waitFor(() => daemon.store.getBgTask(taskId)?.status === "running");
      const childId = daemon.store.getBgTask(taskId)!.childSessionId!;
      oc.sessions.delete("ses_missing");
      oc.messages.set(childId, [
        { id: "m2", time: { created: Date.now() }, type: "assistant", content: [{ type: "text", text: "pulse:done ok" }] },
      ]);
      oc.emit("session.idle", { sessionID: childId });

      await waitFor(() => daemon.store.getBgTask(taskId)?.status === "completed");
      await waitFor(() => daemon.store.getBgReportByTask(taskId)?.deliveryState === "dead");
      const report = daemon.store.getBgReportByTask(taskId)!;
      expect(report.deadReason).toBe("owner-lost");
    } finally {
      await daemon.stop();
      oc.close();
    }
  });

  test("停机期间完成：重启对账直接 completed 并补投", async () => {
    const oc = startFakeOc();
    const home = tempDir("pulse-bg-e2e-restart-");
    homes.push(home);
    const options = {
      home,
      tickMs: 60_000,
      bg: {
        enabled: true,
        service: { url: oc.url, password: "p" },
        tickMs: 60,
        deliverMs: 60,
        silenceSec: 5,
      },
    } as const;
    const first = await startDaemon(options);
    let taskId = "";
    let childId = "";
    try {
      await waitFor(() => first.bg?.capability() === "ok");
      oc.sessions.set("ses_owner", true);
      const spawned = (await first.bg!.spawn({
        idempotencyKey: "e2e-restart",
        ownerSessionId: "ses_owner",
        prompt: "long job",
      })) as { task: { id: string } };
      taskId = spawned.task.id;
      await waitFor(() => first.store.getBgTask(taskId)?.status === "running");
      childId = first.store.getBgTask(taskId)!.childSessionId!;
    } finally {
      await first.stop();
    }

    // 停机期间子会话跑完（无事件送达）
    oc.messages.set(childId, [
      {
        id: "msg_offline",
        time: { created: Date.now() },
        type: "assistant",
        content: [{ type: "text", text: "pulse:done 完成，见 docs/offline.md" }],
      },
    ]);

    const second = await startDaemon(options);
    try {
      await waitFor(() => second.store.getBgTask(taskId)?.status === "completed");
      await waitFor(() => oc.prompts.filter((item) => item.sessionId === "ses_owner").length >= 1);
      const injected = oc.prompts.filter((item) => item.sessionId === "ses_owner").at(-1)!;
      expect(String(injected.body.text)).toContain("status=completed");
      expect(second.store.getBgReportByTask(taskId)?.deliveryState).toBe("accepted");
    } finally {
      await second.stop();
      oc.close();
    }
  });
});
