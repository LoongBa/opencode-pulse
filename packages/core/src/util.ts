import { createHash, randomUUID } from "node:crypto";

export const HEAD_LIMIT = 64 * 1024;
export const TAIL_LIMIT = 64 * 1024;

export function truncateKeepEnds(text: string, head = HEAD_LIMIT, tail = TAIL_LIMIT): string {
  if (text.length <= head + tail) return text;
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}\n... [${omitted} 字符已省略] ...\n${text.slice(text.length - tail)}`;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function newId(): string {
  return randomUUID();
}

export interface Deadline {
  signal: AbortSignal;
  timedOut: () => boolean;
  abortedByParent: () => boolean;
  dispose: () => void;
}

export function createDeadline(parent: AbortSignal | undefined, timeoutMs: number): Deadline {
  const controller = new AbortController();
  let timedOut = false;
  let abortedByParent = false;
  const onParentAbort = (): void => {
    abortedByParent = true;
    controller.abort(parent?.reason);
  };
  if (parent) {
    if (parent.aborted) onParentAbort();
    else parent.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("timeout"));
  }, Math.max(1, timeoutMs));
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    abortedByParent: () => abortedByParent,
    dispose: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    },
  };
}

export async function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  spawnError?: string;
}

export interface ExecOptions {
  command: string;
  cwd: string;
  env: Record<string, string>;
  signal?: AbortSignal;
  timeoutSec: number;
}

function shellCommand(command: string): string[] {
  if (process.platform === "win32") return ["cmd.exe", "/d", "/s", "/c", command];
  return ["/bin/sh", "-lc", command];
}

export async function execShell(options: ExecOptions): Promise<ExecResult> {
  const deadline = createDeadline(options.signal, options.timeoutSec * 1000);
  const startedAt = Date.now();
  try {
    const proc = Bun.spawn({
      cmd: shellCommand(options.command),
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdoutPromise = new Response(proc.stdout).text();
    const stderrPromise = new Response(proc.stderr).text();
    const onAbort = (): void => {
      try {
        proc.kill("SIGKILL");
      } catch {
        void 0;
      }
    };
    if (deadline.signal.aborted) onAbort();
    deadline.signal.addEventListener("abort", onAbort, { once: true });
    const exitCode = await proc.exited;
    deadline.signal.removeEventListener("abort", onAbort);
    const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
    return {
      exitCode,
      stdout,
      stderr,
      timedOut: deadline.timedOut(),
      aborted: deadline.abortedByParent(),
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: deadline.timedOut(),
      aborted: deadline.abortedByParent(),
      durationMs: Date.now() - startedAt,
      spawnError: (error as Error).message,
    };
  } finally {
    deadline.dispose();
  }
}

export function buildStepEnv(base: Record<string, string>, extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = { ...base };
  for (const [key, value] of Object.entries(extra)) env[key] = value;
  return env;
}
