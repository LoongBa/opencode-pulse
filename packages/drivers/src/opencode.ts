import { extractSessionId, extractTokens } from "./exec.ts";
import type { DriverExec, DriverRequest, DriverResult, RunnerCapabilities, RunnerDriver } from "./types.ts";

export const OPENCODE_CAPABILITIES: RunnerCapabilities = {
  supportsSessionReuse: true,
  supportsBusyCheck: false,
  supportsTokenUsage: false,
  supportsNonInteractive: true,
};

export function buildOpenCodeArgv(request: DriverRequest): string[] {
  const argv = ["opencode", "run"];
  if (request.resume && request.sessionId) argv.push("--session", request.sessionId);
  if (request.model) argv.push("--model", request.model);
  argv.push("-");
  return argv;
}

export interface DriverFactoryOptions {
  exec: DriverExec;
  bin?: string;
}

export function createOpenCodeDriver(options: DriverFactoryOptions): RunnerDriver {
  const bin = options.bin ?? "opencode";
  return {
    id: "opencode",
    capabilities: OPENCODE_CAPABILITIES,
    async execute(request: DriverRequest, signal: AbortSignal): Promise<DriverResult> {
      const argv = buildOpenCodeArgv(request);
      argv[0] = bin;
      const result = await options.exec(argv, {
        cwd: request.cwd,
        env: request.env,
        stdin: request.prompt,
        timeoutSec: request.timeoutSec,
        signal,
      });
      if (result.code !== 0) {
        throw new Error(`opencode 退出码 ${result.code ?? "null"}：${result.stderr.slice(-500)}`);
      }
      const tokens = extractTokens(result.stdout);
      return {
        output: result.stdout,
        sessionId: extractSessionId(result.stdout) ?? request.sessionId,
        tokensIn: tokens.tokensIn,
        tokensOut: tokens.tokensOut,
        degraded: request.model ? [] : [],
      };
    },
  };
}
