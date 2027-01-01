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
  return {
    capabilities: async () => ({ ok: true, baseUrl: "fake" }),
    createSession: async () => ({ id: `ses_child_${Math.random().toString(36).slice(2, 8)}` }),
    prompt: async () => ({ messageId: "msg_1", delivery: "queue" }),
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

describe("bg 控制面路由", () => {
  test("未带 token 拒绝；bg 未启用时 spawn 返回 503", async () => {
    const home = tempDir("pulse-bg-route-");
    homes.push(home);
    const daemon = await startDaemon({ home, tickMs: 60_000, bg: { enabled: false } });
    try {
      const unauthorized = await fetch(`${daemon.baseUrl}/bg/tasks`);
      expect(unauthorized.status).toBe(401);

      const spawn = await fetch(`${daemon.baseUrl}/bg/spawn`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-pulse-token": daemon.token },
        body: JSON.stringify({ ownerSessionId: "ses_x", prompt: "do" }),
      });
      expect(spawn.status).toBe(503);

      const tasks = await fetch(`${daemon.baseUrl}/bg/tasks`, { headers: { "x-pulse-token": daemon.token } });
      expect(tasks.status).toBe(200);
      const body = (await tasks.json()) as { ok: boolean; capability: string; tasks: unknown[] };
      expect(body.ok).toBe(true);
      expect(body.capability).toBe("disabled");
      expect(body.tasks).toEqual([]);

      const inbox = await fetch(`${daemon.baseUrl}/bg/inbox`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-pulse-token": daemon.token },
        body: JSON.stringify({ sessionId: "ses_x" }),
      });
      expect(inbox.status).toBe(200);

      const receipts = await fetch(`${daemon.baseUrl}/bg/receipts/bg_missing`, {
        headers: { "x-pulse-token": daemon.token },
      });
      expect(receipts.status).toBe(404);
    } finally {
      await daemon.stop();
    }
  });

  test("启用后 spawn 去重、send 校验 owner、receipts 可读", async () => {
    const home = tempDir("pulse-bg-route-ok-");
    homes.push(home);
    const daemon = await startDaemon({
      home,
      tickMs: 60_000,
      bg: { enabled: true, client: fakeClient() as never },
    });
    try {
      const headers = { "content-type": "application/json", "x-pulse-token": daemon.token };
      const first = await fetch(`${daemon.baseUrl}/bg/spawn`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ownerSessionId: "ses_owner", prompt: "do", idempotencyKey: "k1" }),
      });
      expect(first.status).toBe(200);
      const firstBody = (await first.json()) as { task: { id: string; status: string }; duplicated: boolean };
      expect(firstBody.duplicated).toBe(false);
      expect(firstBody.task.status).toBe("running");

      const second = await fetch(`${daemon.baseUrl}/bg/spawn`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ownerSessionId: "ses_owner", prompt: "do", idempotencyKey: "k1" }),
      });
      const secondBody = (await second.json()) as { task: { id: string }; duplicated: boolean };
      expect(secondBody.duplicated).toBe(true);
      expect(secondBody.task.id).toBe(firstBody.task.id);

      const taskId = firstBody.task.id;

      const wrongOwner = await fetch(`${daemon.baseUrl}/bg/${taskId}/send`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt: "next", ownerSessionId: "ses_other" }),
      });
      expect(wrongOwner.status).toBe(403);

      const sent = await fetch(`${daemon.baseUrl}/bg/${taskId}/send`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt: "next", ownerSessionId: "ses_owner" }),
      });
      expect(sent.status).toBe(200);

      const badNotify = await fetch(`${daemon.baseUrl}/bg/notify`, {
        method: "POST",
        headers,
        body: JSON.stringify({ toSessionId: "bad", message: "x" }),
      });
      expect(badNotify.status).toBe(400);

      const okNotify = await fetch(`${daemon.baseUrl}/bg/notify`, {
        method: "POST",
        headers,
        body: JSON.stringify({ toSessionId: "ses_owner", message: "done | docs/a.md", fromSessionId: "ses_worker" }),
      });
      expect(okNotify.status).toBe(200);
      const notifyBody = (await okNotify.json()) as { ok: boolean; delivered: boolean };
      expect(notifyBody.ok).toBe(true);
      expect(notifyBody.delivered).toBe(true);

      const list = await fetch(`${daemon.baseUrl}/bg/list?ownerSessionId=ses_owner`, { headers });
      expect(list.status).toBe(200);
      const listBody = (await list.json()) as { tasks: Array<{ id: string }> };
      expect(listBody.tasks.some((item) => item.id === taskId)).toBe(true);

      const attachBad = await fetch(`${daemon.baseUrl}/bg/attach`, {
        method: "POST",
        headers,
        body: JSON.stringify({ childSessionId: "bad" }),
      });
      expect(attachBad.status).toBe(400);

      const attachOk = await fetch(`${daemon.baseUrl}/bg/attach`, {
        method: "POST",
        headers,
        body: JSON.stringify({ childSessionId: "ses_exec", ownerSessionId: "ses_owner", title: "exec" }),
      });
      expect(attachOk.status).toBe(200);
      const attachBody = (await attachOk.json()) as {
        task: { id: string; mode: string; status: string };
        duplicated: boolean;
      };
      expect(attachBody.task.mode).toBe("watch");
      expect(attachBody.task.status).toBe("running");
      expect(attachBody.duplicated).toBe(false);

      const attachAgain = await fetch(`${daemon.baseUrl}/bg/attach`, {
        method: "POST",
        headers,
        body: JSON.stringify({ childSessionId: "ses_exec", ownerSessionId: "ses_owner" }),
      });
      const attachAgainBody = (await attachAgain.json()) as { task: { id: string }; duplicated: boolean };
      expect(attachAgainBody.duplicated).toBe(true);
      expect(attachAgainBody.task.id).toBe(attachBody.task.id);

      daemon.store.finishBgTask({
        taskId,
        status: "completed",
        summary: "done",
        at: Date.now(),
        reportId: "bgr_1",
        reportCreatedAt: Date.now(),
        actor: "test",
      });
      const readWrong = await fetch(`${daemon.baseUrl}/bg/inbox`, {
        method: "POST",
        headers,
        body: JSON.stringify({ sessionId: "ses_other", reportId: "bgr_1" }),
      });
      expect(readWrong.status).toBe(403);
      const readRight = await fetch(`${daemon.baseUrl}/bg/inbox`, {
        method: "POST",
        headers,
        body: JSON.stringify({ sessionId: "ses_owner", reportId: "bgr_1" }),
      });
      expect(readRight.status).toBe(200);
      const receiptsWrong = await fetch(`${daemon.baseUrl}/bg/receipts/${taskId}?sessionId=ses_other`, { headers });
      expect(receiptsWrong.status).toBe(403);
      const reports = await fetch(`${daemon.baseUrl}/bg/receipts/${taskId}?sessionId=ses_owner`, { headers });
      const receipt = (await reports.json()) as { report: { deliveryState: string; readerSessionId: string } };
      expect(receipt.report.deliveryState).toBe("read");
      expect(receipt.report.readerSessionId).toBe("ses_owner");
    } finally {
      await daemon.stop();
    }
  });

  test("A2A caller token 不能访问 /bg/*；同一 prompt 不同 owner 不撞键", async () => {
    const home = tempDir("pulse-bg-route-acl-");
    homes.push(home);
    const previous = process.env.PULSE_A2A_TOKENS;
    process.env.PULSE_A2A_TOKENS = "agent-a:tokA";
    const daemon = await startDaemon({
      home,
      tickMs: 60_000,
      bg: { enabled: true, client: fakeClient() as never },
    });
    try {
      const a2a = await fetch(`${daemon.baseUrl}/bg/tasks`, { headers: { "x-pulse-token": "tokA" } });
      expect(a2a.status).toBe(403);

      const headers = { "content-type": "application/json", "x-pulse-token": daemon.token };
      const one = (await (
        await fetch(`${daemon.baseUrl}/bg/spawn`, {
          method: "POST",
          headers,
          body: JSON.stringify({ ownerSessionId: "ses_a", prompt: "same prompt" }),
        })
      ).json()) as { task: { id: string; idempotencyKey: string } };
      const two = (await (
        await fetch(`${daemon.baseUrl}/bg/spawn`, {
          method: "POST",
          headers,
          body: JSON.stringify({ ownerSessionId: "ses_b", prompt: "same prompt" }),
        })
      ).json()) as { task: { id: string; idempotencyKey: string } };
      expect(two.task.id).not.toBe(one.task.id);
      expect(two.task.idempotencyKey).not.toBe(one.task.idempotencyKey);
    } finally {
      await daemon.stop();
      if (previous === undefined) delete process.env.PULSE_A2A_TOKENS;
      else process.env.PULSE_A2A_TOKENS = previous;
    }
  });
});
