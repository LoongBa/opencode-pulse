import { evaluateCondition } from "./expr.ts";
import { buildScope } from "./scope.ts";
import type { FailureClass, RunContext, Runner, RunnerKind, StepOutcome, StepSpec } from "./types.ts";
import { sleepMs } from "./util.ts";

export interface PipelineHooks {
  recordStep?: (outcome: StepOutcome) => void;
}

export interface PipelineResult {
  steps: StepOutcome[];
  failed: boolean;
  failureClass?: FailureClass;
  gatePassed: boolean | null;
  tokensIn: number;
  tokensOut: number;
  noop: boolean;
  toleratedFailures: number;
}

function cancelled(step: StepSpec, runner: RunnerKind): StepOutcome {
  return {
    stepId: step.id,
    runner,
    status: "skipped",
    exitCode: null,
    stdout: "",
    stderr: "",
    output: "",
    tokensIn: 0,
    tokensOut: 0,
    durationMs: 0,
    failureClass: "user_cancel",
    errorMessage: "run aborted",
  };
}

function skipped(step: StepSpec, reason: string): StepOutcome {
  return {
    stepId: step.id,
    runner: step.runner,
    status: "skipped",
    exitCode: null,
    stdout: "",
    stderr: "",
    output: "",
    tokensIn: 0,
    tokensOut: 0,
    durationMs: 0,
    errorMessage: reason,
  };
}

function backoffMs(kind: "fixed" | "exponential", attempt: number): number {
  const base = kind === "exponential" ? 500 * 2 ** (attempt - 1) : 1000;
  return Math.min(base, 30_000);
}

function dependencySatisfied(outcomes: StepOutcome[], depId: string): boolean {
  const dep = outcomes.find((item) => item.stepId === depId);
  if (!dep) return false;
  if (dep.status === "succeeded") return true;
  if (dep.status === "skipped" && (dep.errorMessage === "resumed" || dep.errorMessage === "dry-run")) return true;
  return false;
}

export async function runPipeline(
  ctx: RunContext,
  runners: Partial<Record<RunnerKind, Runner>>,
  hooks: PipelineHooks = {},
): Promise<PipelineResult> {
  const steps = ctx.job.pipeline;
  const resumeIndex = ctx.skipUntilStep ? steps.findIndex((step) => step.id === ctx.skipUntilStep) : -1;
  let failed = false;
  let failureClass: FailureClass | undefined;
  let gatePassed: boolean | null = null;
  let tokensIn = 0;
  let tokensOut = 0;
  let sawNoop = false;
  let toleratedFailures = 0;

  const record = (outcome: StepOutcome): void => {
    ctx.outcomes.push(outcome);
    hooks.recordStep?.(outcome);
  };

  for (let index = 0; index < steps.length; index++) {
    const step = steps[index];
    if (!step) continue;
    const runner = runners[step.runner];
    if (ctx.signal.aborted) {
      record(cancelled(step, step.runner));
      failed = true;
      failureClass = "user_cancel";
      break;
    }
    if (resumeIndex > index) {
      record(skipped(step, "resumed"));
      continue;
    }
    const deps = step.dependsOn ?? [];
    let depsOk = true;
    for (const dep of deps) {
      if (!dependencySatisfied(ctx.outcomes, dep)) {
        depsOk = false;
        break;
      }
    }
    if (!depsOk) {
      record(skipped(step, "dependency_not_satisfied"));
      continue;
    }
    if (step.when) {
      let condition = false;
      try {
        condition = evaluateCondition(step.when, buildScope(ctx));
      } catch (error) {
        const outcome: StepOutcome = {
          ...skipped(step, "when_error"),
          status: "failed",
          failureClass: "config",
          errorMessage: `when 表达式错误：${(error as Error).message}`,
        };
        record(outcome);
        failed = true;
        failureClass = "config";
        break;
      }
      if (!condition) {
        record(skipped(step, "when_false"));
        continue;
      }
    }
    if (!runner) {
      const outcome: StepOutcome = {
        ...skipped(step, "runner_missing"),
        status: "failed",
        failureClass: "config",
        errorMessage: `未注册 runner："${step.runner}"`,
      };
      record(outcome);
      failed = true;
      failureClass = "config";
      break;
    }

    const retry = step.retry ?? { max: 0, backoff: "fixed", onFail: "abort" };
    const maxAttempts = step.sideEffect ? 1 : 1 + Math.max(0, retry.max);
    let outcome: StepOutcome | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        outcome = await runner.execute(step, ctx);
      } catch (error) {
        outcome = {
          stepId: step.id,
          runner: step.runner,
          status: "failed",
          exitCode: null,
          stdout: "",
          stderr: (error as Error).message,
          output: "",
          tokensIn: 0,
          tokensOut: 0,
          durationMs: 0,
          failureClass: "host",
          errorMessage: `runner 异常：${(error as Error).message}`,
        };
      }
      if (outcome.status === "succeeded") break;
      if (attempt < maxAttempts) {
        try {
          await sleepMs(backoffMs(retry.backoff, attempt), ctx.signal);
        } catch {
          break;
        }
      }
    }
    if (!outcome) continue;
    record(outcome);
    tokensIn += outcome.tokensIn;
    tokensOut += outcome.tokensOut;
    if (outcome.output.includes("[PULSE_NOOP]")) sawNoop = true;

    if (step.gate && outcome.status !== "skipped") gatePassed = outcome.status === "succeeded";

    if (outcome.status !== "succeeded" && outcome.status !== "skipped") {
      if (retry.onFail === "continue") {
        toleratedFailures += 1;
        continue;
      }
      failed = true;
      failureClass = outcome.failureClass ?? (outcome.status === "timeout" ? "environment" : "gate");
      break;
    }
  }

  return {
    steps: ctx.outcomes,
    failed,
    failureClass,
    gatePassed,
    tokensIn,
    tokensOut,
    noop: sawNoop && !failed,
    toleratedFailures,
  };
}
