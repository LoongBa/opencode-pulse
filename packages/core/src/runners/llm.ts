import { writeArtifact } from "../artifacts.ts";
import { redactKnown } from "../redact.ts";
import { renderTemplate } from "../scope.ts";
import type { Runner, RunContext, StepOutcome, StepSpec } from "../types.ts";
import { createDeadline, truncateKeepEnds } from "../util.ts";

export const NOOP_MARKER = "[PULSE_NOOP]";

export const llmRunner: Runner = {
  kind: "llm",
  async execute(step: StepSpec, ctx: RunContext): Promise<StepOutcome> {
    const startedAt = ctx.now();
    if (!step.prompt) {
      return {
        stepId: step.id,
        runner: "llm",
        status: "failed",
        exitCode: null,
        stdout: "",
        stderr: "",
        output: "",
        tokensIn: 0,
        tokensOut: 0,
        durationMs: 0,
        failureClass: "config",
        errorMessage: "llm runner 缺少 prompt",
      };
    }
    const prompt = renderTemplate(step.prompt, ctx);
    if (ctx.dryRun) {
      return {
        stepId: step.id,
        runner: "llm",
        status: "skipped",
        exitCode: null,
        stdout: "",
        stderr: "",
        output: truncateKeepEnds(prompt, 2000, 2000),
        tokensIn: 0,
        tokensOut: 0,
        durationMs: 0,
        errorMessage: "dry-run",
      };
    }
    if (!ctx.llm) {
      return {
        stepId: step.id,
        runner: "llm",
        status: "failed",
        exitCode: null,
        stdout: "",
        stderr: "",
        output: "",
        tokensIn: 0,
        tokensOut: 0,
        durationMs: 0,
        failureClass: "environment",
        errorMessage: "未注入 LlmBridge（v1.0 需由宿主适配层提供）",
      };
    }
    const deadline = createDeadline(ctx.signal, step.timeoutSec * 1000);
    try {
      const response = await ctx.llm.run({
        prompt,
        model: step.model?.primary,
        session: step.session,
        sessionId: step.sessionId,
        allowedTools: step.allowedTools,
        cwd: ctx.workdir,
        timeoutSec: step.timeoutSec,
        env: ctx.env,
        signal: deadline.signal,
      });
      const safeOutput = redactKnown(response.output, ctx.secrets);
      const outputRef = writeArtifact(ctx.artifactsDir, `${step.id}.output.txt`, safeOutput);
      const noop = safeOutput.includes(NOOP_MARKER);
      return {
        stepId: step.id,
        runner: "llm",
        status: "succeeded",
        exitCode: 0,
        stdout: truncateKeepEnds(safeOutput),
        stderr: "",
        output: truncateKeepEnds(safeOutput),
        tokensIn: response.tokensIn,
        tokensOut: response.tokensOut,
        durationMs: ctx.now() - startedAt,
        errorMessage: noop ? NOOP_MARKER : undefined,
        stdoutRef: outputRef,
        sessionId: response.sessionId,
      };
    } catch (error) {
      const timedOut = deadline.timedOut();
      const message = (error as Error).message;
      const configLike = /ENOENT|not found|cannot find|缺少|未找到/i.test(message);
      return {
        stepId: step.id,
        runner: "llm",
        status: timedOut ? "timeout" : "failed",
        exitCode: null,
        stdout: "",
        stderr: message,
        output: "",
        tokensIn: 0,
        tokensOut: 0,
        durationMs: ctx.now() - startedAt,
        failureClass: configLike ? "config" : "model",
        errorMessage: timedOut ? `llm 超时 ${step.timeoutSec}s` : message,
      };
    } finally {
      deadline.dispose();
    }
  },
};
