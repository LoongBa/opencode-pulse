import type { LogFn, PulseJob, RunOutcome, Store } from "@pulse/core";
import type { Scheduler } from "@pulse/core";
import { createHash, createHmac } from "node:crypto";

export interface A2AContext {
  jobs: () => PulseJob[];
  store: Store;
  scheduler: Scheduler;
  now: () => number;
  log: LogFn;
  controllers: Map<string, AbortController>;
  baseUrl: string;
  fetchImpl?: typeof fetch;
  caller?: string;
}

interface JsonRpcBody {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function rpcResult(id: string | number | null, payload: unknown): { status: number; payload: unknown } {
  return { status: 200, payload: { jsonrpc: "2.0", id, result: payload } };
}

function rpcError(id: string | number | null, code: number, message: string): { status: number; payload: unknown } {
  return { status: 200, payload: { jsonrpc: "2.0", id, error: { code, message } } };
}

export function taskView(store: Store, id: string): unknown | null {
  const task = store.getA2aTask(id);
  if (!task) return null;
  return {
    id: task.id,
    status: { state: task.state, timestamp: new Date(task.updatedAt).toISOString() },
    artifacts: task.summary
      ? [{ artifactId: `${task.id}-summary`, name: "summary", parts: [{ type: "text", text: task.summary }] }]
      : [],
    metadata: { jobId: task.jobId, runId: task.runId, occurrenceId: task.occurrenceId },
  };
}

export function buildAgentCard(ctx: A2AContext): unknown {
  const jobs = ctx.jobs();
  const byId = new Map(jobs.map((job) => [job.id, job]));
  const exposures = ctx.store.listExposures();
  const skills = exposures
    .map((exposure) => {
      const job = byId.get(exposure.jobId);
      if (!job || job.enabled !== true || job.a2a !== true) return null;
      return {
        id: exposure.jobId,
        name: job.name,
        description: exposure.description ?? `Pulse job ${exposure.jobId}`,
        tags: ["pulse", job.trigger.kind],
        inputSchema: exposure.inputSchema ?? undefined,
        outputSchema: exposure.outputSchema ?? undefined,
      };
    })
    .filter((skill): skill is NonNullable<typeof skill> => skill !== null);
  for (const job of jobs) {
    if (job.a2a !== true || !job.enabled) continue;
    if (skills.some((skill) => skill.id === job.id)) continue;
    skills.push({
      id: job.id,
      name: job.name,
      description: job.a2aSkill?.description ?? `Pulse job (${job.trigger.kind})`,
      tags: ["pulse", job.trigger.kind],
      inputSchema: job.a2aSkill?.inputSchema,
      outputSchema: job.a2aSkill?.outputSchema,
    });
  }
  return {
    name: "opencode-pulse",
    description: "Local unattended scheduler (cron/events/loops) with hard gates",
    version: "2.6.0",
    url: `${ctx.baseUrl}/a2a`,
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills,
  };
}

function mapState(status: RunOutcome["status"]): string {
  if (status === "succeeded" || status === "noop") return "completed";
  if (status === "canceled") return "canceled";
  return "failed";
}

function callbackAllowed(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const allow = (process.env.PULSE_A2A_CALLBACK_ALLOWLIST ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    if (allow.length === 0) return false;
    return allow.includes(url.host) || allow.includes(url.hostname);
  } catch {
    return false;
  }
}

async function deliverCallback(taskId: string, ctx: A2AContext): Promise<void> {
  const task = ctx.store.getA2aTask(taskId);
  if (!task?.callbackUrl) return;
  const body = JSON.stringify({ event: "a2a.task", task: taskView(ctx.store, taskId) });
  const headers: Record<string, string> = { "content-type": "application/json" };
  const secret = process.env.PULSE_A2A_CALLBACK_SECRET;
  if (secret) {
    headers["x-pulse-signature"] = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  }
  const doFetch = ctx.fetchImpl ?? fetch;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await doFetch(task.callbackUrl, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(5000),
      });
      if (response.ok) return;
      ctx.log("warn", "a2a.callback_non_2xx", { taskId, status: response.status, attempt });
    } catch (error) {
      ctx.log("warn", "a2a.callback_error", { taskId, attempt, error: (error as Error).message });
    }
    await Bun.sleep(1000 * 2 ** attempt);
  }
  ctx.log("error", "a2a.callback_failed", { taskId, url: task.callbackUrl });
}

function taskIdFor(jobId: string, messageId: string): string {
  return `${jobId}:${createHash("sha256").update(messageId).digest("hex").slice(0, 16)}`;
}

interface StartTaskOk {
  ok: true;
  taskId: string;
}

interface StartTaskError {
  ok: false;
  error: { code: number; message: string };
}

function startTask(params: Record<string, unknown>, ctx: A2AContext): StartTaskOk | StartTaskError {
  const message = (params.message ?? {}) as Record<string, unknown>;
  const messageId = typeof message.messageId === "string" ? message.messageId : "";
  if (!messageId) return { ok: false, error: { code: -32602, message: "message.messageId 必填（幂等键）" } };
  const metadata = (message.metadata ?? params.metadata ?? {}) as Record<string, unknown>;
  const jobId = typeof metadata.jobId === "string" ? metadata.jobId : "";
  if (!jobId) return { ok: false, error: { code: -32602, message: "metadata.jobId 必填" } };
  const callbackUrl = typeof metadata.callbackUrl === "string" ? metadata.callbackUrl : undefined;
  if (callbackUrl && !callbackAllowed(callbackUrl)) {
    return {
      ok: false,
      error: { code: -32602, message: "callbackUrl 不在白名单（PULSE_A2A_CALLBACK_ALLOWLIST）或协议非法" },
    };
  }
  const job = ctx.jobs().find((candidate) => candidate.id === jobId);
  if (!job) return { ok: false, error: { code: -32602, message: `Unknown job: ${jobId}` } };
  if (job.a2a !== true) return { ok: false, error: { code: -32004, message: `Job not exposed via A2A: ${jobId}` } };
  if (!job.enabled) return { ok: false, error: { code: -32004, message: `Job disabled: ${jobId}` } };
  const caller = ctx.caller ?? "owner";
  const allowedCallers = job.a2aCallers ?? [];
  if (allowedCallers.length > 0 && caller !== "owner" && !allowedCallers.includes(caller)) {
    ctx.log("warn", "a2a.caller_denied", { jobId, caller });
    return { ok: false, error: { code: -32004, message: `caller not allowed: ${caller}` } };
  }

  const existing = ctx.store.findA2aTaskByMessageId(job.id, messageId);
  if (existing) return { ok: true, taskId: existing.id };

  const limit = job.a2aLimitPerHour ?? 30;
  const windowStart = Math.floor(ctx.now() / 3_600_000) * 3_600_000;
  const globalLimitRaw = Number(process.env.PULSE_A2A_GLOBAL_PER_HOUR ?? "200");
  const globalLimit = Number.isFinite(globalLimitRaw) && globalLimitRaw > 0 ? globalLimitRaw : 200;
  const globalRate = ctx.store.bumpA2aWindow("__global__", windowStart, globalLimit);
  if (!globalRate.allowed) {
    ctx.log("warn", "a2a.global_rate_limited", { count: globalRate.count, limit: globalLimit, windowStart });
    return {
      ok: false,
      error: {
        code: -32005,
        message: `global rate limited: ${globalRate.count}/${globalLimit} per hour`,
      },
    };
  }
  const rate = ctx.store.bumpA2aWindow(job.id, windowStart, limit);
  if (!rate.allowed) {
    ctx.log("warn", "a2a.rate_limited", { jobId: job.id, count: rate.count, limit, windowStart });
    return {
      ok: false,
      error: { code: -32005, message: `rate limited: ${rate.count}/${limit} per hour` },
    };
  }

  const taskId = taskIdFor(job.id, messageId);
  const occurrenceId = `${job.id}:${taskId}`;
  const now = ctx.now();
  ctx.store.createA2aTask({ id: taskId, messageId: `${job.id}|${messageId}`, jobId: job.id, occurrenceId, state: "working", callbackUrl, now });
  const controller = new AbortController();
  ctx.controllers.set(taskId, controller);
  void (async () => {
    try {
      const outcome = await ctx.scheduler.dispatchEvent(job, {
        triggerKind: "a2a",
        signal: controller.signal,
        now,
      });
      const current = ctx.store.getA2aTask(taskId);
      const state = outcome ? mapState(outcome.status) : "failed";
      if (current && current.state !== "working") {
        ctx.store.updateA2aTask(taskId, {
          summary: outcome?.summary ?? current.summary ?? "interrupted",
          runId: outcome?.runId ?? current.runId ?? undefined,
          now: ctx.now(),
        });
        ctx.log("info", "a2a.task_finished_after_cancel", { taskId, keptState: current.state });
      } else {
        ctx.store.updateA2aTask(taskId, {
          state,
          summary: outcome?.summary ?? "admission_denied_or_no_outcome",
          runId: outcome?.runId,
          now: ctx.now(),
        });
        ctx.log("info", "a2a.task_finished", { taskId, state, runId: outcome?.runId, caller: ctx.caller ?? "owner" });
      }
    } catch (error) {
      ctx.store.updateA2aTask(taskId, {
        state: "failed",
        summary: (error as Error).message,
        now: ctx.now(),
      });
      ctx.log("warn", "a2a.task_error", { taskId, error: (error as Error).message });
    } finally {
      ctx.controllers.delete(taskId);
      void deliverCallback(taskId, ctx).catch((error: unknown) => {
        ctx.log("warn", "a2a.callback_dispatch_error", { taskId, error: (error as Error).message });
      });
    }
  })();
  return { ok: true, taskId };
}

export async function handleA2A(body: unknown, ctx: A2AContext): Promise<{ status: number; payload: unknown }> {
  if (Array.isArray(body) || body === null || typeof body !== "object") {
    return rpcError(null, -32600, "Invalid Request");
  }
  const request = body as JsonRpcBody;
  if (request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    return rpcError(request.id ?? null, -32600, "Invalid Request");
  }
  const id = request.id ?? null;
  const params = request.params ?? {};

  if (request.method === "message/send") {
    const started = startTask(params, ctx);
    if (!started.ok) return rpcError(id, started.error.code, started.error.message);
    return rpcResult(id, taskView(ctx.store, started.taskId));
  }
  if (request.method === "tasks/get") {
    const taskId = typeof params.id === "string" ? params.id : "";
    if (!taskId) return rpcError(id, -32602, "id 必填");
    const view = taskView(ctx.store, taskId);
    if (!view) return rpcError(id, -32602, `Unknown task: ${taskId}`);
    return rpcResult(id, view);
  }

  if (request.method === "tasks/cancel") {
    const taskId = typeof params.id === "string" ? params.id : "";
    if (!taskId) return rpcError(id, -32602, "id 必填");
    const task = ctx.store.getA2aTask(taskId);
    if (!task) return rpcError(id, -32602, `Unknown task: ${taskId}`);
    if (task.state !== "working") return rpcResult(id, taskView(ctx.store, taskId));
    ctx.controllers.get(taskId)?.abort();
    ctx.store.cancelRunsByOccurrence(task.jobId, task.occurrenceId, ctx.now());
    ctx.store.updateA2aTask(taskId, { state: "canceled", summary: "canceled by A2A", now: ctx.now() });
    ctx.controllers.delete(taskId);
    return rpcResult(id, taskView(ctx.store, taskId));
  }

  return rpcError(id, -32601, `Method not found: ${request.method}`);
}
const TERMINAL_STATES = new Set(["completed", "failed", "canceled"]);
const STREAM_POLL_MS = 200;
const STREAM_MAX_MS = 10 * 60_000;

function sseFrame(id: string | number | null, payload: unknown): string {
  return `data: ${JSON.stringify({ jsonrpc: "2.0", id, result: payload })}\n\n`;
}

export function handleA2aStream(body: unknown, ctx: A2AContext, signal: AbortSignal): Response {
  const headers = {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  };
  const request = (body ?? {}) as JsonRpcBody;
  const id = request.id ?? null;
  const params = request.params ?? {};
  const encoder = new TextEncoder();
  const startedAt = ctx.now();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (text: string): void => {
        controller.enqueue(encoder.encode(text));
      };
      if (request.jsonrpc !== "2.0" || request.method !== "message/stream") {
        send(
          `data: ${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request" } })}\n\n`,
        );
        controller.close();
        return;
      }
      const started = startTask(params, ctx);
      if (!started.ok) {
        send(
          `data: ${JSON.stringify({ jsonrpc: "2.0", id, error: started.error })}\n\n`,
        );
        controller.close();
        return;
      }
      const taskId = started.taskId;
      for (;;) {
        if (signal.aborted) break;
        const view = taskView(ctx.store, taskId) as { status?: { state?: string } } | null;
        if (!view) {
          send(`data: ${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown task: ${taskId}` } })}\n\n`);
          break;
        }
        send(sseFrame(id, view));
        const state = view.status?.state ?? "";
        if (TERMINAL_STATES.has(state)) break;
        if (ctx.now() - startedAt > STREAM_MAX_MS) break;
        await Bun.sleep(STREAM_POLL_MS);
      }
      controller.close();
    },
  });
  return new Response(stream, { headers });
}
