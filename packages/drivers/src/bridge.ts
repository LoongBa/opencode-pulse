import type { LlmBridge, LlmRequest, LlmResponse } from "@pulse/core";
import type { DriverResult, RunnerDriver } from "./types.ts";

export interface DriverBridgeOptions {
  driver: RunnerDriver;
  log?: (event: string, fields?: Record<string, unknown>) => void;
}

function wantsResume(request: LlmRequest): boolean {
  return request.session === "reuse" || request.session === "named" || request.session === "inherit";
}

export function createDriverBridge(options: DriverBridgeOptions): LlmBridge {
  const { driver } = options;
  return {
    async run(request: LlmRequest): Promise<LlmResponse> {
      const degraded: string[] = [];
      let resume = wantsResume(request);
      if (resume && !request.sessionId) {
        resume = false;
        degraded.push("session_missing");
        options.log?.("driver.capability_degraded", { driver: driver.id, capability: "session_missing" });
      }
      if (resume && !driver.capabilities.supportsSessionReuse) {
        resume = false;
        degraded.push("session_reuse");
        options.log?.("driver.capability_degraded", { driver: driver.id, capability: "session_reuse" });
      }
      if (!driver.capabilities.supportsNonInteractive) {
        degraded.push("non_interactive");
        options.log?.("driver.capability_degraded", { driver: driver.id, capability: "non_interactive" });
      }
      const result: DriverResult = await driver.execute(
        {
          prompt: request.prompt,
          cwd: request.cwd ?? process.cwd(),
          model: request.model,
          sessionId: resume ? request.sessionId : undefined,
          resume,
          timeoutSec: request.timeoutSec ?? 300,
          env: request.env ?? {},
        },
        request.signal,
      );
      return {
        output: result.output,
        tokensIn: driver.capabilities.supportsTokenUsage ? (result.tokensIn ?? 0) : 0,
        tokensOut: driver.capabilities.supportsTokenUsage ? (result.tokensOut ?? 0) : 0,
        sessionId: resume ? (result.sessionId ?? request.sessionId) : result.sessionId,
      };
    },
  };
}
