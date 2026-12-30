import { existsSync, readFileSync } from "node:fs";
import { buildBgIdempotencyKey } from "../../core/src/bg.ts";
import { fetchWithRetry } from "../../core/src/http-retry.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import type { OcCommandContext, OcToolDefinition } from "./loop-parse.ts";

export interface BgToolService {
  spawn: (input: Record<string, unknown> & { sessionId: string }) => Promise<unknown>;
  cancel: (taskId: string) => Promise<unknown>;
  inbox: (sessionId: string) => Promise<unknown>;
}

export interface DaemonEndpoint {
  baseUrl: string;
  token: string;
}

export function resolveDaemonEndpoint(
  env: Record<string, string | undefined> = process.env,
  homeOverride?: string,
): DaemonEndpoint | null {
  const home = homeOverride ?? (env.PULSE_HOME?.trim() || join(homedir(), ".config", "opencode", "pulse"));
  const tokenPath = join(home, "token");
  if (!existsSync(tokenPath)) return null;
  const token = readFileSync(tokenPath, "utf8").trim();
  if (token === "") return null;
  const baseUrl = env.PULSE_DAEMON_URL?.trim() || `http://127.0.0.1:${env.PULSE_PORT?.trim() || "8787"}`;
  return { baseUrl: baseUrl.replace(/\/+$/, ""), token };
}

export function createHttpBgToolService(options: {
  endpoint: DaemonEndpoint;
  fetchImpl?: typeof fetch;
}): BgToolService {
  const doFetch = options.fetchImpl ?? fetch;
  const request = async (path: string, init: RequestInit = {}): Promise<unknown> => {
    const response = await fetchWithRetry(doFetch, `${options.endpoint.baseUrl}${path}`, {
      ...init,
      headers: {
        "content-type": "application/json",
        "x-pulse-token": options.endpoint.token,
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`daemon ${response.status}: ${text.slice(0, 300)}`);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  };
  return {
    spawn: (input) => {
      const explicitKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey : "";
      const idempotencyKey =
        explicitKey !== ""
          ? explicitKey
          : buildBgIdempotencyKey("tool", input.sessionId, [String(input.prompt ?? ""), input.cwd ? String(input.cwd) : null, input.agent ? String(input.agent) : null, input.model ? String(input.model) : null]);
      const body = {
        ownerSessionId: input.sessionId,
        prompt: input.prompt,
        cwd: input.cwd,
        agent: input.agent,
        model: input.model,
        mode: input.mode,
        progress: input.progress,
        notify: input.notify,
        deadlineMin: input.deadlineMin,
        idempotencyKey,
        source: "tool",
      };
      return request("/bg/spawn", { method: "POST", body: JSON.stringify(body) });
    },
    cancel: (taskId) => request(`/bg/${encodeURIComponent(taskId)}/cancel`, { method: "POST" }),
    inbox: (sessionId) => request("/bg/inbox", { method: "POST", body: JSON.stringify({ sessionId }) }),
  };
}

export function createBgTools(service: BgToolService): OcToolDefinition[] {
  return [
    {
      name: "bg_spawn",
      description:
        "把独立、较长、可并行的任务派给一个后台子会话执行；立即返回 taskId，完成后平台会自动把有界结果（status/summary/artifacts）回传到你当前会话，无需轮询。不要把需要立即结果才能继续推理的工作交给它（那用 subagent）。幂等键默认取当前会话+prompt 哈希；确需重复派发同一 prompt 时传 idempotencyKey。",
      inputSchema: {
        type: "object",
        required: ["prompt"],
        properties: {
          prompt: { type: "string", description: "交给子会话的完整任务描述；多轮任务要求最后输出 [pulse:done] 摘要" },
          cwd: { type: "string" },
          agent: { type: "string" },
          model: { type: "string" },
          mode: { type: "string", enum: ["single", "multi"], description: "默认 single：一轮结束即收敛" },
          progress: {
            type: "string",
            enum: ["off", "heartbeat", "report", "both"],
            description:
              "阶段性进度：heartbeat=每 5 分钟一条心跳；report=转发子会话输出的 [pulse:progress] 行；both=两者；默认 off。进度不唤醒模型。",
          },
          notify: {
            type: "string",
            enum: ["off", "toast", "desktop", "both"],
            description: "终态提示：toast=OC 内提示（仅窗口可见时能看到）；desktop=系统通知气泡（切到别的窗口也能看到）；both=两者；默认 toast。",
          },
          deadlineMin: { type: "number", description: "默认 30 分钟" },
          idempotencyKey: { type: "string" },
        },
      },
      handler: async (input, context: OcCommandContext) => {
        const sessionId = context.sessionId ?? "";
        if (!sessionId) return { ok: false, error: "缺少会话上下文，无法派发后台任务" };
        return service.spawn({ ...input, sessionId });
      },
    },
    {
      name: "bg_cancel",
      description: "取消一个尚未终态的后台任务。",
      inputSchema: {
        type: "object",
        required: ["taskId"],
        properties: { taskId: { type: "string" } },
      },
      handler: async (input) => {
        const taskId = String(input.taskId ?? "");
        if (!taskId) return { ok: false, error: "缺少 taskId" };
        return service.cancel(taskId);
      },
    },
    {
      name: "bg_inbox",
      description:
        "仅用于补收：返回本会话尚未读到的后台任务终态结果并把它们标记为已读。正常情况下结果会自动推送，不需要主动调用；不要用它轮询进度（它不返回运行中状态）。",
      inputSchema: { type: "object", properties: {} },
      handler: async (_input, context: OcCommandContext) => {
        const sessionId = context.sessionId ?? "";
        if (!sessionId) return { ok: false, error: "缺少会话上下文" };
        return service.inbox(sessionId);
      },
    },
  ];
}
