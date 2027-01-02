import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Store } from "@pulse/core";
import { Store as StoreClass } from "@pulse/core";
import { createBgRuntime } from "../src/bg.ts";
import { tempDir } from "../../core/test/helpers.ts";
import type { OcEvent, OcMessage, OcPromptInput, OcV2Client } from "@pulse/adapter-oc";
import { OcHttpError } from "@pulse/adapter-oc";

const dirs: string[] = [];
const runtimes: Array<{ stop: () => Promise<void> }> = [];
let clock = 1_000;

function openStore(): Store {
  const dir = tempDir("pulse-bg-runtime-");
  dirs.push(dir);
  return new StoreClass(join(dir, "pulse.db"), { now: () => clock });
}

afterEach(async () => {
  for (const handle of runtimes.splice(0)) await handle.stop();
});

afterAll(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      void 0;
    }
  }
});

interface FakeOc {
  sessions: Set<string>;
  messages: Map<string, OcMessage[]>;
  promptCalls: Array<{ sessionId: string; input: OcPromptInput }>;
  aborted: string[];
  deleted: string[];
  created: Array<{ title: string; parentID?: string }>;
  handler: ((event: OcEvent) => void) | null;
  nextId: number;
  failPromptStatus: number | null;
  promptAttempts: number;
  toasts: Array<{ message: string; variant?: string }>;
  capsOk: boolean;
  client: OcV2Client;
}

function fakeOc(): FakeOc {
  const fake = {
    sessions: new Set(["ses_owner"]),
    messages: new Map<string, OcMessage[]>(),
    promptCalls: [] as Array<{ sessionId: string; input: OcPromptInput }>,
    aborted: [] as string[],
    deleted: [] as string[],
    created: [] as Array<{ title: string; parentID?: string }>,
    handler: null as ((event: OcEvent) => void) | null,
    nextId: 1,
    failPromptStatus: null,
    promptAttempts: 0,
    toasts: [],
    capsOk: true,
  } as unknown as FakeOc;
  fake.client = {
    capabilities: async () => (fake.capsOk ? { ok: true } : { ok: false, reason: "handshake" }),
    showToast: async (input: { message: string; variant?: string }) => {
      fake.toasts.push({ message: input.message, variant: input.variant });
      return true;
    },
    createSession: async (input: { title: string; parentID?: string }) => {
      const id = `ses_child_${fake.nextId++}`;
      fake.sessions.add(id);
      fake.created.push({ title: input.title, parentID: input.parentID });
      return { id };
    },
    prompt: async (sessionId: string, input: OcPromptInput) => {
      fake.promptAttempts += 1;
      if (fake.failPromptStatus !== null) {
        throw new OcHttpError(fake.failPromptStatus, `oc prompt ${fake.failPromptStatus}`);
      }
      fake.promptCalls.push({ sessionId, input });
      return { messageId: `msg_${fake.nextId++}`, delivery: input.delivery ?? "steer" };
    },
    messages: async (sessionId: string) => fake.messages.get(sessionId) ?? [],
    lastAssistantText: async (sessionId: string) => {
      const list = (fake.messages.get(sessionId) ?? []).filter((item) => item.type === "assistant");
      const last = list[list.length - 1];
      return last ? { messageId: last.id, text: last.text ?? "" } : null;
    },
    getSession: async (sessionId: string) => (fake.sessions.has(sessionId) ? { id: sessionId } : null),
    deleteSession: async (sessionId: string) => {
      fake.deleted.push(sessionId);
    },
    abortSession: async (sessionId: string) => {
      fake.aborted.push(sessionId);
    },
    subscribe: async (handler: (event: OcEvent) => void, signal: AbortSignal) => {
      fake.handler = handler;
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
  } as unknown as OcV2Client;
  return fake;
}

async function runtime(store: Store, oc: FakeOc, overrides: Record<string, unknown> = {}) {
  const handle = createBgRuntime({
    store,
    log: () => {},
    now: () => clock,
    enabled: true,
    client: oc.client,
    silenceSec: 300,
    maxUnread: 10,
    quotaPerHour: 100,
    retryLimit: 5,
    notifyDesktop: async () => true,
    ...overrides,
  });
  runtimes.push(handle);
  await handle.start();
  return handle;
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

describe("bg runtime", () => {
  test("spawn 建子会话并注入 queue", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc);
    const result = await bg.spawn({ idempotencyKey: "k1", ownerSessionId: "ses_owner", prompt: "do it" });
    expect(result.duplicated).toBe(false);
    expect(oc.created[0]?.parentID).toBe("ses_owner");
    expect(oc.promptCalls[0]?.input.delivery).toBe("queue");
    expect(String(oc.promptCalls[0]?.input.text).startsWith("do it")).toBe(true);
    expect(String(oc.promptCalls[0]?.input.text)).toContain("[pulse:done]");
    expect(store.getBgTask(result.task.id)?.status).toBe("running");
  });

  test("session.error → failed 且带 error class", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc);
    const result = await bg.spawn({ idempotencyKey: "k2", ownerSessionId: "ses_owner", prompt: "do" });
    const child = store.getBgTask(result.task.id)!.childSessionId!;
    oc.handler?.({ type: "session.error", data: { sessionID: child, error: { name: "ProviderAuthError" } } });
    await flush();
    const task = store.getBgTask(result.task.id)!;
    expect(task.status).toBe("failed");
    expect(task.failureClass).toBe("ProviderAuthError");
  });

  test("single 模式：有标记 completed，无标记 unverified", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc);
    const a = await bg.spawn({ idempotencyKey: "k3", ownerSessionId: "ses_owner", prompt: "do" });
    const childA = store.getBgTask(a.task.id)!.childSessionId!;
    oc.messages.set(childA, [{ id: "msg_a1", type: "assistant", text: "[pulse:done] 完成，见 docs/a.md" }]);
    oc.handler?.({ type: "session.idle", created: 2_000, data: { sessionID: childA } });
    await flush();
    expect(store.getBgTask(a.task.id)?.status).toBe("completed");

    const b = await bg.spawn({ idempotencyKey: "k4", ownerSessionId: "ses_owner", prompt: "do" });
    const childB = store.getBgTask(b.task.id)!.childSessionId!;
    oc.messages.set(childB, [{ id: "msg_b1", type: "assistant", text: "我改了一些东西但没有声明完成" }]);
    oc.handler?.({ type: "session.idle", created: 2_100, data: { sessionID: childB } });
    await flush();
    expect(store.getBgTask(b.task.id)?.status).toBe("unverified");
    expect(store.getBgTask(b.task.id)?.failureClass).toBe("no-marker");
  });

  test("投递使用 queue + noReply=false，并置 accepted", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc);
    const result = await bg.spawn({ idempotencyKey: "k5", ownerSessionId: "ses_owner", prompt: "do" });
    const child = store.getBgTask(result.task.id)!.childSessionId!;
    oc.messages.set(child, [{ id: "msg_c1", type: "assistant", text: "[pulse:done] 好了" }]);
    oc.handler?.({ type: "session.idle", created: 2_000, data: { sessionID: child } });
    await flush();
    await bg.deliverOnce();
    const inject = oc.promptCalls.filter((call) => call.sessionId === "ses_owner");
    expect(inject).toHaveLength(1);
    expect(inject[0]?.input).toMatchObject({ noReply: false, delivery: "queue" });
    expect(inject[0]?.input.text).toContain("[bg-result");
    const report = store.getBgReportByTask(result.task.id)!;
    expect(report.deliveryState).toBe("accepted");
    expect(report.acceptedAt).toBe(1_000);
  });

  test("owner 不存在 → dead owner-lost 且不重试", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    oc.sessions.delete("ses_owner");
    const bg = await runtime(store, oc);
    const result = await bg.spawn({ idempotencyKey: "k6", ownerSessionId: "ses_owner", prompt: "do" });
    const child = store.getBgTask(result.task.id)!.childSessionId!;
    oc.messages.set(child, [{ id: "msg_d1", type: "assistant", text: "[pulse:done] x" }]);
    oc.handler?.({ type: "session.idle", created: 2_000, data: { sessionID: child } });
    await flush();
    await bg.deliverOnce();
    const report = store.getBgReportByTask(result.task.id)!;
    expect(report.deliveryState).toBe("dead");
    expect(report.deadReason).toBe("owner-lost");
  });

  test("投递返回 404 也按 owner-lost 处理（不写 deliver-exhausted）", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc);
    const result = await bg.spawn({ idempotencyKey: "k6b", ownerSessionId: "ses_owner", prompt: "do" });
    const child = store.getBgTask(result.task.id)!.childSessionId!;
    oc.messages.set(child, [{ id: "msg_d2", type: "assistant", text: "[pulse:done] x" }]);
    oc.handler?.({ type: "session.idle", created: 2_000, data: { sessionID: child } });
    await flush();
    oc.failPromptStatus = 404;
    await bg.deliverOnce();
    const report = store.getBgReportByTask(result.task.id)!;
    expect(report.deliveryState).toBe("dead");
    expect(report.deadReason).toBe("owner-lost");
  });

  test("并发 deliverOnce 只注入一次", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc);
    const result = await bg.spawn({ idempotencyKey: "k6c", ownerSessionId: "ses_owner", prompt: "do" });
    const child = store.getBgTask(result.task.id)!.childSessionId!;
    oc.messages.set(child, [{ id: "msg_d3", type: "assistant", text: "[pulse:done] x" }]);
    oc.handler?.({ type: "session.idle", created: 2_000, data: { sessionID: child } });
    await flush();
    await Promise.all([bg.deliverOnce(), bg.deliverOnce(), bg.deliverOnce()]);
    const injected = oc.promptCalls.filter((call) => call.sessionId === "ses_owner");
    expect(injected).toHaveLength(1);
  });

  test("补投使用 noReply=true 与重复标记；3 次后 dead", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc, { silenceSec: 10 });
    const result = await bg.spawn({ idempotencyKey: "k6d", ownerSessionId: "ses_owner", prompt: "do" });
    const child = store.getBgTask(result.task.id)!.childSessionId!;
    oc.messages.set(child, [{ id: "msg_d4", type: "assistant", text: "[pulse:done] x" }]);
    oc.handler?.({ type: "session.idle", created: 2_000, data: { sessionID: child } });
    await flush();
    await bg.deliverOnce();
    const firstInject = oc.promptCalls.find((call) => call.sessionId === "ses_owner")!;
    expect(firstInject.input.noReply).toBe(false);

    for (let round = 0; round < 3; round++) {
      clock += 11_000;
      await bg.tickOnce();
    }
    const nudges = oc.promptCalls.filter((call) => call.sessionId === "ses_owner" && call.input.noReply === true);
    expect(nudges.length).toBeGreaterThanOrEqual(1);
    expect(nudges[0]?.input.text).toContain("可能重复");
    clock += 11_000;
    await bg.tickOnce();
    const report = store.getBgReportByTask(result.task.id)!;
    expect(report.deliveryState).toBe("accepted");
    expect(report.lastError).toBe("nudge-exhausted");
    expect(store.listUnreadBgReports("ses_owner")).toHaveLength(1);
  });

  test("断线宽限：会话仍存在时不误杀", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc, { silenceSec: 10 });
    const result = await bg.spawn({ idempotencyKey: "k6e", ownerSessionId: "ses_owner", prompt: "do" });
    const child = store.getBgTask(result.task.id)!.childSessionId!;
    oc.messages.set(child, [{ id: "msg_d5", type: "assistant", text: "working" }]);
    store.kvSet("bg_host_state", "disconnected", 1_000);
    store.kvSet("bg_disconnected_at", "1000", 1_000);
    clock = 70_000;
    await bg.tickOnce();
    expect(store.getBgTask(result.task.id)?.status).toBe("running");
  });

  test("断线宽限：会话已消失时，宽限前不判死、宽限后才 orphaned", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc, { silenceSec: 10_000, disconnectGraceSec: 60 });
    const result = await bg.spawn({ idempotencyKey: "k6f", ownerSessionId: "ses_owner", prompt: "do" });
    const child = store.getBgTask(result.task.id)!.childSessionId!;
    oc.sessions.delete(child);
    store.kvSet("bg_host_state", "disconnected", 1_000);
    store.kvSet("bg_disconnected_at", "1000", 1_000);

    clock = 30_000;
    await bg.tickOnce();
    expect(store.getBgTask(result.task.id)?.status).toBe("running");

    clock = 70_000;
    await bg.tickOnce();
    expect(store.getBgTask(result.task.id)?.status).toBe("orphaned");
  });

  test("背压按 owner 未读计数（maxUnread=2，4 条只放行 2 条）", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc, { maxUnread: 2 });
    const spawned = [];
    for (let index = 0; index < 4; index++) {
      const item = await bg.spawn({
        idempotencyKey: `bp-${index}`,
        ownerSessionId: "ses_owner",
        prompt: `task ${index}`,
      });
      spawned.push(item);
    }
    for (const item of spawned) {
      const child = store.getBgTask(item.task.id)!.childSessionId!;
      oc.messages.set(child, [{ id: `msg_${item.task.id}`, type: "assistant", text: "[pulse:done] ok" }]);
      oc.handler?.({ type: "session.idle", created: 2_000, data: { sessionID: child } });
    }
    await flush();
    await bg.deliverOnce();
    const states = store.listBgReports().map((report) => report.deliveryState);
    expect(states.filter((state) => state === "accepted")).toHaveLength(2);
    expect(states.filter((state) => state === "deferred")).toHaveLength(2);
  });

  test("投递失败按退避重试，不立即死信", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc);
    const result = await bg.spawn({ idempotencyKey: "k6g", ownerSessionId: "ses_owner", prompt: "do" });
    const child = store.getBgTask(result.task.id)!.childSessionId!;
    oc.messages.set(child, [{ id: "msg_d6", type: "assistant", text: "[pulse:done] x" }]);
    oc.handler?.({ type: "session.idle", created: 2_000, data: { sessionID: child } });
    await flush();

    const ownerPrompts = (): number =>
      oc.promptCalls.filter((call) => call.sessionId === "ses_owner").length;
    const before = oc.promptAttempts;
    oc.failPromptStatus = 500;
    await bg.deliverOnce();
    const report = store.getBgReportByTask(result.task.id)!;
    expect(report.deliveryState).toBe("pending");
    expect(report.acceptAttempts).toBe(1);
    expect(report.nextAttemptAt).toBeGreaterThan(clock);
    expect(oc.promptAttempts - before).toBe(1);

    await bg.deliverOnce();
    expect(oc.promptAttempts - before).toBe(1);

    oc.failPromptStatus = null;
    clock = (report.nextAttemptAt ?? 0) + 1;
    await bg.deliverOnce();
    expect(ownerPrompts()).toBe(1);
    expect(store.getBgReportByTask(result.task.id)?.deliveryState).toBe("accepted");
  });

  test("超过 deadline → timeout 且 abort", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc);
    const result = await bg.spawn({ idempotencyKey: "k7", ownerSessionId: "ses_owner", prompt: "do", deadlineMin: 1 });
    const child = store.getBgTask(result.task.id)!.childSessionId!;
    clock = 1_000 + 61_000;
    await bg.tickOnce();
    expect(store.getBgTask(result.task.id)?.status).toBe("timeout");
    expect(oc.aborted).toContain(child);
  });

  test("背压：未读达上限转 deferred", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc, { maxUnread: 1 });
    const first = await bg.spawn({ idempotencyKey: "k8", ownerSessionId: "ses_owner", prompt: "a" });
    const second = await bg.spawn({ idempotencyKey: "k9", ownerSessionId: "ses_owner", prompt: "b" });
    for (const item of [first, second]) {
      const child = store.getBgTask(item.task.id)!.childSessionId!;
      oc.messages.set(child, [{ id: `msg_${item.task.id}`, type: "assistant", text: "[pulse:done] ok" }]);
      oc.handler?.({ type: "session.idle", created: 2_000, data: { sessionID: child } });
    }
    await flush();
    await bg.deliverOnce();
    const states = store
      .listBgReports()
      .map((report) => report.deliveryState)
      .sort();
    expect(states).toEqual(["accepted", "deferred"]);
  });

  test("静默且无输出 → failed no-output", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc, { silenceSec: 10 });
    const result = await bg.spawn({ idempotencyKey: "k10", ownerSessionId: "ses_owner", prompt: "do" });
    clock = 1_000 + 11_000;
    await bg.tickOnce();
    expect(store.getBgTask(result.task.id)?.status).toBe("failed");
    expect(store.getBgTask(result.task.id)?.failureClass).toBe("no-output");
  });

  test("degraded 后自动重探并可恢复；恢复时清理 delivering 并投递", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    let subscribeCalls = 0;
    const originalSubscribe = oc.client.subscribe.bind(oc.client);
    (oc.client as unknown as { subscribe: (h: (e: OcEvent) => void, s: AbortSignal) => Promise<void> }).subscribe = async (
      handler: (event: OcEvent) => void,
      signal: AbortSignal,
    ) => {
      subscribeCalls += 1;
      return originalSubscribe(handler, signal);
    };

    const handle = createBgRuntime({
      store,
      log: () => {},
      now: () => clock,
      enabled: true,
      service: null,
      resolveService: () => ({ url: "http://fake", password: "p" }),
      createClient: () => oc.client,
      silenceSec: 300,
      tickMs: 999_999,
      deliverMs: 999_999,
    });
    runtimes.push(handle);

    const task = store.insertBgTask({
      id: "bg_pending",
      idempotencyKey: "recover-1",
      ownerSessionId: "ses_owner",
      childSessionId: "ses_child_x",
      prompt: "do",
      cwd: null,
      agent: null,
      model: null,
      source: "tool",
      sourceRef: null,
      mode: "single",
      progressMode: "off",
      notifyMode: "toast",
      status: "running",
      failureClass: null,
      deadlineAt: clock + 600_000,
      createdAt: clock,
      startedAt: clock,
      finishedAt: clock,
      lastEventAt: clock,
      lastMessageId: "m1",
      progressCount: 0,
      progressAt: null,
      progressIndex: 0,
      lastSendHash: null,
      threadId: null,
      resultMode: "summary",
    }).task;
    store.finishBgTask({
      taskId: task.id,
      status: "completed",
      summary: "ok",
      at: clock,
      reportId: "bgr_pending",
      reportCreatedAt: clock,
      actor: "test",
    });
    store.claimBgReport("bgr_pending", clock);
    expect(store.getBgReportById("bgr_pending")?.deliveryState).toBe("delivering");

    await handle.start();
    expect(handle.capability).toBe("degraded");
    expect(store.getBgReportById("bgr_pending")?.deliveryState).toBe("pending");

    clock = 70_000;
    await handle.tickOnce();
    expect(handle.capability).toBe("ok");
    expect(subscribeCalls).toBe(1);
    expect(store.getBgReportById("bgr_pending")?.deliveryState).not.toBe("delivering");
  });

  test("spawn 失败时清理孤儿子会话，并返回可查的失败任务", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc);
    oc.failPromptStatus = 500;
    const result = await bg.spawn({ idempotencyKey: "k11", ownerSessionId: "ses_owner", prompt: "do" });
    expect(result.task.status).toBe("failed");
    expect(oc.deleted).toHaveLength(1);
    const report = store.listBgReports()[0];
    expect(report?.status).toBe("failed");
    expect(report?.failureClass).toBe("spawn-failed");
    expect(report?.summary).toContain("500");
  });

  test("背压计入库里已有的未读基值", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc, { maxUnread: 1 });
    const existing = await bg.spawn({ idempotencyKey: "base-1", ownerSessionId: "ses_owner", prompt: "a" });
    const child = store.getBgTask(existing.task.id)!.childSessionId!;
    oc.messages.set(child, [{ id: "msg_base", type: "assistant", text: "[pulse:done] a" }]);
    oc.handler?.({ type: "session.idle", created: 2_000, data: { sessionID: child } });
    await flush();
    await bg.deliverOnce();
    expect(store.listUnreadBgReports("ses_owner")).toHaveLength(1);

    const fresh = await bg.spawn({ idempotencyKey: "base-2", ownerSessionId: "ses_owner", prompt: "b" });
    const child2 = store.getBgTask(fresh.task.id)!.childSessionId!;
    oc.messages.set(child2, [{ id: "msg_base2", type: "assistant", text: "[pulse:done] b" }]);
    oc.handler?.({ type: "session.idle", created: 2_100, data: { sessionID: child2 } });
    await flush();
    await bg.deliverOnce();
    expect(store.getBgReportByTask(fresh.task.id)?.deliveryState).toBe("deferred");
  });

  test("重启对账：停机期间已完成并带标记的任务直接收敛 completed", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    oc.sessions.add("ses_child_done");
    oc.messages.set("ses_child_done", [{ id: "msg_done", type: "assistant", text: "pulse:done 完成，见 docs/x.md" }]);
    store.insertBgTask({
      id: "bg_offline",
      idempotencyKey: "offline-1",
      ownerSessionId: "ses_owner",
      childSessionId: "ses_child_done",
      prompt: "do",
      cwd: null,
      agent: null,
      model: null,
      source: "tool",
      sourceRef: null,
      mode: "single",
      progressMode: "off",
      notifyMode: "toast",
      status: "running",
      failureClass: null,
      deadlineAt: clock + 600_000,
      createdAt: clock,
      startedAt: clock,
      finishedAt: null,
      lastEventAt: clock,
      lastMessageId: null,
      progressCount: 0,
      progressAt: null,
      progressIndex: 0,
      lastSendHash: null,
      threadId: null,
      resultMode: "summary",
    });

    const handle = createBgRuntime({
      store,
      log: () => {},
      now: () => clock,
      enabled: true,
      client: oc.client,
      tickMs: 999_999,
      deliverMs: 999_999,
    });
    runtimes.push(handle);
    await handle.start();
    expect(store.getBgTask("bg_offline")?.status).toBe("completed");
    expect(store.getBgReportByTask("bg_offline")?.summary).toContain("完成");
  });

  test("进度心跳：按间隔推送、有上限、noReply=true", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc, { progressIntervalSec: 10, progressMax: 2 });
    const spawned = await bg.spawn({
      idempotencyKey: "prog-hb",
      ownerSessionId: "ses_owner",
      prompt: "do",
      progress: "heartbeat",
    });
    const before = () => oc.promptCalls.filter((call) => call.input.noReply === true).length;
    expect(before()).toBe(0);

    clock += 11_000;
    await bg.tickOnce();
    expect(before()).toBe(1);

    clock += 2_000;
    await bg.tickOnce();
    expect(before()).toBe(1);

    clock += 11_000;
    await bg.tickOnce();
    expect(before()).toBe(2);

    clock += 11_000;
    await bg.tickOnce();
    expect(before()).toBe(2);
    expect(store.getBgTask(spawned.task.id)?.progressCount).toBe(2);
  });

  test("进度自报：转发 [pulse:progress] 且不重复", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc, { progressIntervalSec: 999 });
    const spawned = await bg.spawn({
      idempotencyKey: "prog-report",
      ownerSessionId: "ses_owner",
      prompt: "do",
      progress: "report",
    });
    const child = store.getBgTask(spawned.task.id)!.childSessionId!;
    oc.messages.set(child, [
      {
        id: "msg_p1",
        type: "assistant",
        text: "做到一半\n[pulse:progress] 已改完 3 个文件\npulse:progress 准备跑测试",
      },
    ]);
    const progressCalls = () =>
      oc.promptCalls.filter((call) => call.input.noReply === true && String(call.input.text).includes("[bg-progress"));

    oc.handler?.({ type: "session.step.ended", created: 2_000, data: { sessionID: child, finish: "tool-calls" } });
    await flush();
    expect(progressCalls()).toHaveLength(2);
    expect(String(progressCalls()[0]?.input.text)).toContain("已改完 3 个文件");

    oc.handler?.({ type: "session.step.ended", created: 2_100, data: { sessionID: child, finish: "tool-calls" } });
    await flush();
    expect(progressCalls()).toHaveLength(2);
    expect(store.getBgTask(spawned.task.id)?.progressIndex).toBe(2);
  });
  test("终态通知：desktop / both / off 行为正确", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const desktop: string[] = [];
    const bg = await runtime(store, oc, {
      notifyDesktop: async (_title: string, message: string) => {
        desktop.push(message);
        return true;
      },
    });

    const spawnAndFinish = async (key: string, notify: "off" | "toast" | "desktop" | "both") => {
      const item = await bg.spawn({ idempotencyKey: key, ownerSessionId: "ses_owner", prompt: key, notify });
      const child = store.getBgTask(item.task.id)!.childSessionId!;
      oc.messages.set(child, [{ id: `m_${key}`, type: "assistant", text: "pulse:done 完成，见 docs/n.md" }]);
      oc.handler?.({ type: "session.idle", created: 2_000, data: { sessionID: child } });
      await flush();
      return item.task.id;
    };

    await spawnAndFinish("notify-off", "off");
    expect(desktop).toHaveLength(0);
    expect(oc.toasts).toHaveLength(0);

    await spawnAndFinish("notify-desktop", "desktop");
    expect(desktop).toHaveLength(1);
    expect(desktop[0]).toContain("completed");
    expect(oc.toasts).toHaveLength(0);

    await spawnAndFinish("notify-both", "both");
    expect(desktop).toHaveLength(2);
    expect(oc.toasts).toHaveLength(1);
    expect(oc.toasts[0]?.variant).toBe("success");
  });
  test("背压随消费自动释放", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc, { maxUnread: 1 });
    const first = await bg.spawn({ idempotencyKey: "rel-1", ownerSessionId: "ses_owner", prompt: "a" });
    const child1 = store.getBgTask(first.task.id)!.childSessionId!;
    oc.messages.set(child1, [{ id: "m1", type: "assistant", text: "pulse:done a" }]);
    oc.handler?.({ type: "session.idle", created: 2_000, data: { sessionID: child1 } });
    await flush();
    await bg.deliverOnce();
    expect(store.getBgReportByTask(first.task.id)?.deliveryState).toBe("accepted");

    // 第二件被背压
    const second = await bg.spawn({ idempotencyKey: "rel-2", ownerSessionId: "ses_owner", prompt: "b" });
    const child2 = store.getBgTask(second.task.id)!.childSessionId!;
    oc.messages.set(child2, [{ id: "m2", type: "assistant", text: "pulse:done b" }]);
    oc.handler?.({ type: "session.idle", created: 2_100, data: { sessionID: child2 } });
    await flush();
    await bg.deliverOnce();
    expect(store.getBgReportByTask(second.task.id)?.deliveryState).toBe("deferred");

    // 父会话消费第一条（产生 assistant 事件）→ 背压释放
    store.updateBgReport(store.getBgReportByTask(first.task.id)!.id, { deliveryState: "consumed", consumedAt: clock });
    await bg.deliverOnce();
    expect(store.getBgReportByTask(second.task.id)?.deliveryState).toBe("accepted");
  });

  test("补投按上次补投时间冷却，不会每个 tick 连发", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc, { silenceSec: 300 });
    const item = await bg.spawn({ idempotencyKey: "cool-1", ownerSessionId: "ses_owner", prompt: "a" });
    const child = store.getBgTask(item.task.id)!.childSessionId!;
    oc.messages.set(child, [{ id: "m1", type: "assistant", text: "pulse:done a" }]);
    oc.handler?.({ type: "session.idle", created: 2_000, data: { sessionID: child } });
    await flush();
    await bg.deliverOnce();
    const nudges = () => oc.promptCalls.filter((call) => call.input.noReply === true).length;

    clock = 1_000 + 301_000;
    await bg.tickOnce();
    expect(nudges()).toBe(1);

    clock += 15_000;
    await bg.tickOnce();
    expect(nudges()).toBe(1);

    clock += 300_000;
    await bg.tickOnce();
    expect(nudges()).toBe(2);
  });

  test("取消会 abort 子会话，且终态只通知一次", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const desktop: string[] = [];
    const bg = await runtime(store, oc, {
      notifyDesktop: async (_t: string, message: string) => {
        desktop.push(message);
        return true;
      },
    });
    const item = await bg.spawn({ idempotencyKey: "cancel-1", ownerSessionId: "ses_owner", prompt: "a", notify: "desktop" });
    const child = store.getBgTask(item.task.id)!.childSessionId!;
    const report = await bg.cancel(item.task.id);
    expect(report?.status).toBe("canceled");
    expect(oc.aborted).toContain(child);
    expect(desktop).toHaveLength(1);

    await bg.cancel(item.task.id);
    oc.handler?.({ type: "session.error", data: { sessionID: child, error: { name: "x" } } });
    await flush();
    expect(desktop).toHaveLength(1);
  });
  test("bg_send 向同一子会话追加一轮并重置 deadline", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc);
    const item = await bg.spawn({
      idempotencyKey: "send-1",
      ownerSessionId: "ses_owner",
      prompt: "batch 1",
      mode: "multi",
      deadlineMin: 30,
    });
    const child = store.getBgTask(item.task.id)!.childSessionId!;
    const before = store.getBgTask(item.task.id)!.deadlineAt;

    clock = 1_000 + 600_000;
    const updated = await bg.send({ taskId: item.task.id, prompt: "batch 2", deadlineMin: 60 });
    const sent = oc.promptCalls.filter((call) => call.sessionId === child).at(-1)!;
    expect(sent.input.text).toBe("batch 2");
    expect(sent.input.delivery).toBe("queue");
    expect(sent.input.noReply).toBe(false);
    expect(updated.deadlineAt).toBeGreaterThan(before);
    expect(store.listBgJournal(item.task.id).some((row) => row.checkpoint === "send")).toBe(true);
  });

  test("已终态任务不允许 bg_send", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc);
    const item = await bg.spawn({ idempotencyKey: "send-2", ownerSessionId: "ses_owner", prompt: "a" });
    const child = store.getBgTask(item.task.id)!.childSessionId!;
    oc.messages.set(child, [{ id: "m1", type: "assistant", text: "pulse:done a" }]);
    oc.handler?.({ type: "session.idle", created: 2_000, data: { sessionID: child } });
    await flush();
    await expect(bg.send({ taskId: item.task.id, prompt: "b" })).rejects.toThrow();
  });
  test("bg_send 幂等：同 prompt 不重复追加，换 key 才追加", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc);
    const item = await bg.spawn({ idempotencyKey: "send-dup", ownerSessionId: "ses_owner", prompt: "batch 1", mode: "multi" });
    const child = store.getBgTask(item.task.id)!.childSessionId!;
    const countChild = () => oc.promptCalls.filter((call) => call.sessionId === child).length;
    await bg.send({ taskId: item.task.id, prompt: "batch 2" });
    const afterFirst = countChild();
    await bg.send({ taskId: item.task.id, prompt: "batch 2" });
    expect(countChild()).toBe(afterFirst);
    await bg.send({ taskId: item.task.id, prompt: "batch 2", idempotencyKey: "forced-2" });
    expect(countChild()).toBe(afterFirst + 1);
  });

  test("事件触摸按 5s 节流，避免写放大", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc);
    const item = await bg.spawn({ idempotencyKey: "thr-1", ownerSessionId: "ses_owner", prompt: "a", mode: "multi" });
    const child = store.getBgTask(item.task.id)!.childSessionId!;

    clock = 6_000;
    oc.handler?.({ type: "session.tool.success", created: 6_000, data: { sessionID: child, assistantMessageID: "msg_a" } });
    expect(store.getBgTask(item.task.id)?.lastMessageId).toBe("msg_a");

    clock = 8_000;
    oc.handler?.({ type: "session.tool.success", created: 8_000, data: { sessionID: child, assistantMessageID: "msg_b" } });
    expect(store.getBgTask(item.task.id)?.lastMessageId).toBe("msg_a");

    clock = 12_000;
    oc.handler?.({ type: "session.tool.success", created: 12_000, data: { sessionID: child, assistantMessageID: "msg_b" } });
    expect(store.getBgTask(item.task.id)?.lastMessageId).toBe("msg_b");
  });
  test("bg_notify 投递到目标会话（queue、默认不唤醒）", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc);
    const result = await bg.notify({
      fromSessionId: "ses_worker",
      toSessionId: "ses_owner",
      message: "完成：改完 3 个文件 | 证据: docs/a.md",
    });
    expect(result.delivered).toBe(true);
    const call = oc.promptCalls.find((item) => item.sessionId === "ses_owner")!;
    expect(call.input.delivery).toBe("queue");
    expect(call.input.noReply).toBe(true);
    expect(String(call.input.text)).toContain("[bg-notify] from=ses_worker");
    expect(store.listBgNotices("ses_owner", 5)).toHaveLength(1);
  });

  test("bg_notify 目标不存在时不再重试", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc);
    const result = await bg.notify({
      fromSessionId: "ses_worker",
      toSessionId: "ses_missing",
      message: "hello",
    });
    expect(result.delivered).toBe(false);
    expect(store.listPendingBgNotices()).toHaveLength(0);
  });
  test("bg_attach watch：空闲即把最终回复回传给 owner", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    oc.sessions.add("ses_existing");
    const bg = await runtime(store, oc);
    const attached = await bg.attach({ childSessionId: "ses_existing", ownerSessionId: "ses_owner", title: "exec session" });
    const task = attached.task;
    expect(attached.duplicated).toBe(false);
    expect(task.mode).toBe("watch");
    expect(task.status).toBe("running");

    const again = await bg.attach({ childSessionId: "ses_existing", ownerSessionId: "ses_owner" });
    expect(again.duplicated).toBe(true);
    expect(again.task.id).toBe(task.id);

    oc.messages.set("ses_existing", [{ id: "m_done", type: "assistant", text: "全部改完，见 docs/a.md" }]);
    oc.handler?.({ type: "session.idle", created: 2_000, data: { sessionID: "ses_existing" } });
    await flush();
    expect(store.getBgTask(task.id)?.status).toBe("completed");
    const report = store.getBgReportByTask(task.id)!;
    expect(report.summary).toContain("全部改完");
    expect(report.artifacts).toContain("docs/a.md");
  });

  test("bg_list 返回紧凑盘点（不含结果内容）", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc);
    await bg.spawn({ idempotencyKey: "list-1", ownerSessionId: "ses_owner", prompt: "任务甲" });
    const rows = bg.list("ses_owner");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.title).toContain("任务甲");
    expect(JSON.stringify(rows[0])).not.toContain("summary");
  });
  test("payload 可按 offset/limit 分页读取", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    const bg = await runtime(store, oc);
    const item = await bg.spawn({ idempotencyKey: "page-1", ownerSessionId: "ses_owner", prompt: "do" });
    const child = store.getBgTask(item.task.id)!.childSessionId!;
    const body = "0123456789".repeat(500) + "\npulse:done 完成";
    oc.messages.set(child, [{ id: "m_page", type: "assistant", text: body }]);
    oc.handler?.({ type: "session.idle", created: 2_000, data: { sessionID: child } });
    await flush();
    const report = store.getBgReportByTask(item.task.id)!;
    expect(report.payloadId).toBeTruthy();
    const first = bg.payloadGet(report.payloadId!, { offset: 0, limit: 10 })!;
    expect(first.body).toHaveLength(10);
    expect(first.truncated).toBe(true);
    expect(first.total).toBe(body.length);
    const all = bg.payloadGet(report.payloadId!, { offset: 0, limit: body.length })!;
    expect(all.truncated).toBe(false);
  });
  test("degraded 与恢复各弹一次 toast，不重复刷屏", async () => {
    clock = 1_000;
    const store = openStore();
    const oc = fakeOc();
    oc.capsOk = false;
    const bg = await runtime(store, oc);
    expect(bg.capability).toBe("degraded");
    expect(oc.toasts).toHaveLength(1);
    expect(oc.toasts[0]?.variant).toBe("warning");

    clock = 70_000;
    await bg.tickOnce();
    expect(oc.toasts).toHaveLength(1);

    oc.capsOk = true;
    clock = 140_000;
    await bg.tickOnce();
    expect(bg.capability).toBe("ok");
    expect(oc.toasts).toHaveLength(2);
    expect(oc.toasts[1]?.variant).toBe("success");
  });
});
