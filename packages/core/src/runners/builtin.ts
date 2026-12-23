import { evaluate } from "../expr.ts";
import { buildScope } from "../scope.ts";
import type { Runner, RunContext, StepOutcome, StepSpec } from "../types.ts";
import { sleepMs } from "../util.ts";

function outcome(step: StepSpec, patch: Partial<StepOutcome>): StepOutcome {
  return {
    stepId: step.id,
    runner: "builtin",
    status: "succeeded",
    exitCode: 0,
    stdout: "",
    stderr: "",
    output: "",
    tokensIn: 0,
    tokensOut: 0,
    durationMs: 0,
    ...patch,
  };
}

export const builtinRunner: Runner = {
  kind: "builtin",
  async execute(step: StepSpec, ctx: RunContext): Promise<StepOutcome> {
    const command = (step.command ?? "").trim();
    if (command === "") {
      return outcome(step, { status: "failed", exitCode: 1, failureClass: "config", errorMessage: "builtin 缺少 command" });
    }
    if (ctx.dryRun) {
      return outcome(step, { status: "skipped", exitCode: null, output: `[dry-run] ${command}`, errorMessage: "dry-run" });
    }
    const [verb, ...rest] = command.split(/\s+/);
    const payload = rest.join(" ");
    if (verb === "echo") {
      return outcome(step, { stdout: payload, output: payload });
    }
    if (verb === "sleep") {
      const seconds = Number(payload);
      if (!Number.isFinite(seconds) || seconds < 0) {
        return outcome(step, { status: "failed", exitCode: 1, failureClass: "config", errorMessage: `sleep 参数非法：${payload}` });
      }
      try {
        await sleepMs(seconds * 1000, ctx.signal);
      } catch {
        return outcome(step, { status: "timeout", exitCode: null, failureClass: "environment", errorMessage: "aborted" });
      }
      return outcome(step, { output: `slept ${seconds}s` });
    }
    if (verb === "fail") {
      return outcome(step, {
        status: "failed",
        exitCode: 1,
        stderr: payload || "builtin fail",
        failureClass: "environment",
        errorMessage: payload || "builtin fail",
      });
    }
    if (verb === "assert") {
      let passed = false;
      try {
        passed = Boolean(evaluate(payload, buildScope(ctx)));
      } catch (error) {
        return outcome(step, {
          status: "failed",
          exitCode: 1,
          stderr: (error as Error).message,
          failureClass: "config",
          errorMessage: `assert 表达式错误：${(error as Error).message}`,
        });
      }
      return outcome(step, {
        status: passed ? "succeeded" : "failed",
        exitCode: passed ? 0 : 1,
        output: passed ? "true" : "false",
        failureClass: passed ? undefined : "gate",
        errorMessage: passed ? undefined : `断言失败：${payload}`,
      });
    }
    return outcome(step, {
      status: "failed",
      exitCode: 1,
      failureClass: "config",
      errorMessage: `未知 builtin 指令："${verb}"（支持 echo / sleep / fail / assert）`,
    });
  },
};
