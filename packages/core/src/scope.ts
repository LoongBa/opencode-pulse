import { evaluate, type ExprScope } from "./expr.ts";
import { getZonedParts, windowContains } from "./zoned.ts";
import type { RunContext } from "./types.ts";

export interface GitInfo {
  branch: string;
  dirty: boolean;
  headHash: string;
  root: string;
}

export function readGitInfo(workdir: string): GitInfo {
  const run = (args: string[]): string => {
    try {
      const proc = Bun.spawnSync({ cmd: ["git", ...args], cwd: workdir, stderr: "pipe", stdout: "pipe" });
      if (proc.exitCode !== 0) return "";
      return proc.stdout.toString().trim();
    } catch {
      return "";
    }
  };
  const branch = run(["rev-parse", "--abbrev-ref", "HEAD"]);
  const headHash = run(["rev-parse", "HEAD"]);
  const status = run(["status", "--porcelain"]);
  const root = run(["rev-parse", "--show-toplevel"]);
  return { branch, dirty: status.length > 0, headHash, root };
}

export function weekdayIso(now: number): number {
  const day = new Date(now).getDay();
  return day === 0 ? 7 : day;
}

export function buildScope(ctx: RunContext, extra?: Record<string, unknown>): ExprScope {
  const steps: Record<string, unknown> = {};
  for (const outcome of ctx.outcomes) {
    steps[outcome.stepId] = {
      exitCode: outcome.exitCode,
      status: outcome.status,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      output: outcome.output,
      tokens: outcome.tokensIn + outcome.tokensOut,
    };
  }
  const date = new Date(ctx.startedAt);
  const kv = new Proxy(
    {},
    {
      get: (_target, key: string) => ctx.kv.get(key) ?? undefined,
    },
  ) as Record<string, unknown>;
  const scope: ExprScope = {
    now: ctx.startedAt,
    weekday: weekdayIso(ctx.startedAt),
    hour: date.getHours(),
    minute: date.getMinutes(),
    date: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`,
    env: Object.fromEntries(
      Object.entries(ctx.env).filter(([key]) => !/(token|secret|passw|api[_-]?key|authorization)/i.test(key)),
    ),
    job: { id: ctx.job.id, name: ctx.job.name },
    steps,
    kv,
    tokens: ctx.outcomes.reduce((sum, item) => sum + item.tokensIn + item.tokensOut, 0),
  };
  if (extra) {
    for (const [key, value] of Object.entries(extra)) scope[key] = value;
  }
  return scope;
}

export function maintenanceWindowActive(window: string, now: number, zone?: string): boolean {
  return windowContains(window, getZonedParts(now, zone));
}

const TEMPLATE_PATTERN = /\{\{\s*([^{}]+?)\s*\}\}/g;

export function renderTemplate(template: string, ctx: RunContext): string {
  return template.replace(TEMPLATE_PATTERN, (match, expression: string) => {
    try {
      const value = evaluate(expression, buildScope(ctx));
      if (value === null || value === undefined) return "";
      if (Array.isArray(value)) return value.join(",");
      return String(value);
    } catch {
      return match;
    }
  });
}
