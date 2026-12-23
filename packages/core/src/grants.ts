import type { PulseJob } from "./types.ts";

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

export function shellGrantGranted(job: PulseJob, command: string, workdir: string, repoRoot?: string): boolean {
  const rules = job.grants.shell;
  if (!rules || rules.length === 0) return true;
  const trimmed = command.trim();
  const normalizedWorkdir = workdir.replace(/\\/g, "/");
  for (const rule of rules) {
    if (!globToRegExp(rule.command).test(trimmed)) continue;
    if (rule.cwd) {
      const normalizedRule = rule.cwd.replace(/\\/g, "/");
      const insideRule = normalizedWorkdir.startsWith(normalizedRule);
      const sameRepo = repoRoot !== undefined && normalizedRule.startsWith(repoRoot.replace(/\\/g, "/"));
      if (!insideRule && !sameRepo) continue;
    }
    return true;
  }
  return false;
}

export function networkGrantGranted(job: PulseJob, url: string): boolean {
  const rules = job.grants.network;
  if (!rules || rules.length === 0) return true;
  let host: string;
  try {
    host = new URL(url).host;
  } catch {
    return false;
  }
  return rules.some((rule) => rule.host === host || globToRegExp(rule.host).test(host));
}
