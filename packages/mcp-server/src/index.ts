import { createPulseTools } from "@pulse/core";
import { createMcpHandler } from "./handler.ts";
import { createHttpToolService } from "./service-http.ts";

export * from "./handler.ts";
export * from "./service-http.ts";

export function createDaemonMcp(options: { baseUrl: string; token: string; fetchImpl?: typeof fetch }) {
  const service = createHttpToolService(options);
  const tools = createPulseTools(service);
  return { tools, handler: createMcpHandler({ tools }) };
}
