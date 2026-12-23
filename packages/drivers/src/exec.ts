import type { DriverExec, DriverExecOptions, DriverExecResult } from "./types.ts";

export const defaultExec: DriverExec = async (
  argv: string[],
  options: DriverExecOptions,
): Promise<DriverExecResult> => {
  const deadline = new AbortController();
  let timedOut = false;
  const onAbort = (): void => {
    try {
      deadline.abort();
    } catch {
      void 0;
    }
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    deadline.abort();
  }, Math.max(1, options.timeoutSec * 1000));
  try {
    const proc = Bun.spawn({
      cmd: argv,
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdin: new Blob([options.stdin]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdoutPromise = new Response(proc.stdout).text();
    const stderrPromise = new Response(proc.stderr).text();
    const abort = (): void => {
      try {
        proc.kill("SIGKILL");
      } catch {
        void 0;
      }
    };
    deadline.signal.addEventListener("abort", abort, { once: true });
    const code = await proc.exited;
    const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
    return { code, stdout, stderr, timedOut };
  } catch (error) {
    return { code: null, stdout: "", stderr: (error as Error).message, timedOut };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
};

export function extractSessionId(text: string): string | undefined {
  const match = /(?:session[_-]?id|session)\s*[:=]\s*([A-Za-z0-9_-]{6,})/i.exec(text);
  return match ? match[1] : undefined;
}

export function extractTokens(text: string): { tokensIn?: number; tokensOut?: number } {
  const input = /(?:input|prompt)[_\s-]?tokens?\s*[:=]\s*(\d+)/i.exec(text);
  const output = /(?:output|completion)[_\s-]?tokens?\s*[:=]\s*(\d+)/i.exec(text);
  return {
    tokensIn: input ? Number(input[1]) : undefined,
    tokensOut: output ? Number(output[1]) : undefined,
  };
}
