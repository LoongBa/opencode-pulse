import { sha256Hex, truncateKeepEnds } from "./util.ts";
import { execShell } from "./util.ts";
import type { PreGateSpec, RunContext } from "./types.ts";

export interface PreGateResult {
  hit: boolean;
  reason: string;
  exitCode: number | null;
  stdout: string;
  timedOut: boolean;
  nextHash?: { key: string; value: string };
  tokensIn?: number;
  tokensOut?: number;
}

function cacheKey(ctx: RunContext): string {
  return `pregate:${ctx.job.id}`;
}

export async function runPreGate(
  spec: PreGateSpec,
  ctx: RunContext,
  exec: typeof execShell = execShell,
): Promise<PreGateResult> {
  if (spec.kind === "llm") {
    if (!ctx.llm) {
      return { hit: false, reason: "pregate_llm_unavailable", exitCode: null, stdout: "", timedOut: false };
    }
    try {
      const response = await ctx.llm.run({
        prompt: spec.prompt,
        model: spec.model?.primary,
        cwd: ctx.workdir,
        env: ctx.env,
        signal: ctx.signal,
        timeoutSec: spec.timeoutSec,
      });
      const stdout = response.output ?? "";
      const pass = /\bPASS\b/i.test(stdout) && !/\bFAIL\b/i.test(stdout);
      return {
        hit: pass,
        reason: pass ? "pregate_llm_pass" : "pregate_llm_fail",
        exitCode: null,
        stdout: truncateKeepEnds(stdout, 2000, 2000),
        timedOut: false,
        tokensIn: response.tokensIn,
        tokensOut: response.tokensOut,
      };
    } catch (error) {
      return {
        hit: false,
        reason: `pregate_llm_error: ${(error as Error).message}`,
        exitCode: null,
        stdout: "",
        timedOut: false,
      };
    }
  }
  const result = await exec({
    command: spec.command,
    cwd: ctx.workdir,
    env: ctx.env,
    signal: ctx.signal,
    timeoutSec: spec.timeoutSec,
  });
  const stdout = result.stdout ?? "";
  if (result.spawnError) {
    return { hit: false, reason: `pregate_spawn_error: ${result.spawnError}`, exitCode: null, stdout: "", timedOut: false };
  }
  if (result.timedOut) {
    return { hit: false, reason: "pregate_timeout", exitCode: result.exitCode, stdout: stdout, timedOut: true };
  }
  if (spec.triggerOn === "non_zero") {
    const hit = result.exitCode !== 0;
    return {
      hit,
      reason: hit ? "pregate_exit_non_zero" : "pregate_exit_zero",
      exitCode: result.exitCode,
      stdout,
      timedOut: false,
    };
  }
  if (spec.triggerOn === "zero") {
    const hit = result.exitCode === 0;
    return {
      hit,
      reason: hit ? "pregate_exit_zero" : "pregate_exit_non_zero",
      exitCode: result.exitCode,
      stdout,
      timedOut: false,
    };
  }
  const current = sha256Hex(stdout.trim());
  const key = cacheKey(ctx);
  const previous = ctx.kv.get(key);
  const hit = previous !== current;
  return {
    hit,
    reason: hit ? "pregate_output_changed" : "pregate_output_unchanged",
    exitCode: result.exitCode,
    stdout: truncateKeepEnds(stdout, 2000, 2000),
    timedOut: false,
    nextHash: hit ? { key, value: current } : undefined,
  };
}
