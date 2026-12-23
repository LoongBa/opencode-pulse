import { extractSessionId, extractTokens } from "./exec.ts";
import type { DriverExec, DriverRequest, DriverResult, RunnerCapabilities, RunnerDriver } from "./types.ts";

export const DSH_CAPABILITIES: RunnerCapabilities = {
  supportsSessionReuse: true,
  supportsBusyCheck: false,
  supportsTokenUsage: false,
  supportsNonInteractive: true,
};

export function buildDshArgv(request: DriverRequest, bin = "dsh"): string[] {
  const argv = [bin, "--profile", "headless"];
  if (request.resume && request.sessionId) argv.push("--resume", request.sessionId);
  if (request.model) argv.push("--model", request.model);
  argv.push("--prompt", "-");
  return argv;
}

export function createDshDriver(options: { exec: DriverExec; bin?: string }): RunnerDriver {
  const bin = options.bin ?? "dsh";
  return {
    id: "dsh",
    capabilities: DSH_CAPABILITIES,
    async execute(request: DriverRequest, signal: AbortSignal): Promise<DriverResult> {
      const argv = buildDshArgv(request, bin);
      const result = await options.exec(argv, {
        cwd: request.cwd,
        env: {
          ...request.env,
          ...(process.env.DSH_PERMISSION_MODE ? { DSH_PERMISSION_MODE: process.env.DSH_PERMISSION_MODE } : {}),
        },
        stdin: request.prompt,
        timeoutSec: request.timeoutSec,
        signal,
      });
      if (result.code !== 0) {
        throw new Error(`dsh 退出码 ${result.code ?? "null"}：${result.stderr.slice(-500)}`);
      }
      const tokens = extractTokens(result.stdout);
      return {
        output: result.stdout,
        sessionId: extractSessionId(result.stdout) ?? request.sessionId,
        tokensIn: tokens.tokensIn,
        tokensOut: tokens.tokensOut,
      };
    },
  };
}
