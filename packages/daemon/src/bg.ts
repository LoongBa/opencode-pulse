import {
  BG_PROGRESS_MAX,
  BG_PAYLOAD_SLICE_MAX,
  BgService,
  bgId,
  ensureDoneMarker,
  hashKey,
  isTerminalBgStatus,
  listPayloadSections,
  parseDoneMarker,
  parseProgressMarkers,
  renderBgNotice,
  renderBgProgress,
  renderBgDigest,
  renderBgResult,
  slicePayloadEdges,
  slicePayloadSection,
  spawnPlatformNotify,
  extractDiffBlocks,
} from "@pulse/core";
import type { BgReport, BgTask, LogFn, Store } from "@pulse/core";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OcHttpError, OcV2Client, resolveOcService } from "@pulse/adapter-oc";
import type { OcEvent, OcService } from "@pulse/adapter-oc";

export type BgProjection = "summary" | "artifacts" | "diffstat" | "head" | "tail" | "section";

export interface BgPayloadGetOptions {
  offset?: number;
  limit?: number;
  section?: string;
  head?: number;
  tail?: number;
}

export interface BgPayloadGetResult {
  id: string;
  body: string;
  truncated: boolean;
  total: number;
  section?: string;
  sections: Array<{ name: string; level: number; size: number }>;
}

export interface BgResultView {
  taskId: string;
  reportId: string;
  status: string;
  failureClass: string | null;
  summary: string;
  artifacts: string[];
  payloadId: string | null;
  sourceMessageId: string | null;
  deliveryState: string;
  projection: BgProjection;
  body: string | null;
}

export interface BgRuntimeOptions {
  store: Store;
  log: LogFn;
  now?: () => number;
  service?: OcService | null;
  client?: OcV2Client;
  resolveService?: () => OcService | null;
  createClient?: (service: OcService) => OcV2Client;
  secrets?: string[];
  tickMs?: number;
  deliverMs?: number;
  silenceSec?: number;
  maxUnread?: number;
  quotaPerHour?: number;
  retryLimit?: number;
  progressIntervalSec?: number;
  progressMax?: number;
  notifyDesktop?: (title: string, message: string) => Promise<boolean>;
  circuitPer5Min?: number;
  disconnectGraceSec?: number;
  toast?: boolean;
  enabled?: boolean;
  dedupeWindowSec?: number;
  digestWindowSec?: number;
  injectBudgetPerHour?: number;
  artifactsDir?: string;
}

export interface BgRuntimeHandle {
  enabled: boolean;
  capability: "ok" | "degraded" | "disabled";
  start: () => Promise<void>;
  stop: () => Promise<void>;
  tickOnce: () => Promise<void>;
  deliverOnce: () => Promise<void>;
  spawn: (input: {
    idempotencyKey: string;
    ownerSessionId: string;
    prompt: string;
    cwd?: string | null;
    agent?: string | null;
    model?: string | null;
    mode?: "single" | "multi" | "watch";
    requireMarker?: boolean;
    notify?: "off" | "toast" | "desktop" | "both";
    progress?: "off" | "heartbeat" | "report" | "both";
    resultMode?: "summary" | "pointer";
    threadId?: string | null;
    deadlineMin?: number;
    source?: BgTask["source"];
    sourceRef?: string | null;
  }) => Promise<{ task: BgTask; duplicated: boolean }>;
  cancel: (taskId: string) => Promise<BgReport | null>;
  send: (input: { taskId: string; prompt: string; deadlineMin?: number; idempotencyKey?: string }) => Promise<BgTask>;
  attach: (input: {
    childSessionId: string;
    ownerSessionId: string;
    title?: string;
    mode?: "single" | "multi" | "watch";
    resultMode?: "summary" | "pointer";
    threadId?: string | null;
    deadlineMin?: number;
  }) => Promise<{ task: BgTask; duplicated: boolean }>;
  payloadList: (taskId: string) => Array<{ id: string; size: number; createdAt: number; messageId: string | null }>;
  payloadGet: (id: string, options?: BgPayloadGetOptions) => BgPayloadGetResult | null;
  resultView: (
    taskId: string,
    projection?: BgProjection,
    arg?: string | number,
  ) => BgResultView | null;
  payloadExtract: (id: string, kind?: "diff" | "head") => { path: string; bytes: number } | null;
  thread: (threadId: string) => Array<{
    task: BgTask;
    report: BgReport | null;
  }>;
  list: (ownerSessionId?: string) => Array<{
    id: string;
    status: string;
    ownerSessionId: string;
    childSessionId: string | null;
    title: string;
    updatedAt: number;
  }>;
  notify: (input: {
    fromSessionId: string | null;
    toSessionId: string;
    message: string;
    noReply?: boolean;
    wake?: "queue" | "none";
    taskId?: string;
  }) => Promise<{ id: string; delivered: boolean; duplicated: boolean }>;
  inbox: (sessionId: string) => BgReport[];
  readBy: (reportId: string, sessionId: string) => boolean;
}

const RELEVANT_EVENTS = new Set([
  "session.error",
  "session.status",
  "session.idle",
  "session.step.started",
  "session.step.ended",
  "session.tool.called",
  "session.tool.success",
]);

const NUDGE_PREFIX = "（补投，可能重复，可忽略）\n";
const MAX_ACCEPT_ATTEMPTS = 3;
const MAX_NUDGES = 3;

export function createBgRuntime(options: BgRuntimeOptions): BgRuntimeHandle {
  const now = options.now ?? (() => Date.now());
  const log = options.log;
  const store = options.store;
  const enabled = options.enabled ?? process.env.PULSE_BG_ENABLED === "1";
  const silenceSec = options.silenceSec ?? Number(process.env.PULSE_BG_SILENCE_SEC ?? "300");
  const maxUnread = options.maxUnread ?? Number(process.env.PULSE_BG_MAX_UNREAD ?? "10");
  const quotaPerHour = options.quotaPerHour ?? Number(process.env.PULSE_BG_QUOTA_HOUR ?? "30");
  const retryLimit = options.retryLimit ?? 5;
  const progressIntervalSec = options.progressIntervalSec ?? Number(process.env.PULSE_BG_PROGRESS_SEC ?? "300");
  const progressMax = options.progressMax ?? Number(process.env.PULSE_BG_PROGRESS_MAX ?? String(BG_PROGRESS_MAX));
  const notifyDesktop = options.notifyDesktop ?? ((title: string, message: string) => spawnPlatformNotify(title, message));
  const circuitPer5Min = options.circuitPer5Min ?? 20;
  const dedupeWindowSec = options.dedupeWindowSec ?? Number(process.env.PULSE_BG_DEDUPE_SEC ?? "600");
  const digestWindowSec = options.digestWindowSec ?? Number(process.env.PULSE_BG_DIGEST_SEC ?? "0");
  const injectBudgetPerHour = options.injectBudgetPerHour ?? Number(process.env.PULSE_BG_INJECT_BUDGET ?? "20000");
  const disconnectGraceSec = options.disconnectGraceSec ?? 60;
  const toastEnabled = options.toast ?? process.env.PULSE_BG_TOAST !== "0";
  let lastToastState: string | null = null;
  const tickMs = options.tickMs ?? 15_000;
  const retentionDays = Number(process.env.PULSE_BG_RETENTION_DAYS ?? "30");
  const deliverMs = options.deliverMs ?? 2_000;

  const service = options.service === undefined ? resolveOcService() : options.service;
  let client = options.client ?? (service ? new OcV2Client(service) : null);
  const bg = new BgService({ store, now, log, secrets: options.secrets });

  const childToTask = new Map<string, string>();
  const retryCounts = new Map<string, number>();
  const lastTouchAt = new Map<string, number>();
  const spawnInFlight = new Set<string>();
  let capability: "ok" | "degraded" | "disabled" = enabled && client ? "ok" : "disabled";
  let abort: AbortController | null = null;
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  let deliverTimer: ReturnType<typeof setInterval> | null = null;
  let ticking = false;
  let delivering = false;

  for (const task of bg.activeTasks()) {
    if (task.childSessionId) childToTask.set(task.childSessionId, task.id);
    lastTouchAt.set(task.id, task.lastEventAt ?? task.createdAt);
  }

  const notifyState = (    state: "degraded" | "recovered" | "disconnected",
    message: string,
    variant: "info" | "success" | "warning",
  ): void => {
    if (!toastEnabled || !client) return;
    if (lastToastState === state) return;
    lastToastState = state;
    if (typeof client.showToast !== "function") return;
    void client.showToast({ title: "OpenCode Pulse · bg", message, variant, duration: 5000 }).then((ok) => {
      if (!ok) log("debug", "bg.toast_unavailable", { state });
    });
  };

  const finish = (
    taskId: string,
    status: BgTask["status"],
    failureClass: string | null,
    text?: string,
    actor = "watchdog",
  ): BgReport | null => {
    const before = store.getBgTask(taskId);
    if (!before || isTerminalBgStatus(before.status)) return store.getBgReportByTask(taskId);
    const report = bg.finalize({ taskId, status, failureClass, text, actor, evidence: failureClass });
    const task = store.getBgTask(taskId);
    if (task?.childSessionId) childToTask.delete(task.childSessionId);
    retryCounts.delete(taskId);
    if (report) log("info", "bg.deliver_queued", { taskId, status });
    if (report && task) void notifyTerminal(task, report);
    return report;
  };

  const notifyTerminal = async (task: BgTask, report: BgReport): Promise<void> => {
    const mode = task.notifyMode;
    if (mode === "off") return;
    const variant = report.status === "completed" ? "success" : report.status === "unverified" ? "warning" : "error";
    const message = `${report.status}${report.failureClass ? ` (${report.failureClass})` : ""} · ${report.summary}`.slice(0, 180);
    if (mode === "desktop" || mode === "both") {
      try {
        const ok = await notifyDesktop("OpenCode Pulse · bg", message);
        if (!ok) log("debug", "bg.desktop_notify_unavailable", { taskId: task.id });
      } catch (error) {
        log("warn", "bg.desktop_notify_failed", { taskId: task.id, error: (error as Error).message });
      }
    }
    if ((mode === "toast" || mode === "both") && client && typeof client.showToast === "function") {
      const ok = await client.showToast({ title: "OpenCode Pulse · bg", message, variant, duration: 6000 });
      if (!ok) log("debug", "bg.toast_unavailable", { state: "terminal", taskId: task.id });
    }
  };

  const progressEnabled = (task: BgTask, kind: "heartbeat" | "report"): boolean => {
    if (task.progressMode === "both") return true;
    return task.progressMode === kind;
  };

  const sendProgress = async (task: BgTask, message: string, nextIndex: number): Promise<void> => {
    if (!client || capability !== "ok") return;
    if (task.progressCount >= progressMax) return;
    const at = now();
    const elapsedMin = Math.max(1, Math.round((at - (task.startedAt ?? task.createdAt)) / 60_000));
    try {
      await client.prompt(task.ownerSessionId, {
        text: renderBgProgress({
          taskId: task.id,
          childSessionId: task.childSessionId,
          message,
          elapsedMin,
        }),
        noReply: true,
        delivery: "queue",
      });
      store.bumpBgProgress(task.id, task.progressCount + 1, at, nextIndex);
      store.appendBgJournal({
        taskId: task.id,
        checkpoint: "progress",
        at,
        actor: "daemon",
        evidence: message.slice(0, 60),
      });
    } catch (error) {
      log("warn", "bg.progress_failed", { taskId: task.id, error: (error as Error).message });
    }
  };

  const forwardMarkers = async (taskId: string, sessionId: string): Promise<void> => {
    if (!client) return;
    const task = store.getBgTask(taskId);
    if (!task || !progressEnabled(task, "report")) return;
    try {
      const last = await client.lastAssistantText(sessionId);
      if (!last) return;
      const markers = parseProgressMarkers(last.text).slice(task.progressIndex);
      let index = task.progressIndex;
      let count = task.progressCount;
      for (const marker of markers) {
        if (count >= progressMax) break;
        index += 1;
        await sendProgress({ ...task, progressCount: count, progressIndex: index - 1 }, marker, index);
        count += 1;
      }
    } catch (error) {
      log("debug", "bg.progress_scan_failed", { taskId, error: (error as Error).message });
    }
  };

  const heartbeatProgress = async (at: number): Promise<void> => {
    for (const task of bg.activeTasks()) {
      if (!progressEnabled(task, "heartbeat")) continue;
      if (task.progressCount >= progressMax) continue;
      const last = task.progressAt ?? task.startedAt ?? task.createdAt;
      if (at - last < progressIntervalSec * 1000) continue;
      const elapsedMin = Math.max(1, Math.round((at - (task.startedAt ?? task.createdAt)) / 60_000));
      const message = `仍在运行（${elapsedMin} 分钟），最近事件 ${task.lastEventAt ? "正常" : "未知"}`;
      await sendProgress(task, message, task.progressIndex);
    }
  };

  const handleEvent = (event: OcEvent): void => {
    if (event.type !== "server.connected" && event.type !== "malformed" && !RELEVANT_EVENTS.has(event.type)) return;
    if (event.type === "malformed") {
      store.appendBgJournal({
        taskId: "system",
        checkpoint: "drift",
        at: now(),
        actor: "daemon",
        errorClass: "bad-payload",
      });
      return;
    }
    const data = (event.data ?? {}) as Record<string, unknown>;
    const sessionId = typeof data.sessionID === "string" ? data.sessionID : "";
    if (event.type === "server.connected") {
      store.kvSet("bg_host_state", "connected", now());
      return;
    }
    if (sessionId === "") return;
    const at = now();

    const childTaskId = childToTask.get(sessionId);
    if (childTaskId) {
      const task = store.getBgTask(childTaskId);
      if (task && !isTerminalBgStatus(task.status)) {
        const assistantId = typeof data.assistantMessageID === "string" ? data.assistantMessageID : null;
        const previousTouch = lastTouchAt.get(childTaskId) ?? 0;
        if (at - previousTouch >= 5_000) {
          lastTouchAt.set(childTaskId, at);
          bg.touch(childTaskId, at, assistantId);
        }
      }
      if (event.type === "session.error") {
        const errorType =
          typeof data.error === "object" && data.error !== null
            ? String(
                (data.error as Record<string, unknown>).name ?? (data.error as Record<string, unknown>).type ?? "error",
              )
            : "error";
        finish(childTaskId, "failed", errorType, undefined, "watchdog");
        return;
      }
      if (event.type === "session.status") {
        const status = data.status as { type?: string; next?: number } | undefined;
        if (status?.type === "retry") {
          if (typeof status.next === "number" && status.next - at > 5 * 60_000) {
            finish(childTaskId, "failed", "retry-exhausted", undefined, "watchdog");
            return;
          }
          const count = (retryCounts.get(childTaskId) ?? 0) + 1;
          retryCounts.set(childTaskId, count);
          if (count > retryLimit) finish(childTaskId, "failed", "retry-exhausted", undefined, "watchdog");
        }
        return;
      }
      if (event.type === "session.step.ended" || event.type === "session.idle") {
        void forwardMarkers(childTaskId, sessionId);
      }
      if (event.type === "session.idle" || (event.type === "session.step.ended" && data.finish === "stop")) {
        void concludeFromSession(childTaskId, sessionId);
      }
      return;
    }

    // 热路径：只有轮次级事件才需要检查父会话是否消费；其余事件直接丢弃，避免每次事件全表扫描
    if (event.type !== "session.step.ended" && event.type !== "session.idle" && event.type !== "session.step.started") {
      return;
    }

    for (const report of bg.acceptedButUnconsumed()) {
      if (report.parentSessionId !== sessionId) continue;
      const acceptedAt = report.acceptedAt ?? 0;
      if ((event.created ?? at) <= acceptedAt) continue;
      if (!event.type.startsWith("session.step") && event.type !== "session.idle") continue;
      store.updateBgReport(report.id, { deliveryState: "consumed", consumedAt: at });
      store.appendBgJournal({
        taskId: report.taskId,
        checkpoint: "consumed",
        at,
        actor: "daemon",
        evidence: sessionId,
      });
    }
  };

  const concludeFromSession = async (taskId: string, sessionId: string): Promise<void> => {
    if (!client) return;
    const task = store.getBgTask(taskId);
    if (!task || isTerminalBgStatus(task.status)) return;
    try {
      const last = await client.lastAssistantText(sessionId);
      if (!last) {
        finish(taskId, "failed", "no-output", undefined, "watchdog");
        return;
      }
      if (task.mode === "watch") {
        finish(taskId, "completed", null, last.text, "watch");
        return;
      }
      const done = parseDoneMarker(last.text);
      if (task.mode === "single") {
        finish(taskId, done !== null ? "completed" : "unverified", done !== null ? null : "no-marker", last.text, "daemon");
        return;
      }
      if (done !== null) finish(taskId, "completed", null, last.text, "daemon");
      else bg.touch(taskId, now(), last.messageId);
    } catch (error) {
      log("warn", "bg.conclude_error", { taskId, error: (error as Error).message });
    }
  };

  const connect = (): void => {
    if (abort) return;
    const activeClient = client;
    if (!activeClient) return;
    const controller = new AbortController();
    abort = controller;
    const run = async (): Promise<void> => {
      let backoff = 1000;
      try {
        while (!controller.signal.aborted) {
          try {
            await activeClient.subscribe(handleEvent, controller.signal);
            if (controller.signal.aborted) return;
            await new Promise((resolve) => setTimeout(resolve, Math.max(backoff, 1000)));
            backoff = 1000;
          } catch (error) {
            if (controller.signal.aborted) return;
            store.kvSet("bg_host_state", "disconnected", now());
            store.kvSet("bg_disconnected_at", String(now()), now());
            log("warn", "bg.sse_disconnected", { error: (error as Error).message });
            notifyState("disconnected", "与 OpenCode 的连接断开，正在重连", "warning");
            await new Promise((resolve) => setTimeout(resolve, backoff));
            backoff = Math.min(backoff * 2, 30_000);
          }
        }
      } finally {
        if (abort === controller) abort = null;
      }
    };
    void run();
  };

  const tryRecover = async (at: number): Promise<boolean> => {
    const resolved = options.resolveService ? options.resolveService() : resolveOcService();
    if (!resolved) return false;
    const lastProbe = Number(store.kvGet("bg_last_probe") ?? "0") || 0;
    if (at - lastProbe < 60_000) return false;
    store.kvSet("bg_last_probe", String(at), at);
    // OC 口令/端口可能已变：每次探测都按最新 service.json 重建客户端（显式注入的 client 保持不变）
    if (!options.client) {
      client = options.createClient ? options.createClient(resolved) : new OcV2Client(resolved);
    }
    if (!client) return false;
    const caps = await client.capabilities();
    if (!caps.ok) {
      log("debug", "bg.probe_failed", { reason: caps.reason });
      return false;
    }
    capability = "ok";
    store.kvSet("bg_host_capability", "ok", at);
    log("info", "bg.recovered", { baseUrl: caps.baseUrl });
    notifyState("recovered", "后台回传已恢复", "success");
    connect();
    await reconcile();
    return true;
  };

  const tick = async (): Promise<void> => {
    if (ticking) return;
    ticking = true;
    try {
      const at = now();
      if (capability === "degraded") await tryRecover(at);

      for (const task of bg.dueTasks(at)) {
        if (task.childSessionId && client && capability === "ok") {
          try {
            await client.abortSession(task.childSessionId);
          } catch (error) {
            log("debug", "bg.abort_failed", { taskId: task.id, error: (error as Error).message });
          }
        }
        finish(task.id, "timeout", "deadline", undefined, "watchdog");
      }

      if (capability !== "ok" || !client) return;

      const disconnectedAt = Number(store.kvGet("bg_disconnected_at") ?? "0") || 0;
      const hostState = store.kvGet("bg_host_state");
      if (hostState === "disconnected" && disconnectedAt > 0 && at - disconnectedAt >= disconnectGraceSec * 1000) {
        await reconcile();
      }

      for (const task of bg.silentTasks(at, silenceSec * 1000)) {
        if (spawnInFlight.has(task.id)) continue;
        if (task.status === "spawning") {
          if (at - task.createdAt >= 30_000) finish(task.id, "failed", "spawn-unconfirmed", undefined, "watchdog");
          continue;
        }
        if (!task.childSessionId) continue;
        const session = await client.getSession(task.childSessionId).catch((error: Error) => {
          log("debug", "bg.probe_session_error", { taskId: task.id, error: error.message });
          return undefined;
        });
        if (session === null) {
          finish(task.id, "orphaned", "session-lost", undefined, "watchdog");
          continue;
        }
        if (session === undefined) continue;
        const last = await client.lastAssistantText(task.childSessionId).catch((error: Error) => {
          log("debug", "bg.probe_message_error", { taskId: task.id, error: error.message });
          return null;
        });
        if (!last) {
          finish(task.id, "failed", "no-output", undefined, "watchdog");
          continue;
        }
        if (last.messageId === task.lastMessageId) {
          try {
            await client.abortSession(task.childSessionId);
          } catch (error) {
            log("debug", "bg.abort_failed", { taskId: task.id, error: (error as Error).message });
          }
          finish(task.id, "failed", "stalled", last.text, "watchdog");
          continue;
        }
        bg.touch(task.id, at, last.messageId);
      }

      await heartbeatProgress(at);
      await deliverNudges(at);
      await deliverPendingNotices();
      const lastPrune = Number(store.kvGet("bg_prune_at") ?? "0") || 0;
      if (at - lastPrune > 3_600_000) {
        const removed = store.pruneBg(at, retentionDays * 86_400_000);
        const prunedPayloads = store.pruneBgPayloads(at);
        if (prunedPayloads > 0) log("info", "bg.payload_pruned", { removed: prunedPayloads });
        if (removed > 0) log("info", "bg.pruned", { removed });
        store.kvSet("bg_prune_at", String(at), at);
      }
      store.kvSet("bg_tick_at", String(at), at);
    } finally {
      ticking = false;
    }
  };

  const deliverNudges = async (at: number): Promise<void> => {
    if (!client || capability !== "ok") return;
    for (const report of bg.acceptedButUnconsumed()) {
      if (report.acceptedAt === null) continue;
      const sinceNudge = report.lastNudgeAt ?? report.acceptedAt;
      if (at - sinceNudge < silenceSec * 1000) continue;
      if (report.consumeNudges >= MAX_NUDGES) {
        // 已成功投递过的结果不再转 dead：保留 accepted，仍可由 bg_inbox 取走
        if (report.lastError !== "nudge-exhausted") {
          store.updateBgReport(report.id, { lastError: "nudge-exhausted" });
          store.appendBgJournal({
            taskId: report.taskId,
            checkpoint: "delivery-failed",
            at,
            actor: "reconcile",
            errorClass: "nudge-exhausted",
          });
        }
        continue;
      }
      const owner = await client.getSession(report.parentSessionId).catch(() => undefined);
      if (owner === undefined) continue;
      if (owner === null) {
        store.updateBgReport(report.id, { deliveryState: "dead", deadReason: "owner-lost" });
        continue;
      }
      try {
        await client.prompt(report.parentSessionId, {
          text: `${NUDGE_PREFIX}${renderBgResult(report)}`,
          noReply: true,
          delivery: "queue",
        });
        store.updateBgReport(report.id, {
          consumeNudges: report.consumeNudges + 1,
          lastNudgeAt: at,
          lastError: "nudge",
        });
        store.appendBgJournal({
          taskId: report.taskId,
          checkpoint: "drift",
          at,
          actor: "reconcile",
          errorClass: "nudge",
        });
      } catch (error) {
        log("warn", "bg.nudge_failed", { reportId: report.id, error: (error as Error).message });
      }
    }
  };

  const deliverNotice = async (notice: {
    id: string;
    fromSessionId: string | null;
    toSessionId: string;
    message: string;
    noReply: boolean;
    attempts: number;
    taskId?: string | null;
  }): Promise<boolean> => {
    if (!client || capability !== "ok") return false;
    const target = await client.getSession(notice.toSessionId).catch((error: Error) => {
      log("debug", "bg.notice_probe_error", { id: notice.id, error: error.message });
      return undefined;
    });
    if (target === undefined) return false;
    if (target === null) {
      store.failBgNoticePermanently(notice.id, "target session not found");
      log("warn", "bg.notice_target_lost", { id: notice.id, to: notice.toSessionId });
      return false;
    }
    try {
      await client.prompt(notice.toSessionId, {
        text: renderBgNotice({ fromSessionId: notice.fromSessionId, message: notice.message, taskId: notice.taskId ?? null }),
        noReply: notice.noReply,
        delivery: "queue",
      });
      store.markBgNoticeDelivered(notice.id, now());
      return true;
    } catch (error) {
      store.markBgNoticeFailed(notice.id, (error as Error).message);
      log("warn", "bg.notice_failed", { id: notice.id, error: (error as Error).message });
      return false;
    }
  };

  const deliverPendingNotices = async (): Promise<void> => {
    if (!client || capability !== "ok") return;
    for (const notice of store.listPendingBgNotices()) {
      await deliverNotice(notice);
    }
  };

  const deliver = async (): Promise<void> => {
    if (!client || capability !== "ok" || delivering) return;
    delivering = true;
    const at = now();
    try {
      const reports = bg.pendingReports();
      const unreadByOwner = new Map<string, number>();
      const unreadOf = (owner: string): number => {
        const cached = unreadByOwner.get(owner);
        if (cached !== undefined) return cached;
        const base = store.countBgUnconsumed(owner);
        unreadByOwner.set(owner, base);
        return base;
      };
      if (digestWindowSec > 0) {
        const groups = new Map<string, BgReport[]>();
        for (const report of reports) {
          const list = groups.get(report.parentSessionId) ?? [];
          list.push(report);
          groups.set(report.parentSessionId, list);
        }
        for (const [owner, list] of groups) {
          const ready = list.filter((item) => at - item.createdAt >= digestWindowSec * 1000);
          if (ready.length < 2) continue;
          const ownerSession = await client.getSession(owner).catch((error: Error) => {
            log("debug", "bg.digest_probe_error", { owner, error: error.message });
            return undefined;
          });
          if (ownerSession === undefined) continue;
          if (ownerSession === null) {
            for (const item of ready) bg.deadLetter(item.id, "owner-lost");
            continue;
          }
          const claimed = ready.filter((item) => store.claimBgReport(item.id, at));
          if (claimed.length === 0) continue;
          try {
            const sent = await client.prompt(owner, {
              text: renderBgDigest(claimed),
              noReply: false,
              delivery: "queue",
            });
            for (const item of claimed) {
              store.updateBgReport(item.id, {
                deliveryState: "accepted",
                acceptRef: sent.messageId,
                acceptedAt: at,
                acceptAttempts: item.acceptAttempts + 1,
                nextAttemptAt: null,
                lastError: null,
              });
              store.appendBgJournal({
                taskId: item.taskId,
                checkpoint: "accepted",
                at,
                actor: "daemon",
                evidence: `digest:${claimed.length}`,
              });
            }
            log("info", "bg.digest_delivered", { owner, count: claimed.length });
          } catch (error) {
            for (const item of claimed) {
              store.updateBgReport(item.id, { deliveryState: "pending", nextAttemptAt: at + 5_000 }, { force: true });
            }
            log("warn", "bg.digest_failed", { owner, error: (error as Error).message });
          }
        }
      }
      for (const report of reports) {        const owner = report.parentSessionId;
        if (store.countBgReportsSince(owner, at - 5 * 60_000) > circuitPer5Min) {
          bg.deadLetter(report.id, "circuit-open");
          continue;
        }
        if (unreadOf(owner) >= maxUnread) {
          if (report.deliveryState !== "deferred") {
            store.updateBgReport(report.id, { deliveryState: "deferred" });
            store.appendBgJournal({
              taskId: report.taskId,
              checkpoint: "delivery-failed",
              at,
              actor: "daemon",
              errorClass: "backpressure",
            });
          }
          continue;
        }
        if (!store.claimBgReport(report.id, at)) continue;
        const ownerSession = await client.getSession(owner).catch((error: Error) => {
          log("debug", "bg.probe_owner_error", { reportId: report.id, error: error.message });
          return undefined;
        });
        if (ownerSession === undefined) {
          store.updateBgReport(report.id, { deliveryState: "pending", nextAttemptAt: at + 5_000 }, { force: true });
          continue;
        }
        if (ownerSession === null) {
          store.updateBgReport(report.id, { deliveryState: "dead", deadReason: "owner-lost" });
          store.appendBgJournal({
            taskId: report.taskId,
            checkpoint: "dead",
            at,
            actor: "daemon",
            errorClass: "owner-lost",
          });
          log("warn", "bg.owner_lost", { taskId: report.taskId });
          continue;
        }
        try {
          const task = store.getBgTask(report.taskId);
          const bucket = Math.floor(at / 3_600_000);
          const budgetKey = `bg_inject:${owner}:${bucket}`;
          const usedChars = Number(store.kvGet(budgetKey) ?? "0") || 0;
          const mode =
            task?.resultMode === "pointer" || usedChars >= injectBudgetPerHour ? ("pointer" as const) : ("summary" as const);
          const text = renderBgResult(report, mode);
          const result = await client.prompt(owner, {
            text,
            noReply: false,
            delivery: "queue",
          });
          store.kvSet(budgetKey, String(usedChars + text.length), at);
          store.updateBgReport(report.id, {
            deliveryState: "accepted",
            acceptRef: result.messageId,
            acceptedAt: at,
            acceptAttempts: report.acceptAttempts + 1,
            nextAttemptAt: null,
            lastError: null,
          });
          unreadByOwner.set(owner, unreadOf(owner) + 1);
          store.appendBgJournal({
            taskId: report.taskId,
            checkpoint: "accepted",
            at,
            actor: "daemon",
            evidence: result.messageId,
          });
        } catch (error) {
          const message = (error as Error).message.slice(0, 200);
          if (error instanceof OcHttpError && error.status === 404) {
            store.updateBgReport(report.id, { deliveryState: "dead", deadReason: "owner-lost" });
            store.appendBgJournal({
              taskId: report.taskId,
              checkpoint: "dead",
              at,
              actor: "daemon",
              errorClass: "owner-lost",
            });
            continue;
          }
          const attempts = report.acceptAttempts + 1;
          if (attempts >= MAX_ACCEPT_ATTEMPTS) {
            bg.deadLetter(report.id, "deliver-exhausted", message);
          } else {
            const backoff = Math.min(30_000 * 2 ** (attempts - 1), 300_000);
            store.retryBgReport(report.id, attempts, at + backoff, message);
            store.appendBgJournal({
              taskId: report.taskId,
              checkpoint: "delivery-failed",
              at,
              actor: "daemon",
              errorClass: "accepted",
            });
          }
        }
      }
    } finally {
      delivering = false;
    }
  };

  const reconcile = async (): Promise<void> => {
    if (!client || capability !== "ok") return;
    const at = now();
    let orphaned = 0;
    let alive = 0;
    for (const task of bg.activeTasks()) {
      if (!task.childSessionId) continue;
      const session = await client.getSession(task.childSessionId).catch((error: Error) => {
        log("debug", "bg.reconcile_probe_error", { taskId: task.id, error: error.message });
        return undefined;
      });
      if (session === undefined) continue;
      if (session === null) {
        finish(task.id, "orphaned", "session-lost", undefined, "reconcile");
        orphaned += 1;
      } else {
        const last = await client.lastAssistantText(task.childSessionId).catch((error: Error) => {
          log("debug", "bg.reconcile_message_error", { taskId: task.id, error: error.message });
          return null;
        });
        if (last && parseDoneMarker(last.text) !== null) {
          finish(task.id, "completed", null, last.text, "reconcile");
        } else {
          bg.touch(task.id, at, last?.messageId ?? null);
        }
        alive += 1;
      }
    }
    store.appendBgJournal({
      taskId: "system",
      checkpoint: "drift",
      at,
      actor: "reconcile",
      evidence: `alive=${alive};orphaned=${orphaned}`,
    });
    store.kvSet("bg_host_state", "connected", at);
    store.kvSet("bg_disconnected_at", "0", at);
  };

  return {
    enabled,
    get capability() {
      return capability;
    },
    attach: async (input: {
      childSessionId: string;
      ownerSessionId: string;
      title?: string;
      mode?: "single" | "multi" | "watch";
      deadlineMin?: number;
    }) => {
      if (!client || capability !== "ok") throw new Error("bg 降级：OC 服务不可用");
      const session = await client.getSession(input.childSessionId);
      if (!session) throw new Error("目标会话不存在");
      const result = bg.attach(input);
      if (!result.duplicated) {
        childToTask.set(input.childSessionId, result.task.id);
        lastTouchAt.set(result.task.id, now());
      }
      return { task: (store.getBgTask(result.task.id) ?? result.task) as BgTask, duplicated: result.duplicated };
    },
    payloadList: (taskId: string) => store.listBgPayloads(taskId),
    payloadGet: (id: string, options: BgPayloadGetOptions = {}) => {
      const payload = store.getBgPayload(id);
      if (!payload) return null;
      const sections = listPayloadSections(payload.body).map((item) => ({
        name: item.name,
        level: item.level,
        size: item.end - item.start,
      }));
      const limit = Math.max(1, options.limit ?? BG_PAYLOAD_SLICE_MAX);
      if (options.section) {
        const hit = slicePayloadSection(payload.body, options.section, limit);
        if (!hit) return { id: payload.id, body: "", truncated: false, total: 0, section: options.section, sections };
        return {
          id: payload.id,
          body: hit.body,
          truncated: hit.total > hit.body.length,
          total: hit.total,
          section: hit.section,
          sections,
        };
      }
      if (options.head || options.tail) {
        const mode = options.head ? "head" : "tail";
        const edge = slicePayloadEdges(payload.body, mode, options.head ?? options.tail ?? 40, limit);
        return { id: payload.id, body: edge.body, truncated: edge.truncated, total: edge.total, sections };
      }
      const start = Math.max(0, options.offset ?? 0);
      const end = Math.max(start, start + limit);
      return {
        id: payload.id,
        body: payload.body.slice(start, end),
        truncated: payload.body.length > end,
        total: payload.body.length,
        sections,
      };
    },
    payloadExtract: (id: string, kind: "diff" | "head" = "diff") => {
      const payload = store.getBgPayload(id);
      if (!payload) return null;
      const text = kind === "diff" ? extractDiffBlocks(payload.body) : slicePayloadEdges(payload.body, "head", 200).body;
      if (text.trim() === "") return null;
      const dir = join(options.artifactsDir ?? join(process.cwd(), "artifacts"), "bg");
      const file = join(dir, `${payload.id}.${kind === "diff" ? "diff" : "md"}`);
      try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(file, text, "utf8");
      } catch (error) {
        log("warn", "bg.payload_extract_failed", { id, error: (error as Error).message });
        return null;
      }
      log("info", "bg.payload_extracted", { id, path: file, bytes: text.length });
      return { path: file, bytes: text.length };
    },
    thread: (threadId: string) => {
      if (!threadId) return [];
      return store
        .listBgTasks({ threadId })
        .map((task) => ({ task, report: store.getBgReportByTask(task.id) }));
    },
    resultView: (taskId: string, projection: BgProjection = "summary", arg?: string | number): BgResultView | null => {
      const report = store.getBgReportByTask(taskId);
      if (!report) return null;
      const base: Omit<BgResultView, "body"> = {
        taskId: report.taskId,
        reportId: report.id,
        status: report.status,
        failureClass: report.failureClass,
        summary: report.summary,
        artifacts: report.artifacts,
        payloadId: report.payloadId,
        sourceMessageId: report.sourceMessageId,
        deliveryState: report.deliveryState,
        projection,
      };
      if (projection === "artifacts") return { ...base, body: null };
      const payload = report.payloadId ? store.getBgPayload(report.payloadId) : null;
      if (!payload) return { ...base, body: null };
      if (projection === "diffstat") {
        const lines = payload.body
          .split(/\r?\n/)
          .filter((line) => /^\s*\S+\s+\|\s+\d+/.test(line) || /\bfiles?\s+changed\b/.test(line));
        return { ...base, body: lines.length > 0 ? lines.slice(0, 60).join("\n") : null };
      }
      if (projection === "head" || projection === "tail") {
        const n = typeof arg === "number" ? arg : 40;
        return { ...base, body: slicePayloadEdges(payload.body, projection, n).body };
      }
      if (projection === "section") {
        const hit = slicePayloadSection(payload.body, typeof arg === "string" ? arg : "");
        return { ...base, body: hit ? hit.body : null };
      }
      return { ...base, body: slicePayloadEdges(payload.body, "head", 20).body };
    },
    list: (ownerSessionId?: string) =>
      store.listBgTasks(ownerSessionId ? { ownerSessionId } : {}).map((task) => ({
        id: task.id,
        status: task.status,
        ownerSessionId: task.ownerSessionId,
        childSessionId: task.childSessionId,
        title: task.prompt.replace(/\s+/g, " ").slice(0, 60),
        updatedAt: task.finishedAt ?? task.lastEventAt ?? task.createdAt,
      })),    notify: async (input) => {
      const at = now();
      if (dedupeWindowSec > 0) {
        const dup = store.findRecentBgNotice(input.toSessionId, input.message.slice(0, 400), at - dedupeWindowSec * 1000);
        if (dup) {
          log("debug", "bg.notice_duplicated", { id: dup, to: input.toSessionId });
          return { id: dup, delivered: true, duplicated: true };
        }
      }
      const id = bgId("bgn");
      const wake = input.wake === "none" ? "none" : "queue";
      store.insertBgNotice({
        id,
        fromSessionId: input.fromSessionId,
        toSessionId: input.toSessionId,
        message: input.message.slice(0, 400),
        noReply: input.noReply !== false,
        createdAt: at,
        wake,
      });
      if (wake === "none") {
        store.markBgNoticeDelivered(id, at);
        log("info", "bg.notice_inbox_only", { id, to: input.toSessionId });
        return { id, delivered: true, duplicated: false };
      }
      const delivered = await deliverNotice({
        id,
        fromSessionId: input.fromSessionId,
        toSessionId: input.toSessionId,
        message: input.message,
        noReply: input.noReply !== false,
        attempts: 0,
      });
      return { id, delivered, duplicated: false };
    },
    send: async (input: { taskId: string; prompt: string; deadlineMin?: number; idempotencyKey?: string }) => {
      const task = bg.canSend(input.taskId);
      if (!task) throw new Error("任务不存在、已终态或没有子会话，无法追加");
      const hash = hashKey([input.idempotencyKey ?? input.prompt]);
      if (task.lastSendHash === hash) return task;
      if (!client || capability !== "ok") throw new Error("bg 降级：OC 服务不可用");
      await client.prompt(task.childSessionId as string, {
        text: input.prompt,
        noReply: false,
        delivery: "queue",
      });
      bg.markSent(task.id, input.prompt, input.deadlineMin);
      return (store.getBgTask(task.id) ?? task) as BgTask;
    },
    cancel: async (taskId: string) => {
      const task = store.getBgTask(taskId);
      if (!task) return null;
      if (!isTerminalBgStatus(task.status) && task.childSessionId && client && capability === "ok") {
        await client.abortSession(task.childSessionId).catch((error: Error) => {
          log("warn", "bg.cancel_abort_failed", { taskId, error: error.message });
        });
      }
      return finish(taskId, "canceled", "canceled", undefined, "cli");
    },
    inbox: (sessionId: string) => bg.inbox(sessionId),
    readBy: (reportId: string, sessionId: string) => bg.readBy(reportId, sessionId),
    spawn: async (input) => {
      if (!enabled) throw new Error("bg 未启用：设置 PULSE_BG_ENABLED=1");
      if (!client || capability !== "ok") throw new Error("bg 降级：OC 服务不可用或尚未恢复");
      if (bg.quotaExceeded(input.ownerSessionId, quotaPerHour)) {
        throw new Error(`bg 配额超限：每小时最多 ${quotaPerHour} 个任务`);
      }
      const result = bg.spawn({ ...input, source: input.source ?? "tool", actor: "daemon" });
      if (result.duplicated) return result;
      spawnInFlight.add(result.task.id);
      let createdSessionId: string | null = null;
      try {
        const session = await client.createSession({
          title: `pulse-bg ${input.ownerSessionId.slice(-6)}`,
          parentID: input.ownerSessionId,
          directory: input.cwd ?? undefined,
        });
        createdSessionId = session.id;
        const attached = bg.attachChild(result.task.id, session.id);
        if (!attached) {
          await client.deleteSession(session.id).catch((error: Error) => {
            log("warn", "bg.orphan_cleanup_failed", { taskId: result.task.id, error: error.message });
          });
          return { task: store.getBgTask(result.task.id) ?? result.task, duplicated: false };
        }
        childToTask.set(session.id, result.task.id);
        lastTouchAt.set(result.task.id, now());
        await client.prompt(session.id, {
          text: input.requireMarker === false ? input.prompt : ensureDoneMarker(input.prompt),
          noReply: false,
          delivery: "queue",
          agent: input.agent ?? undefined,
          model: input.model ?? undefined,
        });
        return { task: store.getBgTask(result.task.id) ?? result.task, duplicated: false };
      } catch (error) {
        if (createdSessionId) {
          await client.deleteSession(createdSessionId).catch((cleanupError: Error) => {
            log("warn", "bg.spawn_cleanup_failed", { taskId: result.task.id, error: cleanupError.message });
          });
        }
        const message = (error as Error).message || "spawn failed";
        finish(result.task.id, "failed", "spawn-failed", message, "daemon");
        return { task: store.getBgTask(result.task.id) ?? result.task, duplicated: false };
      } finally {
        spawnInFlight.delete(result.task.id);
      }
    },
    start: async () => {
      if (!enabled) {
        capability = "disabled";
        return;
      }
      const reset = store.resetBgDeliveries();
      if (reset > 0) {
        store.appendBgJournal({
          taskId: "system",
          checkpoint: "drift",
          at: now(),
          actor: "reconcile",
          errorClass: "delivering-reset",
        });
      }
      if (!client) {
        capability = "degraded";
        log("warn", "bg.degraded", { reason: "oc service not resolved" });
        store.kvSet("bg_host_capability", "degraded", now());
        log("info", "bg.toast_skipped", { reason: "oc service not resolved (no client to toast)" });
        tickTimer = setInterval(() => void tick(), tickMs);
        deliverTimer = setInterval(() => void deliver(), deliverMs);
        return;
      }
      const caps = await client.capabilities();
      if (!caps.ok) {
        capability = "degraded";
        log("warn", "bg.degraded", { reason: caps.reason });
        store.kvSet("bg_host_capability", "degraded", now());
        notifyState("degraded", `后台回传不可用：${caps.reason ?? "OC 能力握手失败"}（每 60s 重探）`, "warning");
        tickTimer = setInterval(() => void tick(), tickMs);
        deliverTimer = setInterval(() => void deliver(), deliverMs);
        return;
      }
      capability = "ok";
      store.kvSet("bg_host_capability", "ok", now());
      await reconcile();
      connect();
      tickTimer = setInterval(() => void tick(), tickMs);
      deliverTimer = setInterval(() => void deliver(), deliverMs);
    },
    stop: async () => {
      abort?.abort();
      abort = null;
      if (tickTimer) clearInterval(tickTimer);
      if (deliverTimer) clearInterval(deliverTimer);
      tickTimer = null;
      deliverTimer = null;
    },
    tickOnce: tick,
    deliverOnce: deliver,
  };
}
