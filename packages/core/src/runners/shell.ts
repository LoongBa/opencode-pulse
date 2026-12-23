import { exposeStepFiles, writeArtifact } from "../artifacts.ts";
import { shellGrantGranted } from "../grants.ts";
import { fingerprint } from "../fingerprint.ts";
import { redactKnown } from "../redact.ts";
import type { Runner, RunContext, StepOutcome, StepSpec } from "../types.ts";
import { execShell, truncateKeepEnds } from "../util.ts";

function baseEnv(ctx: RunContext, step: StepSpec): Record<string, string> {
  return {
    ...ctx.env,
    ...exposeStepFiles(ctx),
    PULSE_RUN_ID: ctx.runId,
    PULSE_JOB_ID: ctx.job.id,
    PULSE_ATTEMPT: String(ctx.attemptNo),
    PULSE_STEP_ID: step.id,
    PULSE_ARTIFACTS_DIR: ctx.artifactsDir,
    PULSE_WORKDIR: ctx.workdir,
  };
}

export const shellRunner: Runner = {
  kind: "shell",
  async execute(step: StepSpec, ctx: RunContext): Promise<StepOutcome> {
    const startedAt = ctx.now();
    if (!step.command) {
      return {
        stepId: step.id,
        runner: "shell",
        status: "failed",
        exitCode: null,
        stdout: "",
        stderr: "",
        output: "",
        tokensIn: 0,
        tokensOut: 0,
        durationMs: 0,
        failureClass: "config",
        errorMessage: "shell runner 缺少 command",
      };
    }
    if (!shellGrantGranted(ctx.job, step.command, ctx.workdir, ctx.repoRoot)) {
      return {
        stepId: step.id,
        runner: "shell",
        status: "failed",
        exitCode: null,
        stdout: "",
        stderr: "",
        output: "",
        tokensIn: 0,
        tokensOut: 0,
        durationMs: 0,
        failureClass: "config",
        errorMessage: `命令未包含在 grants.shell 白名单内：${step.command}`,
      };
    }
    if (ctx.dryRun) {
      return {
        stepId: step.id,
        runner: "shell",
        status: "skipped",
        exitCode: null,
        stdout: "",
        stderr: "",
        output: `[dry-run] ${step.command}`,
        tokensIn: 0,
        tokensOut: 0,
        durationMs: 0,
        errorMessage: "dry-run",
      };
    }
    const result = await execShell({
      command: step.command,
      cwd: ctx.workdir,
      env: baseEnv(ctx, step),
      signal: ctx.signal,
      timeoutSec: step.timeoutSec,
    });
    const stdout = redactKnown(result.stdout, ctx.secrets);
    const stderr = redactKnown(result.stderr, ctx.secrets);
    const stdoutRef = writeArtifact(ctx.artifactsDir, `${step.id}.stdout.txt`, stdout);
    const stderrRef = writeArtifact(ctx.artifactsDir, `${step.id}.stderr.txt`, stderr);
    const status: StepOutcome["status"] = result.timedOut
      ? "timeout"
      : result.exitCode === 0
        ? "succeeded"
        : "failed";
    return {
      stepId: step.id,
      runner: "shell",
      status,
      exitCode: result.exitCode,
      stdout: truncateKeepEnds(stdout),
      stderr: truncateKeepEnds(stderr),
      output: truncateKeepEnds(stdout),
      tokensIn: 0,
      tokensOut: 0,
      durationMs: ctx.now() - startedAt,
      failureClass: status === "succeeded" ? undefined : "environment",
      errorMessage:
        status === "succeeded"
          ? undefined
          : result.spawnError ?? (result.timedOut ? `超时 ${step.timeoutSec}s` : `exit ${result.exitCode}`),
      stdoutRef,
      stderrRef,
    };
  },
};

export function shellErrorFingerprint(outcome: StepOutcome): string | undefined {
  if (outcome.status === "succeeded") return undefined;
  const text = `${outcome.stderr}\n${outcome.stdout}`.trim();
  if (text === "") return undefined;
  return fingerprint(text);
}
