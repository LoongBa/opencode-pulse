import { createHash, timingSafeEqual } from "node:crypto";
import { buildAgentCard, handleA2A, handleA2aStream, runDueCallbacks } from "./a2a.ts";
import type { A2AContext } from "./a2a.ts";
import { createBgRuntime } from "./bg.ts";
import { createAppMail } from "./mail.ts";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  Scheduler,
  Store,
  computeNextDue,
  createGovernedNotifier,
  executeJob,
  isOverdue,
  dayStart,
  jobToYaml,
  maskSpecForDisplay,
  startFsPoller,
  pruneMissingJobs,
  syncExposures,
  collectDriverBinaries,
  DigestAggregator,
  redactDeep,
  applyEscalation,
  sendAckReminders,
  deliver as deliverPayload,
  DISPLAY_MASK,
  loadJobsFromDirs,
  redactKnown,
  buildBgIdempotencyKey,
  saveJobFile,
  shellRunner,
  builtinRunner,
  httpRunner,
  llmRunner,
} from "@pulse/core";
import type { EngineDeps, LlmBridge, LogFn, NotifyPayload, PulseJob, RunnerKind } from "@pulse/core";
import { buildDriverForJob, createDriverBridge, defaultExec } from "@pulse/drivers";

export interface DaemonOptions {
  home?: string;
  port?: number;
  hostname?: string;
  token?: string;
  log?: LogFn;
  now?: () => number;
  llm?: LlmBridge;
  tickMs?: number;
  fsPollMs?: number;
  a2aFetch?: typeof fetch;
  workdir?: () => string;
  tokenOverride?: string;
  bg?: {
    enabled?: boolean;
    client?: import("@pulse/adapter-oc").OcV2Client;
    service?: import("@pulse/adapter-oc").OcService | null;
    tickMs?: number;
    deliverMs?: number;
    silenceSec?: number;
    maxUnread?: number;
    quotaPerHour?: number;
    retryLimit?: number;
    progressIntervalSec?: number;
    progressMax?: number;
    circuitPer5Min?: number;
    notifyDesktop?: (title: string, message: string) => Promise<boolean>;
  };
}

export interface DaemonHandle {
  port: number;
  baseUrl: string;
  token: string;
  store: Store;
  stop: () => Promise<void>;
  tickOnce: () => Promise<void>;
  runDueCallbacksOnce: () => Promise<void>;
  bg?: {
    capability: () => string;
    tickOnce: () => Promise<void>;
    deliverOnce: () => Promise<void>;
    spawn: (input: Record<string, unknown>) => Promise<unknown>;
    cancel: (taskId: string) => unknown;
    inbox: (sessionId: string) => unknown;
    readBy: (reportId: string, sessionId: string) => boolean;
    send: (input: { taskId: string; prompt: string; deadlineMin?: number; idempotencyKey?: string }) => Promise<unknown>;
    attach: (input: {
      childSessionId: string;
      ownerSessionId: string;
      title?: string;
      mode?: "single" | "multi" | "watch";
      deadlineMin?: number;
    }) => Promise<{ task: unknown; duplicated: boolean }>;
    list: (ownerSessionId?: string) => Array<unknown>;
    payloadList: (taskId: string) => Array<unknown>;
    payloadGet: (
      id: string,
      options?: { offset?: number; limit?: number; section?: string; head?: number; tail?: number },
    ) => unknown;
    resultView: (taskId: string, projection?: string, arg?: string | number) => unknown;
    notify: (input: {
      fromSessionId: string | null;
      toSessionId: string;
      message: string;
      noReply?: boolean;
      wake?: "queue" | "none";
    }) => Promise<unknown>;
    thread: (threadId: string) => Array<{ task: unknown; report: unknown }>;
    payloadExtract: (id: string, kind?: "diff" | "head") => { path: string; bytes: number } | null;
  };
  mail: {
    send: (input: { to: string; body: string; from?: string | null }) =>
      | { ok: true; mail: unknown }
      | { ok: false; error: string };
    pull: (input: { app: string; limit?: number; peek?: boolean }) => Array<unknown>;
    counts: () => Array<{ app: string; unread: number }>;
    dispatchOnce: () => Promise<number>;
  };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function text(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}

export function loadOrCreateToken(home: string): string {
  const path = join(home, "token");
  if (existsSync(path)) {
    const value = readFileSync(path, "utf8").trim();
    if (value.length >= 16) return value;
  }
  const token = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
  mkdirSync(home, { recursive: true });
  writeFileSync(path, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  return token;
}

const DASHBOARD_CSS = "body{font-family:system-ui,sans-serif;margin:24px;color:#222}table{border-collapse:collapse;width:100%}th,td{border-bottom:1px solid #ddd;padding:6px 8px;text-align:left;font-size:13px}th{background:#f6f6f6}h1{font-size:18px}code{background:#f3f3f3;padding:1px 4px;border-radius:3px}";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderDashboard(jobs: PulseJob[], store: Store, heartbeatAt: number | null, now: number): string {
  const rows = jobs
    .map((job) => {
      const row = store.getJobRow(job.id);
      const status = row?.status ?? job.status;
      const next = row?.next_due_at ?? computeNextDue(job, now);
      const tokens = store.sumTokensSince(job.id, dayStart(now, job.trigger.timezone));
      return `<tr><td><code>${escapeHtml(job.id)}</code></td><td>${escapeHtml(job.trigger.kind)}</td><td>${escapeHtml(status)}</td><td>${next ? new Date(next).toISOString() : "-"}</td><td>${tokens}</td></tr>`;
    })
    .join("");
  const runRows = store
    .listRecentRuns(8)
    .map((run) => {
      const summary = escapeHtml(run.summary ?? "");
      return `<tr><td><code>${escapeHtml(run.id.slice(0, 8))}</code></td><td>${escapeHtml(run.jobId)}</td><td>${escapeHtml(run.status)}</td><td>${run.tokensIn + run.tokensOut}</td><td>${summary}</td></tr>`;
    })
    .join("");
  const pending = store.pendingAcks(now, 8);
  const ackRows = pending
    .map(
      (item) =>
        `<tr><td><code>${escapeHtml(item.jobId)}</code></td><td>${escapeHtml(item.severity)}</td><td>${new Date(item.createdAt).toISOString()}</td><td>${escapeHtml(item.summary ?? "")}</td></tr>`,
    )
    .join("");
  const age = heartbeatAt === null ? "无心跳" : `${Math.round((now - heartbeatAt) / 1000)}s 前`;
  const usage = store.usageByJob(dayStart(now));
  const usageRows = usage
    .map((item) => `<tr><td><code>${escapeHtml(item.key)}</code></td><td>${item.runs}</td><td>${item.tokensIn + item.tokensOut}</td></tr>`)
    .join("");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>OpenCode Pulse</title><style>${DASHBOARD_CSS}</style></head><body>
<h1>OpenCode Pulse · 只读面板</h1>
<p>心跳：${age} · 任务 ${jobs.length} 个 · 未 ACK ${pending.length} 条</p>
<h2>任务</h2>
<table><thead><tr><th>任务</th><th>模式</th><th>状态</th><th>下次执行</th><th>今日 Tokens</th></tr></thead><tbody>${rows}</tbody></table>
<h2>最近运行</h2>
<table><thead><tr><th>Run</th><th>任务</th><th>状态</th><th>Tokens</th><th>摘要</th></tr></thead><tbody>${runRows || "<tr><td colspan=\"5\">暂无</td></tr>"}</tbody></table>
<h2>未 ACK 告警</h2>
<table><thead><tr><th>任务</th><th>级别</th><th>时间</th><th>摘要</th></tr></thead><tbody>${ackRows || "<tr><td colspan=\"4\">暂无</td></tr>"}</tbody></table>
<h2>今日用量</h2>
<table><thead><tr><th>任务</th><th>运行</th><th>Tokens</th></tr></thead><tbody>${usageRows || "<tr><td colspan=\"3\">暂无</td></tr>"}</tbody></table>
</body></html>`;
}

export const DAEMON_VERSION = "2.11.0";

export async function startDaemon(options: DaemonOptions = {}): Promise<DaemonHandle> {
  const home = options.home ?? process.env.PULSE_HOME ?? join(homedir(), ".config", "opencode", "pulse");
  const jobsDir = join(home, "jobs");
  const now = options.now ?? (() => Date.now());
  const workdir = options.workdir ?? (() => process.cwd());
  const secrets = (process.env.PULSE_SECRETS ?? "").split(",").filter((item) => item.trim().length >= 4);
  const log: LogFn =
    options.log ??
    ((level, event, fields) => {
      process.stderr.write(`${new Date(now()).toISOString()} ${level} ${event}${fields ? ` ${redactKnown(JSON.stringify(fields), secrets)}` : ""}\n`);
    });
  const store = new Store(join(home, "pulse.db"), { now });
  const token = options.tokenOverride ?? options.token ?? loadOrCreateToken(home);
  const runners: Partial<Record<RunnerKind, typeof shellRunner>> = {
    shell: shellRunner,
    builtin: builtinRunner,
    http: httpRunner,
    llm: llmRunner,
  };
  const baseNotifier = createGovernedNotifier({ store, log, now, secrets });
  const digest = new DigestAggregator({ now, log, notify: baseNotifier });
  const notifier = async (payload: NotifyPayload, job: PulseJob): Promise<unknown> => {
    const escalation = applyEscalation(store, job, payload, now());
    if (escalation.suppress) {
      store.recordNotification({
        id: crypto.randomUUID(),
        jobId: job.id,
        runId: payload.runId,
        channel: job.delivery.channels.join(","),
        kind: "escalation_suppressed",
        fingerprint: payload.fingerprint,
        severity: payload.severity,
        createdAt: now(),
        suppressed: true,
        summary: payload.summary,
      });
      log("info", "notify.escalation_suppressed", { jobId: job.id, fingerprint: payload.fingerprint });
      return { suppressed: true };
    }
    if (escalation.escalated) {
      log("warn", "notify.escalated", { jobId: job.id, fingerprint: payload.fingerprint });
    }
    if (digest.add(escalation.payload, job)) return { buffered: true };
    return baseNotifier(escalation.payload, job);
  };
  const sendReminders = async (): Promise<void> => {
    const jobs = loadJobs();
    await sendAckReminders(jobs, {
      store,
      now,
      log,
      deliver: async (payload, job) => deliverPayload(job.delivery, payload, { log, secrets }),
      kvGet: (key) => store.kvGet(key),
      kvSet: (key, value) => store.kvSet(key, value, now()),
    });
  };
  const deps: EngineDeps = {
    now,
    store,
    runners,
    llm: options.llm,
    llmFor: (job) => {
      if (options.llm) return { bridge: options.llm };
      const selection = buildDriverForJob(job, defaultExec);
      if (selection.error || !selection.driver) return { error: selection.error ?? "driver 未解析" };
      return { bridge: createDriverBridge({ driver: selection.driver, log: (event, fields) => log("info", event, fields) }) };
    },
    log,
    notify: notifier,
    workdir,
    artifactsRoot: join(home, "artifacts"),
    env: process.env as Record<string, string>,
    secrets,
  };

  const bgRuntime = createBgRuntime({
    store,
    log,
    now,
    secrets,
    enabled: options.bg?.enabled ?? process.env.PULSE_BG_ENABLED === "1",
    client: options.bg?.client,
    service: options.bg?.service,
    tickMs: options.bg?.tickMs,
    deliverMs: options.bg?.deliverMs,
    silenceSec: options.bg?.silenceSec,
    maxUnread: options.bg?.maxUnread,
    quotaPerHour: options.bg?.quotaPerHour,
    retryLimit: options.bg?.retryLimit,
    progressIntervalSec: options.bg?.progressIntervalSec,
    progressMax: options.bg?.progressMax,
    circuitPer5Min: options.bg?.circuitPer5Min,
    notifyDesktop: options.bg?.notifyDesktop,
  });

  const appMail = createAppMail({
    store,
    log,
    now,
    secrets,
    notifyDesktop: options.bg?.notifyDesktop,
    notifySession: async (input) => {
      await bgRuntime.notify({
        fromSessionId: input.fromSessionId,
        toSessionId: input.toSessionId,
        message: input.message,
        noReply: true,
      });
      return { ok: true };
    },
    tickMs: options.bg?.tickMs,
  });

  const loadJobs = (): PulseJob[] => loadJobsFromDirs([join(workdir(), ".pulse", "jobs"), jobsDir]).jobs;
  const syncJobs = (jobs: PulseJob[]): void => {
    for (const job of jobs) store.upsertJob(job, jobToYaml(job), computeNextDue(job, now()), now());
    pruneMissingJobs(store, [join(workdir(), ".pulse", "jobs"), jobsDir], log);
    syncExposures(store, jobs, now());
  };
  const initialJobs = loadJobs();
  syncJobs(initialJobs);
  const reconciled = store.failStaleRuns(now() - 10 * 60_000, now());
  if (reconciled > 0) log("warn", "startup.reconciled", { runs: reconciled });
  const staleTasks = store.failStaleA2aTasks(now());
  if (staleTasks > 0) log("warn", "startup.a2a_reconciled", { tasks: staleTasks });

  const scheduler = new Scheduler({ store, deps, jobs: initialJobs, tickMs: options.tickMs ?? 30_000 });
  const a2aControllers = new Map<string, AbortController>();
  const a2aCallbackAbort = new AbortController();
  let boundPort: number = options.port ?? 0;
  const a2aTokenMap = new Map<string, string>();
  for (const entry of (process.env.PULSE_A2A_TOKENS ?? "").split(",")) {
    const separator = entry.indexOf(":");
    const name = separator > 0 ? entry.slice(0, separator).trim() : "";
    const secret = separator > 0 ? entry.slice(separator + 1).trim() : "";
    if (!name || !secret) {
      if (entry.trim()) log("warn", "a2a.token_entry_invalid", { reason: "name or secret missing" });
      continue;
    }
    if (name === "owner") {
      log("warn", "a2a.token_entry_invalid", { reason: "owner is reserved" });
      continue;
    }
    a2aTokenMap.set(createHash("sha256").update(secret).digest("hex"), name);
  }
  const a2aContext = (caller?: string): A2AContext => ({
    jobs: loadJobs,
    store,
    scheduler,
    now,
    log,
    controllers: a2aControllers,
    baseUrl: `http://${options.hostname ?? "127.0.0.1"}:${boundPort}`,
    fetchImpl: options.a2aFetch,
    caller,
    secrets,
    callbackSignal: a2aCallbackAbort.signal,
  });
  let inflightCallbacks: Promise<void> | null = null;
  const runDueCallbacksOnce = (): Promise<void> => {
    if (inflightCallbacks) return inflightCallbacks;
    const holder = "a2a-callbacks-" + process.pid;
    inflightCallbacks = (async () => {
      if (!store.acquireLease("a2a_callbacks", holder, 120, now())) return;
      try {
        await runDueCallbacks(a2aContext());
      } finally {
        store.releaseLease("a2a_callbacks", holder);
      }
    })().finally(() => {
      inflightCallbacks = null;
    });
    return inflightCallbacks;
  };
  const callbackTimer = setInterval(() => {
    void runDueCallbacksOnce().catch((error: unknown) => {
      log("warn", "a2a.callback_scan_error", { error: (error as Error).message });
    });
  }, 15_000);
  void runDueCallbacksOnce().catch((error: unknown) => {
    log("warn", "a2a.callback_scan_error", { error: (error as Error).message });
  });
  const watchers = new Map<string, { signature: string; close: () => void; degraded: boolean }>();

  const reconcileWatchers = (jobs: PulseJob[]): void => {
    const expected = new Map<string, { signature: string; root: string; pattern: string; job: PulseJob }>();
    for (const job of jobs) {
      if (job.trigger.kind !== "event" || job.trigger.event?.type !== "fs") continue;
      const root = job.trigger.event.path ?? workdir();
      const pattern = job.trigger.event.pattern ?? "**/*";
      expected.set(job.id, { signature: `${root}|${pattern}`, root, pattern, job });
    }
    for (const [jobId, entry] of watchers) {
      if (!expected.has(jobId)) {
        entry.close();
        watchers.delete(jobId);
      }
    }
    for (const [jobId, entry] of expected) {
      const current = watchers.get(jobId);
      if (current && current.signature === entry.signature) continue;
      if (current) current.close();
      try {
        const handle = startFsPoller({
          root: entry.root,
          pattern: entry.pattern,
          intervalMs: options.fsPollMs ?? 5000,
          onBatch: (paths) => {
            log("info", "event.fs", { jobId, paths: paths.slice(0, 5), count: paths.length });
            void scheduler.dispatchEvent(entry.job).catch((error: unknown) => {
              log("error", "event.fs_error", { jobId, error: (error as Error).message });
            });
          },
          onWarn: (message, detail) => log("warn", "event.fs_degraded", { jobId, message, ...detail }),
        });
        watchers.set(jobId, { signature: entry.signature, close: handle.close, degraded: handle.degraded });
        log("info", "event.watcher_registered", { jobId, root: entry.root, pattern: entry.pattern, degraded: handle.degraded });
      } catch (error) {
        log("error", "event.watcher_failed", { jobId, error: (error as Error).message });
      }
    }
  };

  const checkDeadMan = async (): Promise<void> => {
    const jobs = loadJobs();
    const pending = store.pendingAcks(now());
    for (const job of jobs) {
      if (!job.guard.expectRunWithin) continue;
      const runs = store.listRuns(job.id, 1);
      const last = runs[0] ?? null;
      if (!isOverdue(last ? last.startedAt : null, job.guard.expectRunWithin, now())) continue;
      if (pending.some((item) => item.jobId === job.id)) continue;
      const payload: NotifyPayload = {
        jobId: job.id,
        jobName: job.name,
        runId: last ? last.id : "",
        status: "missed" as NotifyPayload["status"],
        severity: "critical",
        summary: `${job.name}: 超过 expectRunWithin 未运行`,
        tokens: 0,
        durationMs: 0,
        fingerprint: `missed|${job.id}`,
      };
      await notifier(payload, job);
    }
  };

  const tickOnce = async (): Promise<void> => {
    const jobs = loadJobs();
    syncJobs(jobs);
    scheduler.setJobs(jobs);
    reconcileWatchers(jobs);
    const result = await scheduler.tick(now());
    store.kvSet("tick_at", String(now()), now());
    for (const item of result.skipped) {
      log(item.reason === "lease_held_by_other" ? "warn" : "info", "scheduler.skipped", item);
    }
    await checkDeadMan();
  };

  const heartbeat = setInterval(() => {
    store.kvSet("heartbeat_at", String(now()), now());
  }, 30_000);
  let inflightTick: Promise<void> | null = null;
  const runTick = async (): Promise<void> => {
    if (inflightTick) return inflightTick;
    inflightTick = (async () => {
      try {
        await tickOnce();
        await digest.flush();
        await sendReminders();
      } finally {
        inflightTick = null;
      }
    })();
    return inflightTick;
  };
  const ticker = setInterval(() => {
    void runTick().catch((error: unknown) => {
      log("error", "daemon.tick_error", { error: (error as Error).message });
    });
  }, options.tickMs ?? 30_000);
  store.kvSet("heartbeat_at", String(now()), now());
  void runTick().catch((error: unknown) => {
    log("error", "daemon.initial_tick_error", { error: (error as Error).message });
  });

  const tokenHash = createHash("sha256").update(token).digest();
  const matches = (candidate: string): boolean => {
    const candidateHash = createHash("sha256").update(candidate).digest();
    return candidateHash.length === tokenHash.length && timingSafeEqual(candidateHash, tokenHash);
  };
  const collectStatus = () => {
    const jobs = loadJobs();
    const heartbeatAt = Number(store.kvGet("heartbeat_at") ?? "0") || null;
    return {
      jobs,
      heartbeatAgeSec: heartbeatAt ? Math.round((now() - heartbeatAt) / 1000) : null,
      degradedWatchers: [...watchers.values()].filter((entry) => entry.degraded).length,
      stats: store.statsSnapshot(now()),
    };
  };

  const resolveCaller = (req: Request): string | null => {
    const direct = req.headers.get("x-pulse-token");
    const bearer = req.headers.get("authorization")?.startsWith("Bearer ")
      ? (req.headers.get("authorization") ?? "").slice(7)
      : null;
    for (const tokenValue of [direct, bearer]) {
      if (!tokenValue) continue;
      if (matches(tokenValue)) return "owner";
      const hashed = createHash("sha256").update(tokenValue).digest("hex");
      const caller = a2aTokenMap.get(hashed);
      if (caller) return caller;
    }
    return null;
  };
  const authorized = (req: Request): boolean => resolveCaller(req) !== null;

  const server = Bun.serve({
    port: options.port ?? 0,
    hostname: options.hostname ?? "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const pathname = url.pathname;
      if (pathname === "/health") {
        const heartbeatAt = Number(store.kvGet("heartbeat_at") ?? "0") || null;
        const tickAt = Number(store.kvGet("tick_at") ?? "0") || null;
        const portrait = {
          ok: true,
          version: DAEMON_VERSION,
          heartbeatAgeSec: heartbeatAt ? Math.round((now() - heartbeatAt) / 1000) : null,
          tickAgeSec: tickAt ? Math.round((now() - tickAt) / 1000) : null,
          jobs: loadJobs().length,
          bg: bgRuntime.capability,
        };
        return json(portrait);
      }
      const loopback = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(options.hostname ?? "127.0.0.1");
      if (pathname === "/.well-known/agent-card.json" && req.method === "GET") {
        if (!loopback && !authorized(req)) return json({ ok: false, error: "unauthorized" }, 401);
        return json(buildAgentCard(a2aContext()));
      }
      if (pathname.startsWith("/bg/") || pathname.startsWith("/mail/")) {
        const bgCaller = resolveCaller(req);
        if (!bgCaller) return json({ ok: false, error: "unauthorized" }, 401);
        if (bgCaller !== "owner") return json({ ok: false, error: "owner token required" }, 403);
      }
      if (!authorized(req)) return json({ ok: false, error: "unauthorized" }, 401);
      if (pathname === "/a2a" && req.method === "POST") {
        const body = await req.json().catch(() => null);
        const method = (body as { method?: string } | null)?.method;
        const caller = resolveCaller(req);
        if (!caller) return json({ ok: false, error: "unauthorized" }, 401);
        if (method === "message/stream") {
          return handleA2aStream(body, a2aContext(caller), req.signal);
        }
        const response = await handleA2A(body, a2aContext(caller));
        return json(response.payload, response.status);
      }
      if (pathname === "/" && req.method === "GET") {
        const heartbeatAt = Number(store.kvGet("heartbeat_at") ?? "0") || null;
        return new Response(renderDashboard(loadJobs(), store, heartbeatAt, now()), {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (pathname === "/status" && req.method === "GET") {
        const snapshot = collectStatus();
        return json({
          ok: true,
          heartbeatAgeSec: snapshot.heartbeatAgeSec,
          degradedWatchers: snapshot.degradedWatchers,
          summary: snapshot.stats,
          jobs: snapshot.jobs.map((job) => {
            const row = store.getJobRow(job.id);
            return {
              id: job.id,
              name: job.name,
              trigger: job.trigger.kind,
              status: row?.status ?? job.status,
              nextDueAt: row?.next_due_at ?? computeNextDue(job, now()),
              todayTokens: store.sumTokensSince(job.id, dayStart(now(), job.trigger.timezone)),
              consecutiveFailures: row?.consecutive_failures ?? 0,
              iteration: row?.iteration ?? 0,
            };
          }),
        });
      }
      if (pathname === "/jobs" && req.method === "GET") {
        return json({ ok: true, jobs: loadJobs().map((job) => maskSpecForDisplay(job)) });
      }
      if (pathname === "/jobs/validate" && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
        if (!body) return json({ ok: false, error: "invalid json" }, 400);
        const { validateJob, computeNextDue } = await import("@pulse/core");
        const result = validateJob(body);
        if (!result.ok || !result.job) return json({ ok: false, errors: result.errors }, 400);
        return json({
          ok: true,
          job: result.job,
          nextDueAt: computeNextDue(result.job, now()),
          summary: { id: result.job.id, trigger: result.job.trigger.kind, steps: result.job.pipeline.length },
        });
      }
      if (pathname === "/jobs" && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
        if (!body) return json({ ok: false, error: "invalid json" }, 400);
        if (JSON.stringify(body).includes(DISPLAY_MASK)) {
          return json({ ok: false, error: "body 含展示掩码，拒绝写回（掩码不得进入真相源）" }, 400);
        }
        const { validateJob } = await import("@pulse/core");
        const result = validateJob(body);
        if (!result.ok || !result.job) return json({ ok: false, errors: result.errors }, 400);
        if (existsSync(join(workdir(), ".pulse", "jobs", `${result.job.id}.yaml`))) {
          return json({ ok: false, error: "仓库 .pulse/jobs 中已有同 id 任务（文件优先，R1），请先删除或改名" }, 409);
        }
        saveJobFile(jobsDir, result.job);
        store.upsertJob(result.job, jobToYaml(result.job), computeNextDue(result.job, now()), now());
        return json({ ok: true, job: result.job });
      }
      const jobMatch = /^\/jobs\/([^/]+)$/.exec(pathname);
      if (jobMatch) {
        const id = decodeURIComponent(jobMatch[1] ?? "");
        const job = loadJobs().find((item) => item.id === id);
        if (!job) return json({ ok: false, error: "job not found" }, 404);
        if (req.method === "GET") return json({ ok: true, job: maskSpecForDisplay(job) });
        if (req.method === "DELETE") {
          const sourcePath = job.sourcePath ?? null;
          if (!sourcePath) {
            store.removeJob(id);
            return json({ ok: true, deleted: [], note: "no source file recorded" });
          }
          const normalizedSource = sourcePath.replace(/\\/g, "/");
          const inJobsDir = normalizedSource.startsWith(jobsDir.replace(/\\/g, "/") + "/");
          if (!inJobsDir) {
            return json({ ok: false, error: "该任务来自仓库 .pulse/jobs，须手工删除 YAML（R1：文件是真相源）" }, 409);
          }
          if (existsSync(sourcePath)) rmSync(sourcePath, { force: true });
          store.removeJob(id);
          store.deleteExposure(id);
          return json({ ok: true, deleted: [sourcePath] });
        }
      }
      const controlMatch = /^\/jobs\/([^/]+)\/control$/.exec(pathname);
      if (controlMatch && req.method === "POST") {
        const id = decodeURIComponent(controlMatch[1] ?? "");
        const body = (await req.json().catch(() => ({}))) as { action?: string; dryRun?: boolean };
        const job = loadJobs().find((item) => item.id === id);
        if (!job) return json({ ok: false, error: "job not found" }, 404);
        const action = body.action ?? "";
        if (action === "pause" || action === "stop") {
          store.updateJobState(id, { status: "paused", nextDueAt: null }, now());
          return json({ ok: true, status: "paused" });
        }
        if (action === "resume") {
          store.updateJobState(id, { status: "active", nextDueAt: computeNextDue(job, now()) }, now());
          return json({ ok: true, status: "active" });
        }
        if (action === "run" || action === "dry-run") {
          const outcome = await executeJob(job, deps, { dryRun: action === "dry-run", triggerKind: "manual" });
          return json({ ok: true, run: redactDeep(outcome, secrets) });
        }
        return json({ ok: false, error: `unknown action: ${action}` }, 400);
      }
      const runsMatch = /^\/jobs\/([^/]+)\/runs$/.exec(pathname);
      if (runsMatch && req.method === "GET") {
        const id = decodeURIComponent(runsMatch[1] ?? "");
        const rawLimit = Number(url.searchParams.get("limit") ?? "20");
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : 20;
        return json({ ok: true, runs: redactDeep(store.listRuns(id, limit), secrets) });
      }
      const runMatch = /^\/runs\/([^/]+)$/.exec(pathname);
      if (runMatch && req.method === "GET") {
        const id = decodeURIComponent(runMatch[1] ?? "");
        const run = store.getRun(id);
        if (!run) return json({ ok: false, error: "run not found" }, 404);
        return json({ ok: true, run: redactDeep(run, secrets), steps: redactDeep(store.listSteps(id), secrets) });
      }
      const retryMatch = /^\/runs\/([^/]+)\/retry$/.exec(pathname);
      if (retryMatch && req.method === "POST") {
        const runId = decodeURIComponent(retryMatch[1] ?? "");
        const run = store.getRun(runId);
        if (!run) return json({ ok: false, error: "run not found" }, 404);
        const job = loadJobs().find((item) => item.id === run.jobId);
        if (!job) return json({ ok: false, error: "job not found" }, 404);
        const body = (await req.json().catch(() => ({}))) as { from?: string; rerun?: boolean };
        const outcome = await executeJob(job, deps, {
          scheduledAt: run.startedAt,
          attemptNo: run.attemptNo + 1,
          parentRunId: run.id,
          resumeFromStep: body.rerun === true ? undefined : (body.from ?? run.resumeFromStep ?? undefined),
          triggerKind: run.triggerKind,
        });
        return json({ ok: true, run: redactDeep(outcome, secrets) });
      }
      if (pathname === "/usage" && req.method === "GET") {
        const by = url.searchParams.get("by") ?? "job";
        const days = Number(url.searchParams.get("days") ?? "7");
        const since = now() - (Number.isFinite(days) && days > 0 ? days : 7) * 86_400_000;
        const rows = by === "day" ? store.usageByDay(since) : store.usageByJob(since);
        return json({ ok: true, by, rows });
      }
      if (pathname === "/stats" && req.method === "GET") {
        const snapshot = collectStatus();
        return json({
          ok: true,
          ...snapshot.stats,
          heartbeatAgeSec: snapshot.heartbeatAgeSec,
          degradedWatchers: snapshot.degradedWatchers,
        });
      }
      if (pathname === "/notifications" && req.method === "GET") {
        return json({ ok: true, notifications: store.listNotifications(50) });
      }
      const ackMatch = /^\/notifications\/([^/]+)\/ack$/.exec(pathname);
      if (ackMatch && req.method === "POST") {
        const id = decodeURIComponent(ackMatch[1] ?? "");
        return json({ ok: store.ackNotification(id, now()) });
      }
      const eventMatch = /^\/events\/([^/]+)$/.exec(pathname);
      if (eventMatch && req.method === "POST") {
        const jobId = decodeURIComponent(eventMatch[1] ?? "");
        const job = loadJobs().find((item) => item.id === jobId);
        if (!job) return json({ ok: false, error: "job not found" }, 404);
        if (job.trigger.kind !== "event") {
          return json({ ok: false, error: "该任务不是 event 触发类型，拒绝外部事件驱动" }, 409);
        }
        const eventType = job.trigger.event?.type ?? "webhook";
        const rawSource = req.headers.get("x-pulse-event-source");
        const source = rawSource ?? eventType;
        if (eventType === "mcp" && rawSource !== "mcp") {
          return json({ ok: false, error: "该任务为 mcp 事件源，必须显式携带 x-pulse-event-source: mcp" }, 409);
        }
        if (eventType !== "mcp" && rawSource === "mcp") {
          return json({ ok: false, error: `该任务为 ${eventType} 事件源，不接受 mcp 触发` }, 409);
        }
        const outcome = await executeJob(job, deps, { triggerKind: "event" });
        return json({ ok: true, source, run: redactDeep(outcome, secrets) });
      }
      if (pathname === "/doctor" && req.method === "GET") {
        const loaded = loadJobsFromDirs([join(workdir(), ".pulse", "jobs"), jobsDir]);
        const heartbeatAt = Number(store.kvGet("heartbeat_at") ?? "0") || null;
        const pausedRows = loaded.jobs
          .map((job) => store.getJobRow(job.id))
          .filter((row): row is NonNullable<typeof row> => row !== null && row.status === "paused")
          .map((row) => ({ id: row.id, pausedReason: row.paused_reason }));
        const stale = store.listRecentRuns(50).filter((run) => run.status === "running").length;
        const missingDrivers: Array<{ id: string; bin: string }> = [];
        for (const job of loaded.jobs) {
          for (const bin of collectDriverBinaries(job)) {
            const found = Bun.which(bin) ?? (process.platform === "win32" ? (Bun.which(`${bin}.cmd`) ?? Bun.which(`${bin}.exe`)) : null);
            if (!found) missingDrivers.push({ id: job.id, bin });
          }
        }
        return json({
          ok: loaded.errors.length === 0,
          home,
          heartbeatAgeSec: heartbeatAt ? Math.round((now() - heartbeatAt) / 1000) : null,
          jobs: loaded.jobs.length,
          paused: pausedRows,
          staleRunning: stale,
          missingDrivers,
          errors: loaded.errors,
        });
      }
      if (pathname === "/bg/spawn" && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
        if (!body) return json({ ok: false, error: "invalid json" }, 400);
        const ownerSessionId = typeof body.ownerSessionId === "string" ? body.ownerSessionId : "";
        const prompt = typeof body.prompt === "string" ? body.prompt : "";
        if (!ownerSessionId || !prompt) return json({ ok: false, error: "ownerSessionId 与 prompt 必填" }, 400);
        const source =
          body.source === "schedule" || body.source === "loop" || body.source === "manual" || body.source === "tool"
            ? body.source
            : "cli";
        const cwd = typeof body.cwd === "string" ? body.cwd : null;
        const agent = typeof body.agent === "string" ? body.agent : null;
        const model = typeof body.model === "string" ? body.model : null;
        const idempotencyKey =
          typeof body.idempotencyKey === "string" && body.idempotencyKey !== ""
            ? body.idempotencyKey
            : buildBgIdempotencyKey(source, ownerSessionId, [prompt, cwd, agent, model]);
        try {
          const result = await bgRuntime.spawn({
            idempotencyKey,
            ownerSessionId,
            prompt,
            cwd,
            agent,
            model,
            mode: body.mode === "multi" ? "multi" : "single",
            resultMode: body.resultMode === "pointer" ? "pointer" : "summary",
            threadId: typeof body.threadId === "string" ? body.threadId : null,
            notify:
              body.notify === "off" || body.notify === "desktop" || body.notify === "both" ? body.notify : "toast",
            progress:
              body.progress === "heartbeat" || body.progress === "report" || body.progress === "both"
                ? body.progress
                : "off",
            deadlineMin: typeof body.deadlineMin === "number" ? body.deadlineMin : undefined,
            source,
            sourceRef: typeof body.sourceRef === "string" ? body.sourceRef : null,
            requireMarker: body.requireMarker !== false,
          });
          return json({ ok: true, task: result.task, duplicated: result.duplicated });
        } catch (error) {
          return json({ ok: false, error: (error as Error).message }, 503);
        }
      }
      const bgExtractMatch = /^\/bg\/payload\/([^/]+)\/extract$/.exec(pathname);
      if (bgExtractMatch && req.method === "POST") {
        const id = decodeURIComponent(bgExtractMatch[1] ?? "");
        const kind = url.searchParams.get("kind") === "head" ? "head" : "diff";
        const result = bgRuntime.payloadExtract(id, kind);
        if (!result) return json({ ok: false, error: "无可提取内容或写入失败" }, 404);
        return json({ ok: true, kind, ...result });
      }
      const bgThreadMatch = /^\/bg\/thread\/([^/]+)$/.exec(pathname);
      if (bgThreadMatch && req.method === "GET") {
        const threadId = decodeURIComponent(bgThreadMatch[1] ?? "");
        return json({ ok: true, threadId, entries: bgRuntime.thread(threadId) });
      }
      if (pathname === "/bg/notices" && req.method === "GET") {
        const sessionId = url.searchParams.get("sessionId") ?? "";
        if (!sessionId) return json({ ok: false, error: "sessionId 必填" }, 400);
        const limit = Number(url.searchParams.get("limit") ?? "20");
        return json({
          ok: true,
          notices: store.listBgNotices(sessionId, Number.isFinite(limit) ? limit : 20),
        });
      }
      if (pathname === "/mail/send" && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as { to?: string; text?: string; from?: string } | null;
        const to = typeof body?.to === "string" ? body.to : "";
        const text = typeof body?.text === "string" ? body.text : "";
        const result = appMail.send({ to, body: text, from: typeof body?.from === "string" ? body.from : null });
        if (!result.ok) return json({ ok: false, error: result.error }, 400);
        return json({ ok: true, mail: result.mail });
      }
      if (pathname === "/mail/pull" && req.method === "GET") {
        const app = url.searchParams.get("app") ?? "";
        if (!app) return json({ ok: false, error: "app 必填" }, 400);
        const limit = Number(url.searchParams.get("limit") ?? "20");
        const mails = appMail.pull({
          app,
          limit: Number.isFinite(limit) ? limit : 20,
          peek: url.searchParams.get("peek") === "1",
        });
        return json({ ok: true, count: mails.length, mails });
      }
      if (pathname === "/mail/counts" && req.method === "GET") {
        return json({ ok: true, counts: appMail.counts() });
      }
      const bgPayloadMatch = /^\/bg\/payload\/([^/]+)$/.exec(pathname);
      if (bgPayloadMatch && req.method === "GET") {
        const id = decodeURIComponent(bgPayloadMatch[1] ?? "");
        const num = (key: string): number | undefined => {
          const raw = url.searchParams.get(key);
          if (raw === null) return undefined;
          const value = Number(raw);
          return Number.isFinite(value) ? value : undefined;
        };
        const payload = bgRuntime.payloadGet(id, {
          offset: num("offset"),
          limit: num("limit"),
          section: url.searchParams.get("section") ?? undefined,
          head: num("head"),
          tail: num("tail"),
        });
        if (!payload) return json({ ok: false, error: "payload not found" }, 404);
        return json({ ok: true, ...(payload as unknown as Record<string, unknown>) });
      }
      const bgResultMatch = /^\/bg\/result\/([^/]+)$/.exec(pathname);
      if (bgResultMatch && req.method === "GET") {
        const taskId = decodeURIComponent(bgResultMatch[1] ?? "");
        const rawProjection = url.searchParams.get("projection") ?? "summary";
        const allowed = ["summary", "artifacts", "diffstat", "head", "tail", "section"];
        if (!allowed.includes(rawProjection)) {
          return json({ ok: false, error: `projection 仅支持 ${allowed.join("|")}` }, 400);
        }
        const argRaw = url.searchParams.get("arg");
        const arg = argRaw === null ? undefined : Number.isFinite(Number(argRaw)) ? Number(argRaw) : argRaw;
        const view = bgRuntime.resultView(taskId, rawProjection as "summary", arg);
        if (!view) return json({ ok: false, error: "任务没有终态报告" }, 404);
        return json({ ok: true, ...(view as unknown as Record<string, unknown>) });
      }
      if (pathname === "/bg/payloads" && req.method === "GET") {
        const taskId = url.searchParams.get("taskId") ?? "";
        if (!taskId) return json({ ok: false, error: "taskId 必填" }, 400);
        return json({ ok: true, payloads: bgRuntime.payloadList(taskId) });
      }      if (pathname === "/bg/health" && req.method === "GET") {
        return json({
          ok: true,
          version: DAEMON_VERSION,
          capability: bgRuntime.capability,
          lastTickAt: store.kvGet("bg_tick_at"),
          hostState: store.kvGet("bg_host_state"),
          running: store.listBgTasks({ statuses: ["spawning", "running"] }).length,
          pendingReports: store.listBgReports({ deliveryStates: ["pending", "deferred", "delivering"] }).length,
          deadReports: store.listBgReports({ deliveryStates: ["dead"] }).length,
          pendingNotices: store.listPendingBgNotices().length,
          injectBudgetUsed: (() => {
            const bucket = Math.floor(now() / 3_600_000);
            const row = store.kvGet(`bg_inject:${url.searchParams.get("ownerSessionId") ?? ""}:${bucket}`);
            return Number(row ?? "0") || 0;
          })(),
          injectBudgetPerHour: Number(process.env.PULSE_BG_INJECT_BUDGET ?? "20000"),
          mailUnread: appMail.counts(),
          digestWindowSec: Number(process.env.PULSE_BG_DIGEST_SEC ?? "0"),
        });
      }
      if (pathname === "/bg/list" && req.method === "GET") {
        const owner = url.searchParams.get("ownerSessionId") ?? undefined;
        return json({ ok: true, tasks: bgRuntime.list(owner) });
      }
      if (pathname === "/bg/attach" && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as
          | {
              childSessionId?: string;
              ownerSessionId?: string;
              title?: string;
              mode?: string;
              resultMode?: string;
              threadId?: string;
              deadlineMin?: number;
            }
          | null;
        const childSessionId = typeof body?.childSessionId === "string" ? body.childSessionId : "";
        const ownerSessionId = typeof body?.ownerSessionId === "string" ? body.ownerSessionId : "";
        if (!childSessionId.startsWith("ses_") || !ownerSessionId.startsWith("ses_")) {
          return json({ ok: false, error: "childSessionId 与 ownerSessionId 必填（ses_*）" }, 400);
        }
        try {
          const attached = await bgRuntime.attach({
            childSessionId,
            ownerSessionId,
            title: typeof body?.title === "string" ? body.title : undefined,
            mode: body?.mode === "multi" || body?.mode === "single" ? body.mode : "watch",
            resultMode: body?.resultMode === "pointer" ? "pointer" : "summary",
            threadId: typeof body?.threadId === "string" ? body.threadId : null,
            deadlineMin: typeof body?.deadlineMin === "number" ? body.deadlineMin : undefined,
          });
          return json({ ok: true, task: attached.task, duplicated: attached.duplicated });
        } catch (error) {
          return json({ ok: false, error: (error as Error).message }, 409);
        }
      }      if (pathname === "/bg/notify" && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as
          | {
              toSessionId?: string;
              message?: string;
              noReply?: boolean;
              wake?: string;
              fromSessionId?: string;
              taskId?: string;
            }
          | null;
        const toSessionId = typeof body?.toSessionId === "string" ? body.toSessionId : "";
        const message = typeof body?.message === "string" ? body.message : "";
        if (!toSessionId.startsWith("ses_") || message.trim() === "") {
          return json({ ok: false, error: "toSessionId(ses_*) 与 message 必填" }, 400);
        }
        const result = await bgRuntime.notify({
          fromSessionId: typeof body?.fromSessionId === "string" ? body.fromSessionId : null,
          toSessionId,
          message,
          noReply: body?.noReply !== false,
          wake: body?.wake === "none" ? "none" : "queue",
          taskId: typeof body?.taskId === "string" ? body.taskId : undefined,
        });
        return json({ ok: true, ...result });
      }      const bgCancelMatch = /^\/bg\/([^/]+)\/cancel$/.exec(pathname);
      if (bgCancelMatch && req.method === "POST") {
        const id = decodeURIComponent(bgCancelMatch[1] ?? "");
        const body = (await req.json().catch(() => null)) as { ownerSessionId?: string } | null;
        const task = store.getBgTask(id);
        if (!task) return json({ ok: false, error: "task not found" }, 404);
        if (body?.ownerSessionId && body.ownerSessionId !== task.ownerSessionId) {
          return json({ ok: false, error: "owner mismatch" }, 403);
        }
        const report = await bgRuntime.cancel(id);
        if (!report) return json({ ok: false, error: "task not found" }, 404);
        return json({ ok: true, report });
      }
      const bgSendMatch = /^\/bg\/([^/]+)\/send$/.exec(pathname);
      if (bgSendMatch && req.method === "POST") {
        const id = decodeURIComponent(bgSendMatch[1] ?? "");
        const body = (await req.json().catch(() => null)) as
          | { prompt?: string; deadlineMin?: number; ownerSessionId?: string; idempotencyKey?: string }
          | null;
        const prompt = typeof body?.prompt === "string" ? body.prompt : "";
        if (!prompt) return json({ ok: false, error: "prompt 必填" }, 400);
        const task = store.getBgTask(id);
        if (!task) return json({ ok: false, error: "task not found" }, 404);
        if (body?.ownerSessionId && body.ownerSessionId !== task.ownerSessionId) {
          return json({ ok: false, error: "owner mismatch" }, 403);
        }
        try {
          const updated = await bgRuntime.send({
            taskId: id,
            prompt,
            deadlineMin: typeof body?.deadlineMin === "number" ? body.deadlineMin : undefined,
            idempotencyKey: typeof body?.idempotencyKey === "string" ? body.idempotencyKey : undefined,
          });
          return json({ ok: true, task: updated });
        } catch (error) {
          return json({ ok: false, error: (error as Error).message }, 409);
        }
      }
      if (pathname === "/bg/tasks" && req.method === "GET") {
        const ownerSessionId = url.searchParams.get("ownerSessionId") ?? undefined;
        const statusParam = url.searchParams.get("status");
        const statuses = statusParam
          ? statusParam.split(",").filter((item): item is "spawning" | "running" | "completed" | "unverified" | "failed" | "timeout" | "canceled" | "orphaned" =>
              ["spawning", "running", "completed", "unverified", "failed", "timeout", "canceled", "orphaned"].includes(item),
            )
          : undefined;
        return json({ ok: true, capability: bgRuntime.capability, tasks: store.listBgTasks({ ownerSessionId, statuses }) });
      }
      if (pathname === "/bg/inbox" && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as { sessionId?: string; reportId?: string } | null;
        const sessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
        if (!sessionId) return json({ ok: false, error: "sessionId 必填" }, 400);
        if (typeof body?.reportId === "string" && body.reportId !== "") {
          if (!store.getBgReportById(body.reportId)) return json({ ok: false, error: "report not found" }, 404);
          const ok = bgRuntime.readBy(body.reportId, sessionId);
          return json({ ok, reports: [] }, ok ? 200 : 403);
        }
        return json({ ok: true, reports: bgRuntime.inbox(sessionId) });
      }
      const bgReceiptsMatch = /^\/bg\/receipts\/([^/]+)$/.exec(pathname);
      if (bgReceiptsMatch && req.method === "GET") {
        const id = decodeURIComponent(bgReceiptsMatch[1] ?? "");
        const task = store.getBgTask(id);
        if (!task) return json({ ok: false, error: "task not found" }, 404);
        const viewer = url.searchParams.get("sessionId");
        if (viewer && viewer !== task.ownerSessionId) {
          return json({ ok: false, error: "owner mismatch" }, 403);
        }
        return json({ ok: true, task, report: store.getBgReportByTask(id), journal: store.listBgJournal(id) });
      }
      return text("not found", 404);
    },
  });

  boundPort = server.port ?? boundPort;
  await bgRuntime.start();
  appMail.start();
  return {
    port: server.port ?? 0,
    baseUrl: `http://${options.hostname ?? "127.0.0.1"}:${server.port}`,
    token,
    store,
    tickOnce,
    runDueCallbacksOnce,
    bg: {
      capability: () => bgRuntime.capability,
      tickOnce: () => bgRuntime.tickOnce(),
      deliverOnce: () => bgRuntime.deliverOnce(),
      spawn: async (input) => bgRuntime.spawn(input as Parameters<typeof bgRuntime.spawn>[0]),
      cancel: (taskId: string) => bgRuntime.cancel(taskId),
      inbox: (sessionId: string) => bgRuntime.inbox(sessionId),
      readBy: (reportId: string, sessionId: string) => bgRuntime.readBy(reportId, sessionId),
      send: (input: { taskId: string; prompt: string; deadlineMin?: number; idempotencyKey?: string }) =>
        bgRuntime.send(input),
      attach: (input: {
        childSessionId: string;
        ownerSessionId: string;
        title?: string;
        mode?: "single" | "multi" | "watch";
        deadlineMin?: number;
      }) => bgRuntime.attach(input),
      list: (ownerSessionId?: string) => bgRuntime.list(ownerSessionId),
      payloadList: (taskId: string) => bgRuntime.payloadList(taskId),
      payloadGet: (
        id: string,
        options?: { offset?: number; limit?: number; section?: string; head?: number; tail?: number },
      ) => bgRuntime.payloadGet(id, options),
      resultView: (taskId: string, projection?: string, arg?: string | number) =>
        bgRuntime.resultView(taskId, (projection ?? "summary") as "summary", arg),
      notify: (input: {
        fromSessionId: string | null;
        toSessionId: string;
        message: string;
        noReply?: boolean;
        wake?: "queue" | "none";
      }) => bgRuntime.notify(input),
      thread: (threadId: string) => bgRuntime.thread(threadId),
      payloadExtract: (id: string, kind?: "diff" | "head") => bgRuntime.payloadExtract(id, kind),
    },
    mail: {
      send: (input) => appMail.send(input),
      pull: (input) => appMail.pull(input),
      counts: () => appMail.counts(),
      dispatchOnce: () => appMail.dispatchOnce(),
    },
    stop: async () => {
      clearInterval(heartbeat);
      clearInterval(ticker);
      clearInterval(callbackTimer);
      a2aCallbackAbort.abort();
      appMail.stop();
      await bgRuntime.stop();
      if (inflightCallbacks) {
        try {
          await inflightCallbacks;
        } catch {
          void 0;
        }
      }
      if (inflightTick) {
        try {
          await inflightTick;
        } catch {
          void 0;
        }
      }
      for (const entry of watchers.values()) entry.close();
      watchers.clear();
      try {
        await digest.flush(true);
      } catch (error) {
        log("warn", "digest.flush_on_stop_error", { error: (error as Error).message });
      }
      scheduler.stop();
      store.failStaleRuns(now() - 1000, now());
      server.stop(true);
      store.close();
    },
  };
}
