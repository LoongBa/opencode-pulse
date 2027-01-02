import { existsSync, rmSync, statSync } from "node:fs";
import { Database } from "bun:sqlite";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  Store,
  computeNextDue,
  createLoopJob,
  describeCron,
  executeJob,
  jobToYaml,
  loadJobsFromDirs,
  getZonedParts,
  nextCronRuns,
  redactKnown,
  dayStart,
  saveJobFile,
  shellRunner,
  builtinRunner,
  httpRunner,
  llmRunner,
  createGovernedNotifier,
  installGitHook,
  createJobFromTemplate,
  collectDriverBinaries,
  pruneMissingJobs,
  syncExposures,
  listTemplates,
  exportJobs,
  importJobs,
  removeGitHook,
  resolveRepoRoot,
  validateJob,
  parseJobYaml,
  fetchWithRetry,
} from "@pulse/core";
import type { EngineDeps, PulseJob, RunRecord, RunnerKind, StepRecord } from "@pulse/core";
import { daemonEntryPath, installService, serviceSpecFor } from "../../daemon/src/install.ts";
import { buildDriverForJob, createDriverBridge, defaultExec } from "@pulse/drivers";
import { loadOrCreateToken, startDaemon } from "../../daemon/src/server.ts";

const HOME = process.env.PULSE_HOME ?? join(homedir(), ".config", "opencode", "pulse");
const DB_PATH = process.env.PULSE_DB ?? join(HOME, "pulse.db");
const JOBS_DIR = join(HOME, "jobs");
const ARTIFACTS = join(HOME, "artifacts");
const REPO_JOBS_DIR = join(process.cwd(), ".pulse", "jobs");

const secrets = (process.env.PULSE_SECRETS ?? "").split(",").filter((item) => item.trim().length >= 4);

function log(level: string, event: string, fields?: Record<string, unknown>): void {
  const payload = fields ? ` ${JSON.stringify(fields)}` : "";
  process.stderr.write(`${new Date().toISOString()} ${level} ${event}${redactKnown(payload, secrets)}\n`);
}

function loadJobs(): { jobs: PulseJob[]; errors: Array<{ path: string; errors: string[] }> } {
  return loadJobsFromDirs([REPO_JOBS_DIR, JOBS_DIR]);
}

function loadJobsReconciled(store: Store): { jobs: PulseJob[]; errors: Array<{ path: string; errors: string[] }> } {
  pruneMissingJobs(store, [REPO_JOBS_DIR, JOBS_DIR], log);
  const result = loadJobs();
  syncExposures(store, result.jobs, Date.now());
  return result;
}

function sync(jobs: PulseJob[], store: Store, now: number): void {
  for (const job of jobs) store.upsertJob(job, jobToYaml(job), computeNextDue(job, now), now);
}

function engineDeps(store: Store): EngineDeps {
  const runners: Partial<Record<RunnerKind, typeof shellRunner>> = {
    shell: shellRunner,
    builtin: builtinRunner,
    http: httpRunner,
    llm: llmRunner,
  };
  return {
    now: () => Date.now(),
    store,
    runners,
    log,
    notify: createGovernedNotifier({ store, log, now: () => Date.now(), secrets }),
    llmFor: (job) => {
      const selection = buildDriverForJob(job, defaultExec);
      if (selection.error || !selection.driver) return { error: selection.error ?? "driver 未解析" };
      const bridgeLog = (event: string, fields?: Record<string, unknown>): void => log("info", event, fields);
      return { bridge: createDriverBridge({ driver: selection.driver, log: bridgeLog }) };
    },
    workdir: () => process.cwd(),
    artifactsRoot: ARTIFACTS,
    env: process.env as Record<string, string>,
    secrets,
  };
}

function pad(text: string, width: number): string {
  if (text.length >= width) return text.slice(0, width);
  return text + " ".repeat(width - text.length);
}

function formatTime(ms: number | null): string {
  if (ms === null) return "-";
  const date = new Date(ms);
  const pad2 = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

function printJobTable(jobs: PulseJob[], store: Store, now: number): void {
  process.stdout.write(
    `${pad("ID", 22)}${pad("NAME", 20)}${pad("KIND", 10)}${pad("STATUS", 10)}${pad("NEXT", 21)}${pad("TODAY TOKENS", 12)}\n`,
  );
  for (const job of jobs) {
    const row = store.getJobRow(job.id);
    const status = row?.status ?? job.status;
    const next = row?.next_due_at ?? computeNextDue(job, now);
    const tokens = store.sumTokensSince(job.id, dayStart(now, job.trigger.timezone));
    process.stdout.write(
      `${pad(job.id, 22)}${pad(job.name, 20)}${pad(job.trigger.kind, 10)}${pad(status, 10)}${pad(formatTime(next), 21)}${pad(String(tokens), 12)}\n`,
    );
  }
}

function printRuns(runs: RunRecord[], store: Store): void {
  if (runs.length === 0) {
    process.stdout.write("(无运行记录)\n");
    return;
  }
  process.stdout.write(
    `${pad("RUN", 10)}${pad("STATUS", 11)}${pad("ATTEMPT", 9)}${pad("STARTED", 21)}${pad("TOKENS", 8)}${pad("SUMMARY", 40)}\n`,
  );
  for (const run of runs) {
    process.stdout.write(
      `${pad(run.id.slice(0, 8), 10)}${pad(run.status, 11)}${pad(String(run.attemptNo), 9)}${pad(formatTime(run.startedAt), 21)}${pad(String(run.tokensIn + run.tokensOut), 8)}${pad(redactKnown(run.summary ?? "", secrets), 40)}\n`,
    );
    const steps: StepRecord[] = store.listSteps(run.id);
    for (const step of steps) {
      process.stdout.write(
        `  ${pad(step.stepId, 14)}${pad(step.status, 10)}${pad(`exit=${step.exitCode ?? "-"}`, 10)}${pad(`${step.durationMs}ms`, 10)}${step.errorMessage ?? ""}\n`,
      );
    }
  }
}

function usage(): void {
  process.stdout.write(
    [
      "用法：pulse <command>",
      "",
      "  list                                列出任务与状态",
      "  status                              汇总状态与心跳",
      "  add <file.yaml>                     校验并纳入任务目录",
      "  new-loop --every 3m --verify \"cmd\" --max 8 <prompt>",
      "  new [--template <name>] [--id <id>] [--list]  从内置模板创建任务",
      "  export --out <dir> [--raw]         导出任务（默认脱敏，不可回灌）",
      "  import <dir>                        导入任务（同名跳过）",
      "  notifications [unacked] [--limit N] [--ack <id>]  通知列表 / ACK",
      "  maintenance [--vacuum] [--days 30]  清理过期 runs/通知，可选 VACUUM",
      "  stats                               运行概览（daemon 或本地只读库）",
      "  mcp                                 以 stdio 运行 MCP 服务（需 daemon 已启动）",
      "  run <job-id> [--dry]                立即执行（--dry 不执行副作用）",
      "  logs <job-id> [limit]               运行历史与步骤",
      "  usage [--by job|day] [--days 7] [--tz <zone>] [--json]  用量报表（tokens，不是成本）",
      "  retry <run-id> [--from step] [--rerun]",
      "  explain \"<cron>\" [--tz Asia/Shanghai]  解释表达式与未来 5 次触发",
      "  doctor                              环境与任务自检",
      "  daemon start|stop|install [--apply]|status pulsed（start=前台，install=后台保活）",
      "  bg spawn --prompt <text> --session <ses_id> [--key k] [--mode single|multi] [--deadline 30]",
      "  bg list [--session <ses_id>] [--status a,b]   后台任务列表",
      "  bg inbox --session <ses_id>                  补收未读终态结果（并标记已读）",
      "  bg receipts <task-id>                        任务 + 回传 + 台账",
      "  bg cancel <task-id>",
      "  bg thread <thread-id>                        一条任务链的全部任务与终态",
      "  bg notices --session <ses_id>                通知台账（含 wake:none 的 inbox-only）",
      "  bg extract <payload-id> [--kind diff|head]   把 diff 落文件，只回路径",
      "  mail send --to <app|oc:ses_id> [--from app] --text \"...\"   跨应用投递一条消息",
      "  mail pull [--app deveco] [--limit 20] [--peek 1]            拉取并标记已读（--peek 不标记）",
      "  mail counts                          各应用未读数",
      "  hook install|remove [--hook pre-push|post-commit] [--job <id>]  安装 git 钩子",
      "",
    ].join("\n"),
  );
}

function parseFlags(argv: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
      continue;
    }
    positional.push(arg);
  }
  return { positional, flags };
}

async function cmdList(store: Store, now: number): Promise<number> {
  const { jobs, errors } = loadJobsReconciled(store);
  for (const error of errors) process.stderr.write(`job 加载失败 ${error.path}: ${error.errors.join("; ")}\n`);
  sync(jobs, store, now);
  printJobTable(jobs, store, now);
  return errors.length === 0 ? 0 : 1;
}

async function cmdStatus(store: Store, now: number): Promise<number> {
  const { jobs } = loadJobsReconciled(store);
  sync(jobs, store, now);
  const rows = store.listJobRows();
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.status, (counts.get(row.status) ?? 0) + 1);
  const heartbeat = store.kvGet("heartbeat_at");
  const age = heartbeat ? Math.round((now - Number(heartbeat)) / 1000) : null;
  process.stdout.write(`任务总数：${rows.length}\n`);
  for (const [status, count] of counts) process.stdout.write(`  ${status}: ${count}\n`);
  process.stdout.write(`心跳：${age === null ? "无（v1.0 为按需执行，无常驻进程）" : `${age}s 前`}\n`);
  const recent = store.listRecentRuns(5);
  process.stdout.write("\n最近运行：\n");
  printRuns(recent, store);
  return 0;
}

async function cmdAdd(path: string, store: Store, now: number): Promise<number> {
  if (!existsSync(path)) {
    process.stderr.write(`文件不存在：${path}\n`);
    return 2;
  }
  const text = await Bun.file(path).text();
  const result = parseJobYaml(text);
  if (!result.ok || !result.job) {
    process.stderr.write(`校验失败：\n- ${result.errors.join("\n- ")}\n`);
    return 1;
  }
  const saved = saveJobFile(JOBS_DIR, result.job);
  store.upsertJob(result.job, jobToYaml(result.job), computeNextDue(result.job, now), now);
  process.stdout.write(`已纳入：${saved}\n`);
  return 0;
}

function pickJob(jobs: PulseJob[], id: string): PulseJob | null {
  return jobs.find((job) => job.id === id) ?? null;
}

async function cmdRun(store: Store, id: string, dry: boolean): Promise<number> {
  const now = Date.now();
  const { jobs, errors } = loadJobs();
  if (errors.length > 0) {
    for (const error of errors) process.stderr.write(`job 加载失败 ${error.path}: ${error.errors.join("; ")}\n`);
  }
  const job = pickJob(jobs, id);
  if (!job) {
    process.stderr.write(`找不到任务：${id}\n`);
    return 2;
  }
  sync([job], store, now);
  const outcome = await executeJob(job, engineDeps(store), { dryRun: dry, triggerKind: "manual" });
  process.stdout.write(`run=${outcome.runId} status=${outcome.status}${outcome.skippedReason ? ` reason=${outcome.skippedReason}` : ""}\n`);
  for (const step of outcome.steps) {
    process.stdout.write(
      `  ${pad(step.stepId, 14)}${pad(step.status, 10)}exit=${step.exitCode ?? "-"} ${step.durationMs}ms ${redactKnown(step.errorMessage ?? "", secrets)}\n`,
    );
    if (dry) {
      const preview = redactKnown(step.output, secrets).split("\n").slice(0, 6).join("\n    ");
      if (preview) process.stdout.write(`    ${preview}\n`);
    }
  }
  return outcome.status === "succeeded" || outcome.status === "noop" || outcome.status === "skipped" ? 0 : 1;
}

async function cmdLogs(store: Store, id: string, limit: number): Promise<number> {
  const runs = store.listRuns(id, limit);
  printRuns(runs, store);
  return 0;
}

async function cmdRetry(store: Store, runId: string, fromStep: string | undefined, rerun: boolean): Promise<number> {
  const run = store.getRun(runId);
  if (!run) {
    process.stderr.write(`找不到运行记录：${runId}\n`);
    return 2;
  }
  const { jobs } = loadJobs();
  const job = pickJob(jobs, run.jobId);
  if (!job) {
    process.stderr.write(`找不到任务定义：${run.jobId}\n`);
    return 2;
  }
  const resumeFrom = rerun ? undefined : (fromStep ?? run.resumeFromStep ?? undefined);
  const outcome = await executeJob(job, engineDeps(store), {
    scheduledAt: run.startedAt,
    attemptNo: run.attemptNo + 1,
    parentRunId: run.id,
    resumeFromStep: resumeFrom,
    triggerKind: run.triggerKind,
  });
  process.stdout.write(
    `retry run=${outcome.runId} status=${outcome.status} attempt=${outcome.attemptNo} parent=${run.id}\n`,
  );
  for (const step of outcome.steps) {
    process.stdout.write(`  ${pad(step.stepId, 14)}${pad(step.status, 10)}${redactKnown(step.errorMessage ?? "", secrets)}\n`);
  }
  return outcome.status === "succeeded" || outcome.status === "noop" ? 0 : 1;
}

function formatInZone(ms: number, zone?: string): string {
  const parts = getZonedParts(ms, zone);
  const pad2 = (value: number): string => String(value).padStart(2, "0");
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)} ${pad2(parts.hour)}:${pad2(parts.minute)}:${pad2(parts.second)}`;
}

async function cmdExplain(expr: string, zone?: string): Promise<number> {
  try {
    process.stdout.write(`表达式：${expr}\n含义：${describeCron(expr, zone)}\n时区：${zone ?? "系统时区"}\n未来 5 次：\n`);
    for (const at of nextCronRuns(expr, Date.now(), 5, zone)) {
      process.stdout.write(`  ${formatInZone(at, zone)}\n`);
    }
    return 0;
  } catch (error) {
    process.stderr.write(`无法解析：${(error as Error).message}\n`);
    return 2;
  }
}

async function cmdMaintenance(rest: string[], store: Store, now: number): Promise<number> {
  const { flags } = parseFlags(rest);
  const days = typeof flags.days === "string" ? Number(flags.days) : 30;
  const vacuum = flags.vacuum === true;
  const holder = `maintenance-${process.pid}-${now}`;
  if (!store.acquireLease("maintenance", holder, 900, now)) {
    process.stderr.write("维护锁被占用（可能有 daemon 正在运行维护），稍后重试\n");
    return 3;
  }
  try {
    const sizeOf = (): number => [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`].reduce((sum, path) => sum + fileSize(path), 0);
    const before = sizeOf();
    pruneMissingJobs(store, [REPO_JOBS_DIR, JOBS_DIR], log);
    const { jobs } = loadJobs();
    let runs = 0;
    let notifications = 0;
    for (const job of jobs) {
      const retentionMs = Number(job.retention.history.replace(/[^0-9]/g, "")) * 86_400_000;
      runs += store.prune(now, retentionMs, job.id);
      notifications += store.pruneNotifications(now, retentionMs, job.id);
    }
    const orphanMs = (Number.isFinite(days) && days > 0 ? days : 30) * 86_400_000;
    runs += store.pruneOrphanRuns(now, orphanMs);
    notifications += store.pruneOrphanNotifications(now, orphanMs);
    const a2aRemoved = store.pruneA2aTasks(now, orphanMs) + store.pruneOrphanA2aTasks(now, orphanMs);
    syncExposures(store, jobs, now);
    let vacuumed = "未执行";
    if (vacuum) {
      const port = process.env.PULSE_PORT ?? "8787";
      const daemonAlive = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(800) })
        .then((response) => response.ok)
        .catch(() => false);
      if (daemonAlive) {
        process.stderr.write("daemon 正在运行，请先 pulse daemon stop 再执行 --vacuum\n");
        return 3;
      }
      if (store.hasAnyActiveRuns()) {
        process.stderr.write("仍有运行中的任务，拒绝 VACUUM（请先停止 daemon 或等待完成）\n");
        return 3;
      }
      const result = store.vacuumSafe();
      if (!result.ok) {
        process.stderr.write(`VACUUM 失败：${result.error}\n`);
        return 1;
      }
      vacuumed = "完成";
    }
    const after = sizeOf();
    process.stdout.write(
      `清理 runs=${runs} notifications=${notifications} a2aTasks=${a2aRemoved}；体积 ${(before / 1024 / 1024).toFixed(2)}MB → ${(after / 1024 / 1024).toFixed(2)}MB；VACUUM：${vacuumed}\n`,
    );
    return 0;
  } finally {
    store.releaseLease("maintenance", holder);
  }
}

async function cmdStats(): Promise<number> {
  const port = process.env.PULSE_PORT ?? "8787";
  try {
    const token = loadOrCreateToken(HOME);
    const response = await fetch(`http://127.0.0.1:${port}/stats`, {
      headers: { "x-pulse-token": token },
      signal: AbortSignal.timeout(2000),
    });
    if (response.ok) {
      const body = (await response.json()) as Record<string, unknown>;
      process.stdout.write(`${JSON.stringify({ source: "daemon", ...body }, null, 2)}\n`);
      return 0;
    }
  } catch {
    void 0;
  }
  const db = openReadonlyStore();
  if (!db) {
    process.stderr.write("daemon 未运行且本地无数据库\n");
    return 3;
  }
  try {
    const snapshot = db.statsSnapshot(Date.now());
    process.stdout.write(`${JSON.stringify({ source: "local", ...snapshot, degradedWatchers: null }, null, 2)}\n`);
    return 0;
  } finally {
    db.close();
  }
}

async function cmdNotifications(rest: string[], store: Store): Promise<number> {
  const { positional, flags } = parseFlags(rest);
  if (typeof flags.ack === "string") {
    const ok = store.ackNotification(flags.ack, Date.now());
    process.stdout.write(ok ? `已 ACK ${flags.ack}\n` : `未找到通知 ${flags.ack}\n`);
    return ok ? 0 : 3;
  }
  const limitRaw = Number(flags.limit ?? "20");
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 20;
  const unacked = flags.unacked === true || positional.includes("unacked");
  const rows = unacked ? store.pendingAcks(Date.now(), limit) : store.listNotifications(limit);
  if (rows.length === 0) {
    process.stdout.write("(无通知)\n");
    return 0;
  }
  for (const row of rows) {
    const ack = "ackAt" in row ? row.ackAt : null;
    const id = row.id;
    const severity = "severity" in row ? row.severity : "critical";
    const summary = "summary" in row && row.summary ? redactKnown(row.summary, secrets) : "";
    process.stdout.write(`${id.slice(0, 8)} | ${severity} | ${new Date(row.createdAt).toISOString()} | ${ack ? "已ACK" : "未ACK"} | ${summary}\n`);
  }
  process.stdout.write(`共 ${rows.length} 条${unacked ? "（未 ACK）" : ""}\n`);
  return 0;
}

async function cmdNew(rest: string[], store: Store, now: number): Promise<number> {
  const { positional, flags } = parseFlags(rest);
  if (flags.list === true || positional.length === 0) {
    process.stdout.write("可用模板：\n");
    for (const template of listTemplates()) {
      process.stdout.write(`  ${template.name.padEnd(18)}${template.title} — ${template.description}\n`);
    }
    return positional.length === 0 ? 0 : 0;
  }
  const templateName = positional[0] ?? "";
  const id = typeof flags.id === "string" ? flags.id : `${templateName}-${Date.now().toString(36)}`;
  try {
    const job = createJobFromTemplate(templateName, id);
    if (existsSync(join(JOBS_DIR, `${job.id}.yaml`))) {
      process.stderr.write(`已存在同 id 任务：${job.id}（请用 --id 指定新 id）\n`);
      return 3;
    }
    const saved = saveJobFile(JOBS_DIR, job);
    store.upsertJob(job, jobToYaml(job), computeNextDue(job, now), now);
    process.stdout.write(`已创建 ${job.id}（模板 ${templateName}）→ ${saved}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    return 1;
  }
}

async function cmdExport(rest: string[]): Promise<number> {
  const { flags } = parseFlags(rest);
  const outDir = typeof flags.out === "string" ? flags.out : join(process.cwd(), "pulse-export");
  const raw = flags.raw === true;
  const { jobs, errors } = loadJobs();
  if (errors.length > 0) {
    for (const error of errors) process.stderr.write(`跳过无效任务 ${error.path}: ${error.errors.join("; ")}\n`);
  }
  try {
    const result = exportJobs(jobs, outDir, raw);
    process.stdout.write(`已导出 ${result.written.length} 个任务到 ${result.outDir}${result.masked ? "（脱敏；不可回灌，回灌请用 --raw）" : "（含真值，勿入 git）"}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    return 1;
  }
}

async function cmdImport(rest: string[], store: Store, now: number): Promise<number> {
  const { positional } = parseFlags(rest);
  const dir = positional[0];
  if (!dir) {
    process.stderr.write("用法：pulse import <dir>\n");
    return 2;
  }
  const existing = new Set(loadJobs().jobs.map((job) => job.id));
  const result = importJobs(dir, existing, (job) => {
    saveJobFile(JOBS_DIR, job);
    store.upsertJob(job, jobToYaml(job), computeNextDue(job, now), now);
  });
  process.stdout.write(`导入 ${result.imported.length} 个；跳过 ${result.skipped.length} 个；错误 ${result.errors.length} 个\n`);
  for (const skip of result.skipped) process.stdout.write(`  跳过 ${skip.id}：${skip.reason}\n`);
  for (const error of result.errors) process.stdout.write(`  错误 ${error.path}：${error.errors.join("; ")}\n`);
  return result.errors.length > 0 ? 1 : 0;
}

async function cmdDaemon(rest: string[]): Promise<number> {
  const [sub, ...flagsList] = rest;
  const home = HOME;
  if (sub === "install") {
    const apply = flagsList.includes("--apply");
    const spec = serviceSpecFor(daemonEntryPath(), home);
    const result = installService(spec, apply);
    process.stdout.write(result.content);
    process.stdout.write(`\n# 平台：${result.platform}${result.applied ? "（已写入文件）" : "（未写入，仅打印）"}\n`);
    process.stdout.write(`# ${result.instructions}\n`);
    return 0;
  }
  if (sub === "start" || sub === "run") {
    const port = Number(process.env.PULSE_PORT ?? "8787");
    const handle = await startDaemon({ home, port });
    const pidPath = join(home, "pulsed.pid");
    await Bun.write(pidPath, String(process.pid));
    process.stdout.write(`pulsed 前台运行中 http://127.0.0.1:${port}（Ctrl+C 停止；后台保活请用 pulse daemon install --apply）\n`);
    const shutdown = async (): Promise<void> => {
      await handle.stop();
      try {
        rmSync(pidPath, { force: true });
      } catch {
        void 0;
      }
      process.exit(0);
    };
    process.on("SIGINT", () => {
      void shutdown();
    });
    process.on("SIGTERM", () => {
      void shutdown();
    });
    await new Promise(() => {});
    return 0;
  }  if (sub === "stop") {
    const pidPath = join(home, "pulsed.pid");
    let pid = 0;
    try {
      pid = Number((await Bun.file(pidPath).text()).trim());
    } catch {
      pid = 0;
    }
    if (!Number.isFinite(pid) || pid <= 0) {
      process.stderr.write("pulsed 未在运行（无 pid 文件）\n");
      return 3;
    }
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (!alive) {
      await Bun.write(pidPath, "");
      process.stderr.write(`pid=${pid} 已不存在，已清理 pid 文件\n`);
      return 3;
    }
    process.kill(pid, "SIGTERM");
    for (let i = 0; i < 25; i++) {
      await Bun.sleep(200);
      try {
        process.kill(pid, 0);
      } catch {
        break;
      }
    }
    process.stdout.write(`已停止 pid=${pid}\n`);
    return 0;
  }
  if (sub === "status") {
    const token = loadOrCreateToken(home);
    try {
      const port = process.env.PULSE_PORT ?? "8787";
      const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
      process.stdout.write(`${await response.text()}\n`);
      return response.ok ? 0 : 1;
    } catch {
      const probe = await fetch(`http://127.0.0.1:${process.env.PULSE_PORT ?? "8787"}/health`, {
        headers: { "x-pulse-token": token },
        signal: AbortSignal.timeout(1000),
      }).catch(() => null);
      process.stdout.write(probe ? `${await probe.text()}\n` : "pulsed 未在运行（或端口不是 8787）\n");
      return probe ? 0 : 3;
    }
  }
  process.stderr.write("用法：pulse daemon start | stop | install [--apply] | status\n");
  return 2;
}

async function cmdUsage(store: Store, by: string, days: number, options: { zone?: string; json?: boolean } = {}): Promise<number> {
  const since = Date.now() - days * 86_400_000;
  const rows = by === "day" ? store.usageByDay(since, options.zone) : store.usageByJob(since);
  if (options.json) {
    const totals = rows.reduce(
      (acc, row) => ({
        runs: acc.runs + row.runs,
        tokensIn: acc.tokensIn + row.tokensIn,
        tokensOut: acc.tokensOut + row.tokensOut,
      }),
      { runs: 0, tokensIn: 0, tokensOut: 0 },
    );
    process.stdout.write(
      `${JSON.stringify({ by, days, zone: options.zone ?? "system", rows, totals, pricedCost: null }, null, 2)}\n`,
    );
    return 0;
  }
  const keyWidth = Math.max(24, ...rows.map((row) => row.key.length + 2));
  process.stdout.write(
    `${pad(by === "day" ? "DAY" : "JOB", keyWidth)}${pad("ATTEMPTS", 10)}${pad("TOKENS_IN", 12)}${pad("TOKENS_OUT", 12)}${pad("TOTAL", 10)}\n`,
  );
  let totalIn = 0;
  let totalOut = 0;
  for (const row of rows) {
    totalIn += row.tokensIn;
    totalOut += row.tokensOut;
    process.stdout.write(
      `${pad(row.key, keyWidth)}${pad(String(row.runs), 10)}${pad(String(row.tokensIn), 12)}${pad(String(row.tokensOut), 12)}${pad(String(row.tokensIn + row.tokensOut), 10)}\n`,
    );
  }
  process.stdout.write(
    `${pad("合计", keyWidth)}${pad("", 10)}${pad(String(totalIn), 12)}${pad(String(totalOut), 12)}${pad(String(totalIn + totalOut), 10)}\n`,
  );
  process.stdout.write("说明：ATTEMPTS 含自动重试；未接入价目表，仅统计 tokens，runs.cost 不计入；按日分组用当前系统时区偏移近似。\n");
  return 0;
}

function openReadonlyStore(): Store | null {
  if (!existsSync(DB_PATH)) return null;
  try {
    return new Store(DB_PATH, { readonly: true });
  } catch {
    return null;
  }
}

function resolveBinary(bin: string): string | null {
  const looksLikePath = /[\\/]/.test(bin) || /^[A-Za-z]:/.test(bin);
  if (looksLikePath) return existsSync(bin) ? bin : null;
  const found = Bun.which(bin);
  if (found) return found;
  if (process.platform === "win32") {
    return Bun.which(`${bin}.cmd`) ?? Bun.which(`${bin}.exe`) ?? null;
  }
  return null;
}

function firstToken(command: string): string | null {
  const match = /^"?([A-Za-z0-9_.\\/\-]+)"?/.exec(command.trim());
  return match ? match[1] ?? null : null;
}

const SHELL_BUILTINS = new Set([
  "echo", "printf", "cd", "pwd", "set", "export", "unset", "source", "alias",
  "exit", "return", "test", "true", "false", "read", "shift", "trap", "umask", "wait",
  "time", "command", "type", "hash", "eval", "let", "local", "declare", "readonly",
  "dir", "copy", "move", "del", "erase", "cls", "start", "call", "pushd", "popd",
  "md", "rd", "ren", "chcp", "title", "ver", "prompt",
]);

function collectRequiredBinaries(job: PulseJob): string[] {
  const bins = new Set<string>(job.requires ?? []);
  if (job.preGate) {
    const bin = job.preGate.kind === "command" ? firstToken(job.preGate.command) : "";
    if (bin && !SHELL_BUILTINS.has(bin)) bins.add(bin);
  }
  for (const step of job.pipeline) {
    if (step.runner !== "shell" || !step.command) continue;
    const bin = firstToken(step.command);
    if (bin && !SHELL_BUILTINS.has(bin)) bins.add(bin);
  }
  return [...bins];
}

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

async function cmdDoctor(_store: Store, now: number): Promise<number> {
  const { jobs, errors } = loadJobs();
  let problems = 0;
  process.stdout.write(`PULSE_HOME: ${HOME}\n`);
  const dbFiles = [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`].filter((path) => existsSync(path));
  const dbSize = dbFiles.reduce((sum, path) => sum + fileSize(path), 0);
  process.stdout.write(`DB: ${existsSync(DB_PATH) ? `${DB_PATH}（主库+WAL 共 ${(dbSize / 1024 / 1024).toFixed(2)} MB；文件不自动缩容）` : "（尚未创建）"}\n`);
  process.stdout.write(`任务目录: ${REPO_JOBS_DIR} | ${JOBS_DIR}\n`);
  process.stdout.write(`任务数：${jobs.length}\n`);
  for (const error of errors) {
    problems += 1;
    process.stdout.write(`  [ERR] ${error.path}: ${error.errors.join("; ")}\n`);
  }
  if (!Bun.which("git")) {
    process.stdout.write("  [WARN] 未检测到 git，git 相关任务不可用\n");
  }

  const db = openReadonlyStore();
  if (!db) {
    process.stdout.write("  [WARN] 无法以只读方式打开数据库，跳过运行态检查\n");
  }
  if (db) {
    try {
      const scoped = [REPO_JOBS_DIR, JOBS_DIR];
      const zombieRows = db.listJobRows().map((row) => ({ id: row.id, source_path: row.source_path }));
      const inScope = (path: string): boolean => {
        const normalized = path.replace(/\\/g, "/");
        return scoped.some((dir) => normalized.startsWith(`${dir.replace(/\\/g, "/").replace(/\/$/, "")}/`));
      };
      const zombies = zombieRows.filter(
        (row) => row.source_path !== null && inScope(row.source_path) && !existsSync(row.source_path),
      );
      const unowned = zombieRows.filter((row) => row.source_path === null).length;
      if (zombies.length > 0) {
        process.stdout.write(`  [WARN] DB 中存在 ${zombies.length} 条本 scope 已删除 YAML 的任务（pulse list/status 会自动对账清理）：${zombies.map((row) => row.id).join(", ")}\n`);
      }
      if (unowned > 0) {
        process.stdout.write(`  [INFO] ${unowned} 条任务无法归属来源文件（source_path 为空），不自动判定僵尸\n`);
      }
      const warnMb = Number(process.env.PULSE_DB_WARN_MB ?? "256");
      if (Number.isFinite(warnMb) && warnMb > 0 && dbSize > warnMb * 1024 * 1024) {
        process.stdout.write(`  [WARN] 数据库超过 ${warnMb}MB，建议执行 pulse maintenance --vacuum（需先停止 daemon）\n`);
      }
      const heartbeat = { value: db.kvGet("heartbeat_at") ?? undefined };
      const tick = { value: db.kvGet("tick_at") ?? undefined };
      const ageOf = (value: string | undefined): string => {
        if (!value) return "无";
        return `${Math.round((now - Number(value)) / 1000)}s 前`;
      };
      process.stdout.write(`心跳：${ageOf(heartbeat?.value)} · 调度：${ageOf(tick?.value)}\n`);
      const doctorStats = db.statsSnapshot(now);
      process.stdout.write(
        `A2A 任务：${doctorStats.a2aTasks}（working ${doctorStats.a2aWorking}）· 暴露技能：${doctorStats.exposuresTotal} · 未 ACK 告警：${doctorStats.unackedCritical}\n`,
      );
      const allRuns = db.listRecentRuns(200);
      const stale = db.countStaleRuns(now - 10 * 60_000);
      if (stale > 0) {
        problems += 1;
        process.stdout.write(`  [ERR] 存在 ${stale} 条超过 10 分钟未收口的 running run（重启对账会标记为 interrupted）\n`);
      }
      for (const row of db.listJobRows()) {
        if (row.status === "paused") {
          process.stdout.write(`  [INFO] ${row.id} 已暂停：${row.paused_reason ?? "未记录原因"}\n`);
        }
      }
      const lastByJob = new Map<string, number>();
      for (const run of allRuns) {
        if (!lastByJob.has(run.jobId)) lastByJob.set(run.jobId, run.startedAt);
      }
      for (const job of jobs) {
        if (!job.guard.expectRunWithin) continue;
        const last = lastByJob.get(job.id);
        const minutes = Number(job.guard.expectRunWithin.replace(/[^0-9]/g, ""));
        if (last !== undefined && now - last > minutes * 60_000) {
          problems += 1;
          process.stdout.write(`  [ERR] ${job.id} 超过 expectRunWithin 未运行\n`);
        }
      }
    } finally {
      db.close();
    }
  }

  for (const job of jobs) {
    const bins = collectRequiredBinaries(job);
    for (const driverBin of collectDriverBinaries(job)) bins.push(driverBin);
    for (const bin of bins) {
      if (!resolveBinary(bin)) {
        problems += 1;
        process.stdout.write(`  [WARN] ${job.id} 依赖命令未找到：${bin}\n`);
      }
    }
    if (job.status === "tripped") {
      process.stdout.write(`  [WARN] ${job.id} 处于 tripped，需人工 resume\n`);
    }
  }
  process.stdout.write(problems === 0 ? "自检通过\n" : `自检发现 ${problems} 个问题\n`);
  return problems === 0 ? 0 : 1;
}

async function cmdNewLoop(argv: string[], store: Store, now: number): Promise<number> {
  const { positional, flags } = parseFlags(argv);
  const prompt = positional.join(" ").trim();
  if (prompt === "") {
    process.stderr.write("缺少 prompt\n");
    return 2;
  }
  const every = typeof flags.every === "string" ? flags.every : "3m";
  const match = /^(\d+)([smh])$/.exec(every);
  if (!match) {
    process.stderr.write(`--every 非法：${every}（支持 30s / 3m / 1h）\n`);
    return 2;
  }
  const amount = Number(match[1]);
  const unit = match[2];
  const factor = unit === "s" ? 1 : unit === "m" ? 60 : 3600;
  const id = `loop-${Date.now().toString(36)}`;
  try {
    const job = createLoopJob({
      id,
      name: id,
      intervalSec: amount * factor,
      prompt,
      verifyCommand: typeof flags.verify === "string" ? flags.verify : undefined,
      maxIterations: typeof flags.max === "string" ? Number(flags.max) : 8,
      sessionId: typeof flags.session === "string" ? flags.session : undefined,
      expiresAt: new Date(now + 24 * 3600_000).toISOString(),
      workdir: process.cwd(),
    });
    const check = validateJob(job);
    if (!check.ok) {
      process.stderr.write(`生成失败：${check.errors.join("; ")}\n`);
      return 1;
    }
    saveJobFile(JOBS_DIR, job);
    store.upsertJob(job, jobToYaml(job), computeNextDue(job, now), now);
    process.stdout.write(`已创建 ${job.id}（每 ${amount}${unit}，最多 ${job.guard.maxIterations} 轮）\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`创建失败：${(error as Error).message}\n`);
    return 1;
  }
}

async function cmdBg(rest: string[]): Promise<number> {
  const [sub, ...args] = rest;
  const { positional, flags } = parseFlags(args);
  const baseUrl = process.env.PULSE_DAEMON_URL?.trim() || `http://127.0.0.1:${process.env.PULSE_PORT ?? "8787"}`;
  const token = loadOrCreateToken(HOME);
  const request = async (path: string, init: RequestInit = {}): Promise<Record<string, unknown>> => {
    const response = await fetchWithRetry(fetch, `${baseUrl.replace(/\/+$/, "")}${path}`, {
      ...init,
      headers: {
        "content-type": "application/json",
        "x-pulse-token": token,
        ...(init.headers as Record<string, string> | undefined),
      },
      signal: AbortSignal.timeout(10_000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`daemon ${response.status}: ${text.slice(0, 300)}`);
    return JSON.parse(text) as Record<string, unknown>;
  };
  try {
    if (sub === "spawn") {
      const prompt = typeof flags.prompt === "string" ? flags.prompt : positional.join(" ").trim();
      const session = typeof flags.session === "string" ? flags.session : "";
      if (!prompt || !session) {
        process.stderr.write("用法：pulse bg spawn --prompt <text> --session <ses_id> [--key k] [--mode single|multi] [--deadline 30]\n");
        return 2;
      }
      const body: Record<string, unknown> = { prompt, ownerSessionId: session };
      if (typeof flags.key === "string") body.idempotencyKey = flags.key;
      if (typeof flags.mode === "string") body.mode = flags.mode;
      if (typeof flags.deadline === "string") body.deadlineMin = Number(flags.deadline);
      if (typeof flags.cwd === "string") body.cwd = flags.cwd;
      if (typeof flags.agent === "string") body.agent = flags.agent;
      if (typeof flags.model === "string") body.model = flags.model;
      if (typeof flags.source === "string") body.source = flags.source;
      if (typeof flags.ref === "string") body.sourceRef = flags.ref;
      if (typeof flags["result-mode"] === "string") body.resultMode = flags["result-mode"];
      if (typeof flags.thread === "string") body.threadId = flags.thread;
      const result = await request("/bg/spawn", { method: "POST", body: JSON.stringify(body) });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }
    if (sub === "list") {
      const query = new URLSearchParams();
      if (typeof flags.session === "string") query.set("ownerSessionId", flags.session);
      if (typeof flags.status === "string") query.set("status", flags.status);
      const result = await request(`/bg/tasks${query.toString() ? `?${query.toString()}` : ""}`);
      const tasks = (result.tasks ?? []) as Array<Record<string, unknown>>;
      if (tasks.length === 0) {
        process.stdout.write("(无后台任务)\n");
        return 0;
      }
      for (const task of tasks) {
        process.stdout.write(
          `${String(task.id)} | ${task.status} | ${task.mode} | ${new Date(Number(task.createdAt)).toISOString()} | ${String(task.childSessionId ?? "-")} | ${String(task.prompt).slice(0, 40)}\n`,
        );
      }
      return 0;
    }
    if (sub === "inbox") {
      const session = typeof flags.session === "string" ? flags.session : positional[0];
      if (!session) {
        process.stderr.write("用法：pulse bg inbox --session <ses_id>\n");
        return 2;
      }
      const result = await request("/bg/inbox", { method: "POST", body: JSON.stringify({ sessionId: session }) });
      const reports = (result.reports ?? []) as Array<Record<string, unknown>>;
      if (reports.length === 0) {
        process.stdout.write("(无未读结果)\n");
        return 0;
      }
      for (const report of reports) {
        process.stdout.write(
          `[bg-result] ${report.childSessionId} status=${report.status} task=${report.taskId}\n  ${report.summary}\n`,
        );
      }
      return 0;
    }
    if (sub === "receipts") {
      const id = positional[0];
      if (!id) {
        process.stderr.write("用法：pulse bg receipts <task-id>\n");
        return 2;
      }
      const result = await request(`/bg/receipts/${encodeURIComponent(id)}`);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }
    if (sub === "cancel") {
      const id = positional[0];
      if (!id) {
        process.stderr.write("用法：pulse bg cancel <task-id>\n");
        return 2;
      }
      const result = await request(`/bg/${encodeURIComponent(id)}/cancel`, { method: "POST" });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }
    if (sub === "thread") {
      const id = positional[0];
      if (!id) {
        process.stderr.write("用法：pulse bg thread <thread-id>\n");
        return 2;
      }
      const result = await request(`/bg/thread/${encodeURIComponent(id)}`);
      const entries = (result.entries ?? []) as Array<Record<string, unknown>>;
      if (entries.length === 0) {
        process.stdout.write("(该线程无任务)\n");
        return 0;
      }
      for (const entry of entries) {
        const task = entry.task as Record<string, unknown>;
        const report = entry.report as Record<string, unknown> | null;
        process.stdout.write(
          `${String(task.id)} | ${String(task.status)} | ${String(task.threadId ?? "-")} | ${report ? String(report.summary).slice(0, 60) : "(无终态)"}\n`,
        );
      }
      return 0;
    }
    if (sub === "notices") {
      const session = typeof flags.session === "string" ? flags.session : positional[0];
      if (!session) {
        process.stderr.write("用法：pulse bg notices --session <ses_id>\n");
        return 2;
      }
      const result = await request(`/bg/notices?sessionId=${encodeURIComponent(session)}`);
      const notices = (result.notices ?? []) as Array<Record<string, unknown>>;
      if (notices.length === 0) {
        process.stdout.write("(无通知)\n");
        return 0;
      }
      for (const notice of notices) {
        process.stdout.write(
          `[bg-notify] ${String(notice.fromSessionId ?? "unknown")} @${new Date(Number(notice.createdAt)).toISOString()} ${String(notice.message).slice(0, 100)}\n`,
        );
      }
      return 0;
    }
    if (sub === "extract") {
      const id = positional[0];
      if (!id) {
        process.stderr.write("用法：pulse bg extract <payload-id> [--kind diff|head]\n");
        return 2;
      }
      const kind = typeof flags.kind === "string" ? flags.kind : "diff";
      const result = await request(`/bg/payload/${encodeURIComponent(id)}/extract?kind=${encodeURIComponent(kind)}`, {
        method: "POST",
      });
      process.stdout.write(`${String(result.path)} (${String(result.bytes)} bytes)\n`);
      return 0;
    }
    process.stderr.write("用法：pulse bg spawn|list|inbox|receipts|cancel|thread|notices|extract\n");
    return 2;
  } catch (error) {
    process.stderr.write(`bg 失败：${(error as Error).message}\n`);
    return 1;
  }
}

async function cmdMail(rest: string[]): Promise<number> {
  const [sub, ...args] = rest;
  const { positional, flags } = parseFlags(args);
  const baseUrl = process.env.PULSE_DAEMON_URL?.trim() || `http://127.0.0.1:${process.env.PULSE_PORT ?? "8787"}`;
  const token = loadOrCreateToken(HOME);
  const request = async (path: string, init: RequestInit = {}): Promise<Record<string, unknown>> => {
    const response = await fetchWithRetry(fetch, `${baseUrl.replace(/\/+$/, "")}${path}`, {
      ...init,
      headers: {
        "content-type": "application/json",
        "x-pulse-token": token,
        ...(init.headers as Record<string, string> | undefined),
      },
      signal: AbortSignal.timeout(10_000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`daemon ${response.status}: ${text.slice(0, 300)}`);
    return JSON.parse(text) as Record<string, unknown>;
  };
  try {
    if (sub === "send") {
      const to = typeof flags.to === "string" ? flags.to : "";
      const text = typeof flags.text === "string" ? flags.text : positional.join(" ").trim();
      if (!to || !text) {
        process.stderr.write('用法：pulse mail send --to <app|oc:ses_id> [--from app] --text "..."\n');
        return 2;
      }
      const body: Record<string, unknown> = { to, text };
      if (typeof flags.from === "string") body.from = flags.from;
      const result = await request("/mail/send", { method: "POST", body: JSON.stringify(body) });
      const mail = result.mail as Record<string, unknown>;
      process.stdout.write(`已投递 ${String(mail.id)} -> ${to}\n`);
      return 0;
    }
    if (sub === "pull") {
      const app = typeof flags.app === "string" ? flags.app : (process.env.PULSE_MAIL_APP ?? "deveco");
      const query = new URLSearchParams({ app });
      if (typeof flags.limit === "string") query.set("limit", flags.limit);
      if (flags.peek === true || flags.peek === "1") query.set("peek", "1");
      const result = await request(`/mail/pull?${query.toString()}`);
      const mails = (result.mails ?? []) as Array<Record<string, unknown>>;
      if (mails.length === 0) {
        process.stdout.write("无新消息\n");
        return 0;
      }
      for (const mail of mails) {
        const body = String(mail.body ?? "").replace(/\s+/g, " ").slice(0, 200);
        process.stdout.write(`[mail ${String(mail.id)}] from=${String(mail.fromApp)} @${new Date(Number(mail.createdAt)).toISOString()} ${body}\n`);
      }
      return 0;
    }
    if (sub === "counts") {
      const result = await request("/mail/counts");
      const counts = (result.counts ?? []) as Array<{ app: string; unread: number }>;
      if (counts.length === 0) {
        process.stdout.write("(无邮件)\n");
        return 0;
      }
      for (const item of counts) process.stdout.write(`${item.app}: ${item.unread} 封未读\n`);
      return 0;
    }
    process.stderr.write("用法：pulse mail send|pull|counts\n");
    return 2;
  } catch (error) {
    process.stderr.write(`mail 失败：${(error as Error).message}\n`);
    return 1;
  }
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "help" || command === "--help") {
    usage();
    return 0;
  }
  if (command === "bg") return cmdBg(rest);
  if (command === "mail") return cmdMail(rest);
  const store = new Store(DB_PATH);
  const now = Date.now();
  try {
    switch (command) {
      case "list":
        return await cmdList(store, now);
      case "status":
        return await cmdStatus(store, now);
      case "add": {
        const path = rest[0];
        if (!path) {
          usage();
          return 2;
        }
        return await cmdAdd(path, store, now);
      }
      case "new-loop":
        return await cmdNewLoop(rest, store, now);
      case "run": {
        const { positional, flags } = parseFlags(rest);
        const id = positional[0];
        if (!id) {
          usage();
          return 2;
        }
        return await cmdRun(store, id, flags.dry === true);
      }
      case "logs": {
        const [id, limit] = rest;
        if (!id) {
          usage();
          return 2;
        }
        return await cmdLogs(store, id, limit ? Number(limit) : 20);
      }
      case "retry": {
        const { positional, flags } = parseFlags(rest);
        const runId = positional[0];
        if (!runId) {
          usage();
          return 2;
        }
        const from = typeof flags.from === "string" ? flags.from : undefined;
        return await cmdRetry(store, runId, from, flags.rerun === true);
      }
      case "explain": {
        const { positional, flags } = parseFlags(rest);
        const expr = positional.join(" ");
        if (!expr) {
          usage();
          return 2;
        }
        return await cmdExplain(expr, typeof flags.tz === "string" ? flags.tz : undefined);
      }
      case "usage":
      case "cost": {
        const { flags } = parseFlags(rest);
        const by = typeof flags.by === "string" ? flags.by : "job";
        const days = typeof flags.days === "string" ? Number(flags.days) : 7;
        const zone = typeof flags.tz === "string" ? flags.tz : undefined;
        const json = flags.json === true;
        if (by !== "job" && by !== "day") {
          process.stderr.write(`--by 仅支持 job|day\n`);
          return 2;
        }
        if (command === "cost") process.stderr.write("提示：cost 已更名为 usage（无价目表时不展示成本）\n");
        return await cmdUsage(store, by, Number.isFinite(days) && days > 0 ? days : 7, { zone, json });
      }
      case "doctor":
        return await cmdDoctor(store, now);
      case "daemon":
        store.close();
        return await cmdDaemon(rest);
      case "new":
        return await cmdNew(rest, store, now);
      case "notifications":
        return await cmdNotifications(rest, store);
      case "maintenance":
        return await cmdMaintenance(rest, store, now);
      case "stats":
        store.close();
        return await cmdStats();
      case "mcp": {
        const entry = fileURLToPath(new URL("../../mcp-server/src/main.ts", import.meta.url));
        const proc = Bun.spawn({
          cmd: [process.execPath, entry],
          env: { ...process.env, PULSE_HOME: HOME },
          stdin: "inherit",
          stdout: "inherit",
          stderr: "inherit",
        });
        const code = await proc.exited;
        store.close();
        return code ?? 1;
      }
      case "export":
        return await cmdExport(rest);
      case "import":
        return await cmdImport(rest, store, now);
      case "hook": {
        const { positional, flags } = parseFlags(rest);
        const action = positional[0] ?? "install";
        const hookName = typeof flags.hook === "string" ? flags.hook : "pre-push";
        if (hookName !== "pre-push" && hookName !== "post-commit") {
          process.stderr.write("--hook 仅支持 pre-push | post-commit\n");
          store.close();
          return 2;
        }
        const repoRoot = resolveRepoRoot(process.cwd());
        if (!repoRoot) {
          process.stderr.write("当前目录不是 git 仓库\n");
          store.close();
          return 2;
        }
        if (action === "remove") {
          const removed = removeGitHook(repoRoot, hookName);
          process.stdout.write(removed ? `已移除 ${hookName} 钩子\n` : `未找到由 pulse 管理的 ${hookName} 钩子\n`);
          store.close();
          return removed ? 0 : 3;
        }
        const jobId = typeof flags.job === "string" ? flags.job : "index-check";
        if (!loadJobs().jobs.some((job) => job.id === jobId)) {
          process.stderr.write(`[WARN] 任务 ${jobId} 不存在（仍写入钩子，运行时会报找不到任务）\n`);
        }
        const bunBin = Bun.which("bun") ?? process.execPath;
        const cliEntry = fileURLToPath(new URL(import.meta.url));
        const quote = (value: string): string => `"${value.replace(/"/g, '\\"')}"`;
        const command = `${quote(bunBin)} ${quote(cliEntry)} run ${jobId}`;
        const target = installGitHook(repoRoot, hookName, command);
        process.stdout.write(`已安装 ${hookName} → ${target}（执行 ${bunBin} … run ${jobId}）\n`);
        store.close();
        return 0;
      }
      default:
        process.stderr.write(`未知命令：${command}\n`);
        usage();
        return 2;
    }
  } finally {
    store.close();
  }
}

const exitCode = await main(process.argv.slice(2));
process.exit(exitCode);
