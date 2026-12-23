import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunContext } from "./types.ts";

export function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true });
}

export function writeArtifact(dir: string, name: string, content: string): string {
  ensureDir(dir);
  const target = join(dir, name);
  writeFileSync(target, content, { encoding: "utf8" });
  return target;
}

export function stepEnvName(stepId: string, suffix: string): string {
  return `PULSE_STEPS_${stepId.replace(/[^A-Za-z0-9]/g, "_").toUpperCase()}_${suffix}`;
}

export function exposeStepFiles(ctx: RunContext): Record<string, string> {
  const extra: Record<string, string> = {};
  for (const outcome of ctx.outcomes) {
    const base = join(ctx.artifactsDir, outcome.stepId);
    extra[stepEnvName(outcome.stepId, "STDOUT")] = writeArtifact(ctx.artifactsDir, `${outcome.stepId}.stdout.txt`, outcome.stdout);
    extra[stepEnvName(outcome.stepId, "STDERR")] = writeArtifact(ctx.artifactsDir, `${outcome.stepId}.stderr.txt`, outcome.stderr);
    extra[stepEnvName(outcome.stepId, "EXIT_CODE")] = String(outcome.exitCode ?? 1);
    extra[stepEnvName(outcome.stepId, "OUTPUT")] = writeArtifact(ctx.artifactsDir, `${outcome.stepId}.output.txt`, outcome.output);
    extra[stepEnvName(outcome.stepId, "DIR")] = base;
  }
  return extra;
}
