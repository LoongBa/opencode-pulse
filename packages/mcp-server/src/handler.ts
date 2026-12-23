import type { PulseToolDefinition } from "@pulse/core";

export interface McpHandlerOptions {
  tools: PulseToolDefinition[];
  version?: string;
}

export interface McpHandler {
  handleLine: (line: string) => Promise<string | null>;
  isInitialized: () => boolean;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function error(id: string | number | null, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
}

function result(id: string | number | null, payload: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result: payload });
}

export function createMcpHandler(options: McpHandlerOptions): McpHandler {
  const version = options.version ?? "2.0.0-rc.2";
  const tools = new Map(options.tools.map((tool) => [tool.name, tool]));
  let initialized = false;

  const handle = async (line: string): Promise<string | null> => {
    let request: JsonRpcRequest;
    try {
      request = JSON.parse(line) as JsonRpcRequest;
    } catch {
      return error(null, -32700, "Parse error");
    }
    if (request.jsonrpc !== "2.0" || typeof request.method !== "string") {
      return error(request.id ?? null, -32600, "Invalid Request");
    }
    const id = request.id ?? null;
    const isNotification = request.id === undefined;
    const method = request.method;

    if (method === "initialize") {
      initialized = true;
      return isNotification
        ? null
        : result(id, {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "opencode-pulse", version },
          });
    }
    if (method === "notifications/initialized") {
      initialized = true;
      return null;
    }
    if (method === "ping") return isNotification ? null : result(id, {});
    if (method === "tools/list") {
      if (!initialized) return error(id, -32002, "Server not initialized");
      return result(id, {
        tools: [...tools.values()].map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      });
    }
    if (method === "tools/call") {
      if (!initialized) return error(id, -32002, "Server not initialized");
      const params = request.params ?? {};
      const name = typeof params.name === "string" ? params.name : "";
      const tool = tools.get(name);
      if (!tool) return error(id, -32602, `Unknown tool: ${name}`);
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      try {
        const value = await tool.handler(args);
        return result(id, {
          content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
          isError: false,
        });
      } catch (err) {
        return result(id, {
          content: [{ type: "text", text: (err as Error).message }],
          isError: true,
        });
      }
    }
    return error(id, -32601, `Method not found: ${method}`);
  };

  return {
    handleLine: async (line: string) => {
      const trimmed = line.trim();
      if (trimmed === "") return null;
      return handle(trimmed);
    },
    isInitialized: () => initialized,
  };
}
