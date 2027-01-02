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

describe("mail 跨应用信箱", () => {
  test("未授权拒绝；投递后可拉取并标记已读", async () => {
    const home = tempDir("pulse-mail-route-");
    homes.push(home);
    const daemon = await startDaemon({ home, tickMs: 60_000, bg: { enabled: false } });
    try {
      const unauthorized = await fetch(`${daemon.baseUrl}/mail/pull?app=deveco`);
      expect(unauthorized.status).toBe(401);

      const sent = await fetch(`${daemon.baseUrl}/mail/send`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-pulse-token": daemon.token },
        body: JSON.stringify({ to: "deveco", from: "oc", text: "构建完成，请复核" }),
      });
      expect(sent.status).toBe(200);
      const sentBody = (await sent.json()) as { ok: boolean; mail: { id: string; toApp: string } };
      expect(sentBody.ok).toBe(true);
      expect(sentBody.mail.toApp).toBe("deveco");

      const peek = await fetch(`${daemon.baseUrl}/mail/pull?app=deveco&peek=1`, {
        headers: { "x-pulse-token": daemon.token },
      });
      const peekBody = (await peek.json()) as { count: number; mails: Array<{ body: string }> };
      expect(peekBody.count).toBe(1);
      expect(peekBody.mails[0]?.body).toContain("构建完成");

      const counts = await fetch(`${daemon.baseUrl}/mail/counts`, { headers: { "x-pulse-token": daemon.token } });
      const countsBody = (await counts.json()) as { counts: Array<{ app: string; unread: number }> };
      expect(countsBody.counts).toEqual([{ app: "deveco", unread: 1 }]);

      const pulled = await fetch(`${daemon.baseUrl}/mail/pull?app=deveco`, { headers: { "x-pulse-token": daemon.token } });
      expect(((await pulled.json()) as { count: number }).count).toBe(1);

      const after = await fetch(`${daemon.baseUrl}/mail/counts`, { headers: { "x-pulse-token": daemon.token } });
      const afterBody = (await after.json()) as { counts: Array<{ app: string; unread: number }> };
      expect(afterBody.counts).toEqual([{ app: "deveco", unread: 0 }]);
    } finally {
      await daemon.stop();
    }
  });

  test("非法目标返回 400；桌面派发只通知一次", async () => {
    const home = tempDir("pulse-mail-dispatch-");
    homes.push(home);
    const calls: string[] = [];
    const daemon = await startDaemon({
      home,
      tickMs: 60_000,
      bg: {
        enabled: false,
        notifyDesktop: async (title) => {
          calls.push(title);
          return true;
        },
      },
    });
    try {
      const bad = await fetch(`${daemon.baseUrl}/mail/send`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-pulse-token": daemon.token },
        body: JSON.stringify({ to: "Not Valid", text: "x" }),
      });
      expect(bad.status).toBe(400);

      await fetch(`${daemon.baseUrl}/mail/send`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-pulse-token": daemon.token },
        body: JSON.stringify({ to: "deveco", from: "oc", text: "第二条" }),
      });

      const first = await daemon.mail.dispatchOnce();
      expect(first).toBe(1);
      expect(calls.length).toBe(1);
      expect(calls[0]).toContain("oc");

      const second = await daemon.mail.dispatchOnce();
      expect(second).toBe(0);
      expect(calls.length).toBe(1);
    } finally {
      await daemon.stop();
    }
  });
});
