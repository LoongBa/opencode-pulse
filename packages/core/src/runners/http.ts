import { writeArtifact } from "../artifacts.ts";
import { networkGrantGranted } from "../grants.ts";
import { redactKnown } from "../redact.ts";
import type { Runner, RunContext, StepOutcome, StepSpec } from "../types.ts";
import { createDeadline, truncateKeepEnds } from "../util.ts";

function getPath(value: unknown, path: string): unknown {
  let current: unknown = value;
  for (const part of path.split(".")) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const index = Number(part);
      if (!Number.isInteger(index)) return undefined;
      current = current[index];
      continue;
    }
    if (typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

export const httpRunner: Runner = {
  kind: "http",
  async execute(step: StepSpec, ctx: RunContext): Promise<StepOutcome> {
    const startedAt = ctx.now();
    if (!step.http) {
      return {
        stepId: step.id,
        runner: "http",
        status: "failed",
        exitCode: null,
        stdout: "",
        stderr: "",
        output: "",
        tokensIn: 0,
        tokensOut: 0,
        durationMs: 0,
        failureClass: "config",
        errorMessage: "http runner 缺少 http 配置",
      };
    }
    if (!networkGrantGranted(ctx.job, step.http.url)) {
      return {
        stepId: step.id,
        runner: "http",
        status: "failed",
        exitCode: null,
        stdout: "",
        stderr: "",
        output: "",
        tokensIn: 0,
        tokensOut: 0,
        durationMs: 0,
        failureClass: "config",
        errorMessage: `host 未包含在 grants.network 白名单内：${step.http.url}`,
      };
    }
    if (ctx.dryRun) {
      return {
        stepId: step.id,
        runner: "http",
        status: "skipped",
        exitCode: null,
        stdout: "",
        stderr: "",
        output: `[dry-run] ${step.http.method ?? "GET"} ${step.http.url}`,
        tokensIn: 0,
        tokensOut: 0,
        durationMs: 0,
        errorMessage: "dry-run",
      };
    }
    const deadline = createDeadline(ctx.signal, step.timeoutSec * 1000);
    try {
      const response = await fetch(step.http.url, {
        method: step.http.method ?? "GET",
        headers: step.http.headers,
        body: step.http.body,
        signal: deadline.signal,
      });
      const rawText = await response.text();
      const text = redactKnown(rawText, ctx.secrets);
      const expected = step.http.expectStatus ?? [];
      const ok = expected.length > 0 ? expected.includes(response.status) : response.status >= 200 && response.status < 300;
      const bodyRef = writeArtifact(ctx.artifactsDir, `${step.id}.body.txt`, text);
      let output = text;
      if (step.http.jsonPath) {
        try {
          const parsed: unknown = JSON.parse(text);
          const value = getPath(parsed, step.http.jsonPath);
          output = value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value);
        } catch {
          output = text;
        }
      }
      return {
        stepId: step.id,
        runner: "http",
        status: ok ? "succeeded" : "failed",
        exitCode: response.status,
        stdout: truncateKeepEnds(text),
        stderr: ok ? "" : `HTTP ${response.status}`,
        output: truncateKeepEnds(output),
        tokensIn: 0,
        tokensOut: 0,
        durationMs: ctx.now() - startedAt,
        failureClass: ok ? undefined : "environment",
        errorMessage: ok ? undefined : `HTTP 状态不符合预期：${response.status}`,
        stdoutRef: bodyRef,
      };
    } catch (error) {
      const timedOut = deadline.timedOut();
      return {
        stepId: step.id,
        runner: "http",
        status: timedOut ? "timeout" : "failed",
        exitCode: null,
        stdout: "",
        stderr: (error as Error).message,
        output: "",
        tokensIn: 0,
        tokensOut: 0,
        durationMs: ctx.now() - startedAt,
        failureClass: "environment",
        errorMessage: timedOut ? `http 超时 ${step.timeoutSec}s` : (error as Error).message,
      };
    } finally {
      deadline.dispose();
    }
  },
};
