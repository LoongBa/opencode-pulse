import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { startDaemon } from "../src/server.ts";
import { tempDir } from "../../core/test/helpers.ts";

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

function fakeClient() {
  const prompts: Array<{ sessionId: string; text: string }> = [];
  return {
    prompts,
    capabilities: async () => ({ ok: true, baseUrl: "fake" }),
    createSession: async () => ({ id: `ses_child_${Math.random().toString(36).slice(2, 8)}` }),
    prompt: async (sessionId: string, input: { text: string }) => {
      prompts.push({ sessionId, text: input.text });
      return { messageId: `msg_${prompts.length}`, delivery: "queue" };
    },
    messages: async () => [],
    lastAssistantText: async () => null,
    getSession: async (id: string) => ({ id }),
    deleteSession: async () => undefined,
    abortSession: async () => undefined,
    showToast: async () => true,
    subscribe: async (_handler: unknown, signal: AbortSignal) => {
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
  };
}

describe("v2.11.0 回传协议面", () => {
  test("bg_notify 同内容在窗口内合并；wake:none 只入 inbox 不唤醒", async () => {
    const home = tempDir("pulse-bg-proto-");
    homes.push(home);
    const client = fakeClient();
    const daemon = await startDaemon({ home, tickMs: 60_000, bg: { enabled: true, client: client as never } });
    try {
      const headers = { "content-type": "application/json", "x-pulse-token": daemon.token };
      const send = (body: Record<string, unknown>): Promise<Response> =>
        fetch(`${daemon.baseUrl}/bg/notify`, { method: "POST", headers, body: JSON.stringify(body) });

      const first = await send({ toSessionId: "ses_owner", message: "同一句话", fromSessionId: "ses_other" });
      expect(((await first.json()) as { duplicated: boolean }).duplicated).toBe(false);
      const second = await send({ toSessionId: "ses_owner", message: "同一句话", fromSessionId: "ses_other" });
      expect(((await second.json()) as { duplicated: boolean }).duplicated).toBe(true);

      const before = client.prompts.length;
      const silent = await send({ toSessionId: "ses_owner", message: "静默通知", wake: "none" });
      const silentBody = (await silent.json()) as { ok: boolean; delivered: boolean };
      expect(silentBody.ok).toBe(true);
      expect(client.prompts.length).toBe(before);

      const notices = await fetch(`${daemon.baseUrl}/bg/notices?sessionId=ses_owner`, { headers });
      const noticesBody = (await notices.json()) as { notices: Array<{ message: string }> };
      expect(noticesBody.notices.some((item) => item.message === "静默通知")).toBe(true);
    } finally {
      await daemon.stop();
    }
  });

  test("thread 端到端：同 threadId 的任务可一次拉全链", async () => {
    const home = tempDir("pulse-bg-thread-");
    homes.push(home);
    const daemon = await startDaemon({
      home,
      tickMs: 60_000,
      bg: { enabled: true, client: fakeClient() as never },
    });
    try {
      const headers = { "content-type": "application/json", "x-pulse-token": daemon.token };
      const spawn = async (body: Record<string, unknown>): Promise<string> => {
        const response = await fetch(`${daemon.baseUrl}/bg/spawn`, {
          method: "POST",
          headers,
          body: JSON.stringify({ ownerSessionId: "ses_owner", ...body }),
        });
        const parsed = (await response.json()) as { task: { id: string } };
        return parsed.task.id;
      };
      const root = await spawn({ prompt: "a", idempotencyKey: "th-1" });
      await spawn({ prompt: "b", idempotencyKey: "th-2", threadId: root });

      const thread = await fetch(`${daemon.baseUrl}/bg/thread/${root}`, { headers });
      const body = (await thread.json()) as { entries: Array<{ task: { id: string; threadId: string } }> };
      expect(body.entries.length).toBe(2);
      expect(body.entries.every((entry) => entry.task.threadId === root)).toBe(true);

      const spawnPointer = await fetch(`${daemon.baseUrl}/bg/spawn`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ownerSessionId: "ses_owner", prompt: "c", idempotencyKey: "th-3", resultMode: "pointer" }),
      });
      const pointerBody = (await spawnPointer.json()) as { task: { resultMode: string } };
      expect(pointerBody.task.resultMode).toBe("pointer");
    } finally {
      await daemon.stop();
    }
  });

  test("非法 projection 返回 400；payload extract 无内容返回 404", async () => {
    const home = tempDir("pulse-bg-view-");
    homes.push(home);
    const daemon = await startDaemon({ home, tickMs: 60_000, bg: { enabled: false } });
    try {
      const headers = { "x-pulse-token": daemon.token };
      const bad = await fetch(`${daemon.baseUrl}/bg/result/bg_x?projection=nope`, { headers });
      expect(bad.status).toBe(400);
      const missing = await fetch(`${daemon.baseUrl}/bg/payload/bgp_missing/extract`, { method: "POST", headers });
      expect(missing.status).toBe(404);
      const thread = await fetch(`${daemon.baseUrl}/bg/thread/bg_missing`, { headers });
      expect(((await thread.json()) as { entries: unknown[] }).entries).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });
});
