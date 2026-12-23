export interface RunnerCapabilities {
  supportsSessionReuse: boolean;
  supportsBusyCheck: boolean;
  supportsTokenUsage: boolean;
  supportsNonInteractive: boolean;
}

export interface DriverRequest {
  prompt: string;
  cwd: string;
  model?: string;
  sessionId?: string;
  resume: boolean;
  timeoutSec: number;
  env: Record<string, string>;
}

export interface DriverResult {
  output: string;
  tokensIn?: number;
  tokensOut?: number;
  sessionId?: string;
  degraded?: string[];
}

export interface DriverExecOptions {
  cwd: string;
  env: Record<string, string>;
  stdin: string;
  timeoutSec: number;
  signal?: AbortSignal;
}

export interface DriverExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type DriverExec = (argv: string[], options: DriverExecOptions) => Promise<DriverExecResult>;

export interface RunnerDriver {
  readonly id: "opencode" | "dsh" | "claude-cli" | "generic-cli";
  readonly capabilities: RunnerCapabilities;
  execute(request: DriverRequest, signal: AbortSignal): Promise<DriverResult>;
}
