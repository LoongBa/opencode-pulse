import type { DriverExec, DriverRequest, DriverResult, RunnerCapabilities, RunnerDriver } from "./types.ts";

export const GENERIC_CAPABILITIES: RunnerCapabilities = {
  supportsSessionReuse: false,
  supportsBusyCheck: false,
  supportsTokenUsage: false,
  supportsNonInteractive: false,
};

export function renderTemplate(template: string[], request: DriverRequest): string[] {
  const map: Record<string, string> = {
    prompt: request.prompt,
    sessionId: request.sessionId ?? "",
    cwd: request.cwd,
    model: request.model ?? "",
  };
  return template.map((part) => part.replace(/\{(\w+)\}/g, (match, key: string) => map[key] ?? match));
}

export function createGenericCliDriver(options: {
  exec: DriverExec;
  id?: RunnerDriver["id"];
  template: string[];
}): RunnerDriver {
  const template = options.template;
  const drvId = options.id ?? "generic-cli";
  return {
    id: drvId,
    capabilities: GENERIC_CAPABILITIES,
    async execute(request: DriverRequest, signal: AbortSignal): Promise<DriverResult> {
      const argv = renderTemplate(template, request).map((part, index) =>
        index === template.length - 1 && part === "" ? "-" : part,
      );
      const result = await options.exec(argv, {
        cwd: request.cwd,
        env: request.env,
        stdin: request.prompt,
        timeoutSec: request.timeoutSec,
        signal,
      });
      if (result.code !== 0) {
        throw new Error(`${drvId} 退出码 ${result.code ?? "null"}：${result.stderr.slice(-500)}`);
      }
      return { output: result.stdout, degraded: ["session_reuse", "non_interactive"] };
    },
  };
}
