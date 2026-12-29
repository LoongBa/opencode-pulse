import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface OcService {
  url: string;
  password: string;
}

export interface OcSessionInfo {
  id: string;
  directory?: string;
  parentID?: string;
  title?: string;
}

export interface OcMessage {
  id: string;
  time?: number | { created?: number };
  text?: string;
  type?: string;
  outcome?: string;
  content?: Array<{ type?: string; text?: string }>;
}

function messageText(message: OcMessage): string {
  if (typeof message.text === "string" && message.text !== "") return message.text;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((part) => part && (part.type === "text" || part.type === undefined) && typeof part.text === "string")
    .map((part) => part.text ?? "")
    .join("\n")
    .trim();
}

function messageTime(message: OcMessage): number {
  if (typeof message.time === "number") return message.time;
  if (message.time && typeof message.time.created === "number") return message.time.created;
  return 0;
}

export interface OcEvent {
  id?: string;
  created?: number;
  type: string;
  data?: Record<string, unknown>;
  location?: { directory?: string };
}

export interface OcPromptInput {
  text: string;
  noReply?: boolean;
  delivery?: "steer" | "queue";
  agent?: string;
  model?: string;
}

export interface OcCapabilities {
  ok: boolean;
  reason?: string;
  baseUrl?: string;
}

export class OcHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "OcHttpError";
    this.status = status;
  }
}

function defaultStateDir(): string {
  const xdg = process.env.XDG_STATE_HOME;
  if (xdg && xdg.trim() !== "") return join(xdg, "opencode");
  return join(homedir(), ".local", "state", "opencode");
}

export function resolveOcService(env: Record<string, string | undefined> = process.env): OcService | null {
  const url = env.PULSE_OC_URL?.trim();
  const password = env.PULSE_OC_PASSWORD?.trim();
  if (url && password) return { url: url.replace(/\/+$/, ""), password };
  const file =
    env.PULSE_OC_SERVICE_FILE?.trim() || join(env.PULSE_OC_STATE_DIR?.trim() || defaultStateDir(), "service.json");
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { url?: unknown; password?: unknown };
    if (typeof raw.url !== "string" || typeof raw.password !== "string") return null;
    return { url: raw.url.replace(/\/+$/, ""), password: raw.password };
  } catch {
    return null;
  }
}

function unwrap<T>(payload: unknown): T {
  if (payload && typeof payload === "object" && "data" in payload) {
    return (payload as { data: T }).data;
  }
  return payload as T;
}

export class OcV2Client {
  private readonly baseUrl: string;
  private readonly authHeader: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(service: OcService, options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}) {
    this.baseUrl = service.url;
    this.authHeader = `Basic ${Buffer.from(`opencode:${service.password}`).toString("base64")}`;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 8000;
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        signal: init.signal ?? controller.signal,
        headers: {
          authorization: this.authHeader,
          "content-type": "application/json",
          ...(init.headers as Record<string, string> | undefined),
        },
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async capabilities(): Promise<OcCapabilities> {
    try {
      const agents = await this.request("/api/agent");
      if (!agents.ok) return { ok: false, reason: `agent ${agents.status}`, baseUrl: this.baseUrl };
      const sessions = await this.request("/api/session?limit=1");
      if (!sessions.ok) return { ok: false, reason: `session ${sessions.status}`, baseUrl: this.baseUrl };
      if (!(await this.probeEvents())) return { ok: false, reason: "event stream", baseUrl: this.baseUrl };
      return { ok: true, baseUrl: this.baseUrl };
    } catch (error) {
      return { ok: false, reason: (error as Error).message, baseUrl: this.baseUrl };
    }
  }

  private async probeEvents(): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/api/event`, {
        signal: controller.signal,
        headers: { authorization: this.authHeader, accept: "text/event-stream" },
      });
      if (!response.ok || !response.body) return false;
      const reader = response.body.getReader();
      const { value } = await reader.read();
      return value !== undefined;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  async createSession(input: { title: string; parentID?: string; directory?: string }): Promise<OcSessionInfo> {
    const body: Record<string, unknown> = { title: input.title };
    if (input.parentID) body.parentID = input.parentID;
    const query = input.directory ? `?directory=${encodeURIComponent(input.directory)}` : "";
    const response = await this.request(`/api/session${query}`, { method: "POST", body: JSON.stringify(body) });
    if (!response.ok) throw new OcHttpError(response.status, `oc session create ${response.status}: ${await safeText(response)}`);
    return unwrap<OcSessionInfo>(await response.json());
  }

  async prompt(sessionId: string, input: OcPromptInput): Promise<{ messageId: string; delivery: string }> {
    const body: Record<string, unknown> = { text: input.text, noReply: input.noReply === true };
    body.delivery = input.delivery ?? "queue";
    if (input.agent) body.agent = input.agent;
    if (input.model) body.model = input.model;
    const response = await this.request(`/api/session/${encodeURIComponent(sessionId)}/prompt`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new OcHttpError(response.status, `oc prompt ${response.status}: ${await safeText(response)}`);
    const data = unwrap<{ id?: string; delivery?: string }>(await response.json());
    return { messageId: data?.id ?? "", delivery: data?.delivery ?? "" };
  }

  async messages(sessionId: string, limit = 10): Promise<OcMessage[]> {
    const response = await this.request(`/api/session/${encodeURIComponent(sessionId)}/message?limit=${limit}`);
    if (!response.ok) throw new OcHttpError(response.status, `oc messages ${response.status}: ${await safeText(response)}`);
    const data = unwrap<OcMessage[]>(await response.json());
    return Array.isArray(data) ? data : [];
  }

  async getSession(sessionId: string): Promise<OcSessionInfo | null> {
    const response = await this.request(`/api/session/${encodeURIComponent(sessionId)}`);
    if (response.status === 404) return null;
    if (!response.ok) throw new OcHttpError(response.status, `oc session get ${response.status}: ${await safeText(response)}`);
    return unwrap<OcSessionInfo>(await response.json());
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.request(`/api/session/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
  }

  async abortSession(sessionId: string): Promise<void> {
    await this.request(`/api/session/${encodeURIComponent(sessionId)}/abort`, { method: "POST" });
  }

  async showToast(input: {
    title?: string;
    message: string;
    variant?: "info" | "success" | "warning" | "error";
    duration?: number;
  }): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/api/tui/show-toast`, {
        method: "POST",
        signal: controller.signal,
        headers: { authorization: this.authHeader, "content-type": "application/json" },
        body: JSON.stringify({
          title: input.title ?? "OpenCode Pulse",
          message: input.message,
          variant: input.variant ?? "info",
          duration: input.duration ?? 4000,
        }),
      });
      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async subscribe(handler: (event: OcEvent) => void, signal: AbortSignal): Promise<void> {
    const response = await this.fetchImpl(`${this.baseUrl}/api/event`, {
      signal,
      headers: { authorization: this.authHeader, accept: "text/event-stream" },
    });
    if (!response.ok || !response.body) {
      throw new Error(`oc event ${response.status}`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const chunk = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        for (const line of chunk.split(/\r?\n/)) {
          if (!line.startsWith("data:")) continue;
          const raw = line.slice(5).trim();
          if (raw === "") continue;
          try {
            const event = JSON.parse(raw) as OcEvent;
            if (typeof event.type === "string") handler(event);
          } catch {
            handler({ type: "malformed" });
          }
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
  }

  async lastAssistantText(sessionId: string): Promise<{ messageId: string; text: string } | null> {
    const messages = await this.messages(sessionId, 20);
    const assistants = messages
      .filter((message) => message.type === "assistant")
      .sort((left, right) => messageTime(right) - messageTime(left));
    const latest = assistants[0];
    if (!latest) return null;
    return { messageId: latest.id, text: messageText(latest) };
  }
}

async function safeText(response: Response): Promise<string> {
  try {
    return (await response.text()).replace(/\s+/g, " ").slice(0, 200);
  } catch {
    return "";
  }
}
