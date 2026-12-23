export interface PulseControlInput {
  action: string;
  id?: string;
  runId?: string;
  from?: string;
  rerun?: boolean;
  jobId?: string;
}

export interface PulseToolService {
  listJobs: () => Promise<unknown> | unknown;
  createJob: (input: Record<string, unknown>) => Promise<unknown> | unknown;
  control: (input: PulseControlInput) => Promise<unknown> | unknown;
  logs: (id: string, limit: number) => Promise<unknown> | unknown;
  doctor: () => Promise<unknown> | unknown;
}

export interface PulseToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (input: Record<string, unknown>) => Promise<unknown>;
}

export function createPulseTools(service: PulseToolService): PulseToolDefinition[] {
  return [
    {
      name: "pulse_create",
      description:
        "创建定时/事件/循环任务。llm 任务应优先提供 preGate 与 verifyCommand；interval 任务必须显式说明是否需要门禁。",
      inputSchema: {
        type: "object",
        required: ["id", "prompt"],
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          kind: { type: "string", enum: ["cron", "at", "interval", "adaptive", "event", "manual"] },
          cron: { type: "string" },
          intervalSec: { type: "number" },
          prompt: { type: "string" },
          verifyCommand: { type: "string" },
          model: { type: "string" },
          maxIterations: { type: "number" },
          preGateCommand: { type: "string" },
          preGateTriggerOn: { type: "string", enum: ["non_zero", "zero", "output_changed"] },
          sessionId: { type: "string" },
          workspace: { type: "string", enum: ["repo", "worktree"] },
          driver: { type: "string", enum: ["opencode", "dsh", "generic-cli"] },
          driverCommand: { type: "array", items: { type: "string" } },
          eventType: { type: "string", enum: ["fs", "hook", "webhook", "mcp"] },
          eventPattern: { type: "string" },
          eventPath: { type: "string" },
          digestEveryMin: { type: "number" },
        },
      },
      handler: async (input) => service.createJob(input),
    },
    {
      name: "pulse_list",
      description: "列出任务与健康状态（含 tripped / dormant 提示）。",
      inputSchema: { type: "object", properties: {} },
      handler: async () => service.listJobs(),
    },
    {
      name: "pulse_control",
      description:
        "pause / resume / run / stop / dry-run / retry / trigger-event。retry 支持 from/rerun；trigger-event 用于 mcp 事件源触发。",
      inputSchema: {
        type: "object",
        required: ["action"],
        properties: {
          action: {
            type: "string",
            enum: ["pause", "resume", "run", "stop", "dry-run", "retry", "trigger-event"],
          },
          id: { type: "string" },
          runId: { type: "string" },
          from: { type: "string" },
          rerun: { type: "boolean" },
          jobId: { type: "string" },
        },
      },
      handler: async (input) => service.control(input as unknown as PulseControlInput),
    },
    {
      name: "pulse_logs",
      description: "读取任务执行历史与报错摘要。",
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: { id: { type: "string" }, limit: { type: "number" } },
      },
      handler: async (input) => {
        const id = String(input.id ?? "");
        const limit = Number(input.limit ?? 10);
        return service.logs(id, Number.isFinite(limit) ? limit : 10);
      },
    },
    {
      name: "pulse_doctor",
      description: "自检：心跳、任务可解析性、tripped、依赖二进制、数据库体积。",
      inputSchema: { type: "object", properties: {} },
      handler: async () => service.doctor(),
    },
  ];
}
