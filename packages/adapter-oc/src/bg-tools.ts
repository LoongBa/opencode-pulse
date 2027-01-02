import { existsSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { buildBgIdempotencyKey } from "../../core/src/bg.ts";
import { fetchWithRetry } from "../../core/src/http-retry.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import type { OcCommandContext, OcToolDefinition } from "./loop-parse.ts";

export interface BgToolService {
  spawn: (input: Record<string, unknown> & { sessionId: string }) => Promise<unknown>;
  cancel: (taskId: string, ownerSessionId?: string) => Promise<unknown>;
  send: (input: { taskId: string; prompt: string; deadlineMin?: number; ownerSessionId?: string; idempotencyKey?: string }) => Promise<unknown>;
  notify: (input: { toSessionId: string; message: string; noReply?: boolean; fromSessionId?: string; taskId?: string }) => Promise<unknown>;
  attach: (input: {
    childSessionId: string;
    ownerSessionId: string;
    title?: string;
    mode?: string;
    deadlineMin?: number;
  }) => Promise<unknown>;
  list: (ownerSessionId?: string) => Promise<unknown>;
  health: () => Promise<unknown>;
  payloadList: (taskId: string) => Promise<unknown>;
  payloadGet: (
    id: string,
    options?: { offset?: number; limit?: number; section?: string; head?: number; tail?: number },
  ) => Promise<unknown>;
  resultView: (taskId: string, projection?: string, arg?: string | number) => Promise<unknown>;
  thread: (threadId: string) => Promise<unknown>;
  payloadExtract: (id: string, kind?: string) => Promise<unknown>;
  notices: (sessionId: string) => Promise<unknown>;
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

const CONNECTION_ERROR = /ECONNREFUSED|ECONNRESET|EPIPE|fetch failed|Unable to connect|socket hang up/i;
let lastEnsureAt = 0;

function daemonChecklist(endpoint: DaemonEndpoint, home: string): string {
  return [
    `daemon 不可达：${endpoint.baseUrl}`,
    "已尝试自动拉起（每 60s 最多一次）。请依次检查：",
    `1) 是否存在启动脚本：${join(home, "pulsed.cmd")}（Windows）或 pulse daemon start 是否可执行；`,
    `2) 端口是否被占用：${endpoint.baseUrl}（可用 Get-NetTCPConnection -LocalPort 8787）；`,
    `3) token 文件是否可读：${join(home, "token")}；`,
    "4) 手动 `pulse daemon start` 看日志：%USERPROFILE%\\.config\\opencode\\pulse\\daemon.err.log。",
  ].join("\n");
}

async function ensureDaemon(endpoint: DaemonEndpoint, home: string, fetchImpl: typeof fetch): Promise<boolean> {
  const nowMs = Date.now();
  if (nowMs - lastEnsureAt < 60_000) return false;
  lastEnsureAt = nowMs;
  const cmdPath = join(home, "pulsed.cmd");
  if (!existsSync(cmdPath)) return false;
  try {
    const child =
      process.platform === "win32"
        ? spawn("cmd.exe", ["/c", cmdPath], { detached: true, stdio: "ignore", windowsHide: true })
        : spawn("sh", ["-lc", `nohup "${cmdPath}" >/dev/null 2>&1 &`], { detached: true, stdio: "ignore" });
    child.unref();
  } catch {
    return false;
  }
  for (let i = 0; i < 40; i++) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    try {
      const response = await fetchImpl(`${endpoint.baseUrl}/health`, { signal: AbortSignal.timeout(1500) });
      if (response.ok) return true;
    } catch {
      void 0;
    }
  }
  return false;
}

export function createHttpBgToolService(options: {
  endpoint: DaemonEndpoint;
  fetchImpl?: typeof fetch;
  home?: string;
}): BgToolService {
  const doFetch = options.fetchImpl ?? fetch;
  const home = options.home ?? (process.env.PULSE_HOME?.trim() || join(homedir(), ".config", "opencode", "pulse"));
  const send = (path: string, init: RequestInit = {}): Promise<Response> =>
    fetchWithRetry(doFetch, `${options.endpoint.baseUrl}${path}`, {
      signal: init.signal ?? AbortSignal.timeout(10_000),
      ...init,
      headers: {
        "content-type": "application/json",
        "x-pulse-token": options.endpoint.token,
        ...(init.headers as Record<string, string> | undefined),
      },
    });

  const request = async (path: string, init: RequestInit = {}): Promise<unknown> => {
    let response: Response;
    try {
      response = await send(path, init);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!CONNECTION_ERROR.test(message)) throw error;
      const started = await ensureDaemon(options.endpoint, home, doFetch);
      if (!started) throw new Error(daemonChecklist(options.endpoint, home));
      try {
        response = await send(path, init);
      } catch (retryError) {
        const retryMessage = retryError instanceof Error ? retryError.message : String(retryError);
        throw new Error(`${daemonChecklist(options.endpoint, home)}\n原始错误：${retryMessage}`);
      }
    }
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
        requireMarker: input.requireMarker,
        progress: input.progress,
        notify: input.notify,
        deadlineMin: input.deadlineMin,
        idempotencyKey,
        source: "tool",
      };
      return request("/bg/spawn", { method: "POST", body: JSON.stringify(body) });
    },
    cancel: (taskId, ownerSessionId) =>
      request(`/bg/${encodeURIComponent(taskId)}/cancel`, {
        method: "POST",
        body: JSON.stringify({ ownerSessionId }),
      }),
    send: (input) =>
      request(`/bg/${encodeURIComponent(input.taskId)}/send`, { method: "POST", body: JSON.stringify(input) }),
    notify: (input) => request("/bg/notify", { method: "POST", body: JSON.stringify(input) }),
    attach: (input) => request("/bg/attach", { method: "POST", body: JSON.stringify(input) }),
    thread: (threadId) => request(`/bg/thread/${encodeURIComponent(threadId)}`),
    payloadExtract: (id, kind) =>
      request(`/bg/payload/${encodeURIComponent(id)}/extract?kind=${encodeURIComponent(kind ?? "diff")}`, {
        method: "POST",
      }),
    notices: (sessionId) => request(`/bg/notices?sessionId=${encodeURIComponent(sessionId)}`),
    list: (ownerSessionId) =>
      request(`/bg/list${ownerSessionId ? `?ownerSessionId=${encodeURIComponent(ownerSessionId)}` : ""}`),
    health: () => request(`/bg/health`),
    payloadList: (taskId) => request(`/bg/payloads?taskId=${encodeURIComponent(taskId)}`),
    payloadGet: (id, options = {}) => {
      const query = new URLSearchParams();
      if (options.offset !== undefined) query.set("offset", String(options.offset));
      if (options.limit !== undefined) query.set("limit", String(options.limit));
      if (options.section !== undefined) query.set("section", options.section);
      if (options.head !== undefined) query.set("head", String(options.head));
      if (options.tail !== undefined) query.set("tail", String(options.tail));
      const suffix = query.toString() ? `?${query.toString()}` : "";
      return request(`/bg/payload/${encodeURIComponent(id)}${suffix}`);
    },
    resultView: (taskId, projection = "summary", arg) => {
      const query = new URLSearchParams({ projection });
      if (arg !== undefined) query.set("arg", String(arg));
      return request(`/bg/result/${encodeURIComponent(taskId)}?${query.toString()}`);
    },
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
          resultMode: {
            type: "string",
            description: "summary（默认，注入摘要）/ pointer（只注入 taskId+payloadId，省 token）",
          },
          threadId: { type: "string", description: "任务链 ID；同链任务用 bg_thread 一次拉全链" },
          deadlineMin: { type: "number", description: "默认 30 分钟" },
          idempotencyKey: { type: "string" },
          requireMarker: {
            type: "boolean",
            description: "默认 true：若 prompt 未提 [pulse:done]，自动在末尾补一句要求；传 false 关闭。",
          },
        },
      },
      handler: async (input, context: OcCommandContext) => {
        const sessionId = context.sessionId ?? "";
        if (!sessionId) return { ok: false, error: "缺少会话上下文，无法派发后台任务" };
        return service.spawn({ ...input, sessionId });
      },
    },
    {
      name: "bg_attach",
      description:
        "为一个【已存在】的会话登记回传（watch）：当它空闲时，把它的最终回复作为结果回传给 owner 会话。用于 session.create 等“非 bg_spawn 派生”的执行会话，避免其完成消息丢失。默认 mode=watch（不要求 [pulse:done]，空闲即收敛为 completed）。同一 (child, owner) 组合幂等。",
      inputSchema: {
        type: "object",
        required: ["childSessionId"],
        properties: {
          childSessionId: { type: "string", description: "被观察的会话 ID（ses_ 开头）" },
          ownerSessionId: { type: "string", description: "回传给谁；默认当前会话" },
          title: { type: "string" },
          mode: { type: "string", enum: ["watch", "single", "multi"], description: "默认 watch" },
          resultMode: {
            type: "string",
            description: "summary（默认，注入摘要）/ pointer（只注入 taskId+payloadId，省 token）",
          },
          threadId: { type: "string", description: "任务链 ID；同链任务用 bg_thread 一次拉全链" },
          deadlineMin: { type: "number", description: "默认 30 分钟" },
        },
      },
      handler: async (input, context: OcCommandContext) => {
        const childSessionId = String(input.childSessionId ?? "");
        if (!childSessionId.startsWith("ses_")) return { ok: false, error: "childSessionId 必须是 ses_ 开头" };
        const owner = typeof input.ownerSessionId === "string" && input.ownerSessionId ? input.ownerSessionId : context.sessionId ?? "";
        if (!owner) return { ok: false, error: "缺少 ownerSessionId 与会话上下文" };
        return service.attach({
          childSessionId,
          ownerSessionId: owner,
          title: typeof input.title === "string" ? input.title : undefined,
          mode: typeof input.mode === "string" ? input.mode : "watch",
          deadlineMin: typeof input.deadlineMin === "number" ? input.deadlineMin : undefined,
        });
      },
    },
    {
      name: "bg_list",
      description:
        "只读盘点当前运行/近期的后台任务（id、状态、owner、子会话、标题、更新时间），不含结果内容。用于判断是否有重复派发或孤儿任务；不要用它轮询进度（进度请用 progress 推送）。",
      inputSchema: {
        type: "object",
        properties: { ownerSessionId: { type: "string", description: "默认当前会话" } },
      },
      handler: async (input, context: OcCommandContext) =>
        service.list(
          typeof input.ownerSessionId === "string" && input.ownerSessionId
            ? input.ownerSessionId
            : context.sessionId,
        ),
    },
    {
      name: "bg_health",
      description:
        "检查后台回传链路是否可用：daemon 版本、bg capability、OC 可达性、最近 tick 与队列（运行中/未投递/死信）。连不上时返回可操作的排查清单。",
      inputSchema: { type: "object", properties: {} },
      handler: async () => service.health(),
    },
    {
      name: "bg_payload_get",
      description:
        "按 ID 读取后台任务/通知的完整内容。[bg-result] 里的 payload=<id> 就是它。取切片：section=<markdown 标题>（只回该小节）、head=<行数> / tail=<行数>（只回头/尾若干行）、offset+limit（分页）；不传则从 offset 0 起取 4000 字。返回里 sections 列出可选小节名。",
      inputSchema: {
        type: "object",
        required: ["payloadId"],
        properties: {
          payloadId: { type: "string" },
          section: { type: "string", description: "小节标题（模糊匹配，忽略大小写）" },
          head: { type: "number", description: "只取前 N 行" },
          tail: { type: "number", description: "只取后 N 行" },
          offset: { type: "number", description: "默认 0" },
          limit: { type: "number", description: "默认 4000 字" },
        },
      },
      handler: async (input) =>
        service.payloadGet(String(input.payloadId ?? ""), {
          offset: typeof input.offset === "number" ? input.offset : undefined,
          limit: typeof input.limit === "number" ? input.limit : undefined,
          section: typeof input.section === "string" && input.section !== "" ? input.section : undefined,
          head: typeof input.head === "number" ? input.head : undefined,
          tail: typeof input.tail === "number" ? input.tail : undefined,
        }),
    },
    {
      name: "bg_result_view",
      description:
        "按任务 ID 取终态结果的一面，不必读全文。projection：summary（状态+摘要+payload 前 20 行，默认）、artifacts（只回产物清单）、diffstat（只回改动统计行）、head / tail（arg=行数，默认 40）、section（arg=小节标题）。",
      inputSchema: {
        type: "object",
        required: ["taskId"],
        properties: {
          taskId: { type: "string" },
          projection: {
            type: "string",
            description: "summary|artifacts|diffstat|head|tail|section",
          },
          arg: { type: "string", description: "head/tail 传行数，section 传小节标题" },
        },
      },
      handler: async (input) => {
        const projection = typeof input.projection === "string" && input.projection !== "" ? input.projection : "summary";
        const arg = typeof input.arg === "string" && input.arg !== "" ? input.arg : undefined;
        return service.resultView(String(input.taskId ?? ""), projection, arg);
      },
    },
    {
      name: "bg_payload_list",
      description: "列出某个任务的 payload（id/大小/时间/来源消息 ID），用于确认有哪些全文可取。",
      inputSchema: { type: "object", required: ["taskId"], properties: { taskId: { type: "string" } } },
      handler: async (input) => service.payloadList(String(input.taskId ?? "")),
    },
    {
      name: "bg_thread",
      description: "按 threadId 拉取同一条任务链的全部任务与终态报告（一次调用替代逐条读取）。",
      inputSchema: { type: "object", required: ["threadId"], properties: { threadId: { type: "string" } } },
      handler: async (input) => service.thread(String(input.threadId ?? "")),
    },
    {
      name: "bg_payload_extract",
      description:
        "服务端动作：把 payload 里的 diff/patch 块（或前 200 行）写到本地文件，只回路径与字节数，内容不进上下文。",
      inputSchema: {
        type: "object",
        required: ["payloadId"],
        properties: {
          payloadId: { type: "string" },
          kind: { type: "string", description: "diff（默认）/ head" },
        },
      },
      handler: async (input) =>
        service.payloadExtract(String(input.payloadId ?? ""), String(input.kind ?? "diff")),
    },
    {
      name: "bg_notices",
      description: "读取某个会话的 bg_notify 台账（含 wake:none 只入 inbox 的通知），不需要对方被唤醒。",
      inputSchema: { type: "object", required: ["sessionId"], properties: { sessionId: { type: "string" } } },
      handler: async (input) => service.notices(String(input.sessionId ?? "")),
    },
    {
      name: "bg_cancel",
      description: "取消一个尚未终态的后台任务。",
      inputSchema: {
        type: "object",
        required: ["taskId"],
        properties: { taskId: { type: "string" } },
      },
      handler: async (input, context: OcCommandContext) => {
        const taskId = String(input.taskId ?? "");
        if (!taskId) return { ok: false, error: "缺少 taskId" };
        return service.cancel(taskId, context.sessionId);
      },
    },
    {
      name: "bg_send",
      description:
        "向一个仍在运行的后台子会话追加一轮 prompt（不新建会话，上下文连续），用于线性多批任务：上一批结束后把下一批交给同一个子会话。只对 mode=multi 或尚未终态的任务有效；每次调用会重置该任务的 deadline。中途批次要求子会话输出 [pulse:progress]，最后一批输出 [pulse:done]。",
      inputSchema: {
        type: "object",
        required: ["taskId", "prompt"],
        properties: {
          taskId: { type: "string" },
          prompt: { type: "string" },
          deadlineMin: { type: "number", description: "重置后的超时，默认 30 分钟" },
          idempotencyKey: { type: "string", description: "同一批次重复提交时用同一 key，可避免重复追加" },
        },
      },
      handler: async (input, context: OcCommandContext) => {
        const taskId = String(input.taskId ?? "");
        const prompt = String(input.prompt ?? "");
        if (!taskId || !prompt) return { ok: false, error: "缺少 taskId 或 prompt" };
        if (!context.sessionId) return { ok: false, error: "缺少会话上下文" };
        return service.send({
          taskId,
          prompt,
          deadlineMin: typeof input.deadlineMin === "number" ? input.deadlineMin : undefined,
          idempotencyKey: typeof input.idempotencyKey === "string" ? input.idempotencyKey : undefined,
          ownerSessionId: context.sessionId,
        });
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
    {
      name: "bg_notify",
      description:
        "向另一个已知会话主动上报一段信息（跨会话自愿回传，带台账、可重试、默认不唤醒对方）。用于：你被某个 orchestrator 会话派活，完成后（含失败）向它回传结论与证据。正文请含：本会话 ID、结论一行、证据锚点（路径/commit/run ID），失败时附错误原文与版本约束。与 bg_spawn 的区别：bg_spawn 是平台保证终态必达，bg_notify 是主动上报。",
      inputSchema: {
        type: "object",
        required: ["toSessionId", "message"],
        properties: {
          toSessionId: { type: "string", description: "目标会话 ID（ses_ 开头）" },
          message: { type: "string", description: "一行结论 + 证据锚点；上限 400 字" },
          noReply: { type: "boolean", description: "默认 true（不等待对方回复）；需要对方立刻处理时传 false。注意：OC v2.6.7 下即使 true 也可能触发一轮回复。" },
          taskId: { type: "string", description: "可选：关联的 bg 任务 ID，会写进 [bg-notify] 头便于对账" },
        },
      },
      handler: async (input, context: OcCommandContext) => {
        const toSessionId = String(input.toSessionId ?? "");
        const message = String(input.message ?? "");
        if (!toSessionId.startsWith("ses_")) return { ok: false, error: "toSessionId 必须是 ses_ 开头的会话 ID" };
        if (!message) return { ok: false, error: "message 不能为空" };
        return service.notify({
          toSessionId,
          message,
          noReply: input.noReply !== false,
          taskId: typeof input.taskId === "string" ? input.taskId : undefined,
          fromSessionId: context.sessionId,
        });
      },
    },
  ];
}
