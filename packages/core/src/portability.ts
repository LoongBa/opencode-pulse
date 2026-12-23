import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { jobToYaml, loadJobsFromDirs, validateJob } from "./spec.ts";
import { DISPLAY_MASK, maskSpecForDisplay } from "./redact.ts";
import { readGitInfo } from "./scope.ts";
import type { PulseJob } from "./types.ts";

export interface ExportResult {
  outDir: string;
  written: string[];
  masked: boolean;
}

export function exportJobs(jobs: PulseJob[], outDir: string, raw: boolean): ExportResult {
  if (raw) {
    const repo = readGitInfo(outDir).root;
    if (repo && outDir.replace(/\\/g, "/").startsWith(repo.replace(/\\/g, "/"))) {
      throw new Error("拒绝把 --raw（含真值凭据）导出到 git 工作树内，请选择仓库外目录");
    }
  }
  mkdirSync(outDir, { recursive: true });
  const written: string[] = [];
  for (const job of jobs) {
    const payload = raw ? job : maskSpecForDisplay(job);
    const target = join(outDir, `${job.id}.yaml`);
    writeFileSync(target, jobToYaml(payload as PulseJob), { encoding: "utf8", mode: 0o600 });
    written.push(target);
  }
  return { outDir, written, masked: !raw };
}

export interface ImportResult {
  imported: PulseJob[];
  skipped: Array<{ id: string; reason: string }>;
  errors: Array<{ path: string; errors: string[] }>;
}

export function importJobs(
  dir: string,
  existingIds: Set<string>,
  save: (job: PulseJob) => void,
): ImportResult {
  const loaded = loadJobsFromDirs([dir]);
  const result: ImportResult = { imported: [], skipped: [], errors: loaded.errors };
  for (const job of loaded.jobs) {
    const maskedFields: string[] = [];
    if (job.delivery.webhook?.url?.includes(DISPLAY_MASK)) maskedFields.push("delivery.webhook.url");
    for (const step of job.pipeline) {
      if (step.http?.headers && Object.values(step.http.headers).some((value) => value.includes(DISPLAY_MASK))) {
        maskedFields.push(`pipeline.${step.id}.http.headers`);
      }
    }
    if (maskedFields.length > 0) {
      result.errors.push({
        path: job.sourcePath ?? job.id,
        errors: [`含展示掩码（${maskedFields.join(", ")}），请用 pulse export --raw 重新导出`],
      });
      continue;
    }
    if (existingIds.has(job.id)) {
      result.skipped.push({ id: job.id, reason: "id 已存在（repo 或 home）" });
      continue;
    }
    const check = validateJob(job);
    if (!check.ok || !check.job) {
      result.errors.push({ path: job.sourcePath ?? job.id, errors: check.errors });
      continue;
    }
    save(check.job);
    result.imported.push(check.job);
    existingIds.add(check.job.id);
  }
  return result;
}
