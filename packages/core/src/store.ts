import { Database } from "bun:sqlite";
import { getZonedParts } from "./zoned.ts";
import type {
  A2aCallbackRow,
  A2aCallbackState,
  AppMail,
  BgCheckpoint,
  BgDeadReason,
  BgDeliveryState,
  BgReport,
  BgTask,
  BgTaskStatus,
  FailureClass,
  JobStatus,
  PulseJob,
  RunRecord,
  RunStatus,
  StepOutcome,
  StepRecord,
  TriggerKind,
} from "./types.ts";

const MAIL_QUERY_MAX = 200;
const MAIL_RETENTION_ROWS = 1000;

export interface NewRunInput {
  id: string;
  jobId: string;
  occurrenceId: string;
  idempotencyKey: string;
  triggerKind: TriggerKind;
  attemptNo: number;
  parentRunId?: string;
  resumeFromStep?: string;
  slot?: number;
  startedAt: number;
}

const BG_DELIVERY_RANK: Record<BgDeliveryState, number> = {
  pending: 0,
  deferred: 0.5,
  delivering: 1,
  accepted: 2,
  consumed: 3,
  read: 4,
  dead: 5,
};

const MIGRATIONS: string[] = [
  `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    spec_yaml TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    status TEXT NOT NULL,
    rules_version INTEGER NOT NULL,
    next_due_at INTEGER,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    iteration INTEGER NOT NULL DEFAULT 0,
    source_path TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL,
    occurrence_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    trigger_kind TEXT NOT NULL,
    status TEXT NOT NULL,
    failure_class TEXT,
    skipped_reason TEXT,
    attempt_no INTEGER NOT NULL DEFAULT 1,
    parent_run_id TEXT,
    resume_from_step TEXT,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    tokens_in INTEGER NOT NULL DEFAULT 0,
    tokens_out INTEGER NOT NULL DEFAULT 0,
    cost REAL NOT NULL DEFAULT 0,
    summary TEXT,
    session_id TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_runs_job_started ON runs(job_id, started_at);
  CREATE TABLE IF NOT EXISTS steps (
    run_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    runner TEXT NOT NULL,
    status TEXT NOT NULL,
    exit_code INTEGER,
    stdout TEXT NOT NULL DEFAULT '',
    stderr TEXT NOT NULL DEFAULT '',
    stdout_ref TEXT,
    stderr_ref TEXT,
    tokens_in INTEGER NOT NULL DEFAULT 0,
    tokens_out INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    error_fingerprint TEXT,
    failure_class TEXT,
    error_message TEXT,
    PRIMARY KEY (run_id, step_id)
  );
  CREATE TABLE IF NOT EXISTS kv_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS leases (
    key TEXT PRIMARY KEY,
    holder TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL,
    run_id TEXT,
    channel TEXT NOT NULL,
    kind TEXT NOT NULL,
    fingerprint TEXT,
    severity TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    suppressed INTEGER NOT NULL DEFAULT 0,
    ack_at INTEGER,
    delivery_state TEXT NOT NULL DEFAULT 'delivered'
  );
  CREATE INDEX IF NOT EXISTS idx_notifications_dedupe ON notifications(job_id, fingerprint, created_at);
  CREATE INDEX IF NOT EXISTS idx_notifications_ack ON notifications(ack_at, created_at);
  `,
  `
  ALTER TABLE runs ADD COLUMN slot INTEGER NOT NULL DEFAULT 0;
  `,
  `
  ALTER TABLE notifications ADD COLUMN summary TEXT;
  CREATE INDEX IF NOT EXISTS idx_notifications_job_created ON notifications(job_id, created_at);
  `,
  `
  ALTER TABLE jobs ADD COLUMN paused_reason TEXT;
  `,
  `
  CREATE TABLE IF NOT EXISTS a2a_tasks (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL UNIQUE,
    job_id TEXT NOT NULL,
    occurrence_id TEXT NOT NULL,
    state TEXT NOT NULL,
    summary TEXT,
    run_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE IF NOT EXISTS exposures (
    job_id TEXT PRIMARY KEY,
    capability TEXT NOT NULL,
    description TEXT,
    input_schema TEXT,
    output_schema TEXT,
    updated_at INTEGER NOT NULL
  );
  `,
  `
  ALTER TABLE a2a_tasks ADD COLUMN callback_url TEXT;
  `,
  `
  ALTER TABLE exposures ADD COLUMN allowed_callers TEXT;
  `,
  `
  CREATE TABLE IF NOT EXISTS a2a_callbacks (
    task_id TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_a2a_callbacks_due ON a2a_callbacks(state, next_attempt_at);
  `,
  `
  CREATE TABLE IF NOT EXISTS bg_tasks (
    id TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    owner_session_id TEXT NOT NULL,
    child_session_id TEXT,
    prompt TEXT NOT NULL,
    cwd TEXT,
    agent TEXT,
    model TEXT,
    source TEXT NOT NULL,
    source_ref TEXT,
    mode TEXT NOT NULL DEFAULT 'single',
    status TEXT NOT NULL,
    failure_class TEXT,
    deadline_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER,
    last_event_at INTEGER,
    last_message_id TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_bg_tasks_owner ON bg_tasks(owner_session_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_bg_tasks_child ON bg_tasks(child_session_id);
  CREATE INDEX IF NOT EXISTS idx_bg_tasks_active ON bg_tasks(status, last_event_at);
  CREATE TABLE IF NOT EXISTS bg_reports (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    task_id TEXT NOT NULL UNIQUE,
    parent_session_id TEXT NOT NULL,
    child_session_id TEXT,
    status TEXT NOT NULL,
    failure_class TEXT,
    summary TEXT NOT NULL,
    artifacts TEXT,
    created_at INTEGER NOT NULL,
    delivery_state TEXT NOT NULL,
    dead_reason TEXT,
    accept_attempts INTEGER NOT NULL DEFAULT 0,
    accept_ref TEXT,
    accepted_at INTEGER,
    consume_nudges INTEGER NOT NULL DEFAULT 0,
    consumed_at INTEGER,
    read_at INTEGER,
    reader_session_id TEXT,
    last_error TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_bg_reports_pending ON bg_reports(delivery_state, created_at);
  CREATE INDEX IF NOT EXISTS idx_bg_reports_owner ON bg_reports(parent_session_id, read_at);
  CREATE TABLE IF NOT EXISTS bg_journal (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    checkpoint TEXT NOT NULL,
    at INTEGER NOT NULL,
    actor TEXT NOT NULL,
    evidence TEXT,
    error_class TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_bg_journal_task ON bg_journal(task_id, at);
  `,
  `
  ALTER TABLE bg_reports ADD COLUMN next_attempt_at INTEGER;
  `,
  `
  ALTER TABLE bg_tasks ADD COLUMN progress_mode TEXT NOT NULL DEFAULT 'off';
  ALTER TABLE bg_tasks ADD COLUMN progress_count INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE bg_tasks ADD COLUMN progress_at INTEGER;
  ALTER TABLE bg_tasks ADD COLUMN progress_index INTEGER NOT NULL DEFAULT 0;
  `,
  `
  ALTER TABLE bg_tasks ADD COLUMN notify_mode TEXT NOT NULL DEFAULT 'toast';
  `,
  `
  ALTER TABLE bg_reports ADD COLUMN last_nudge_at INTEGER;
  CREATE INDEX IF NOT EXISTS idx_bg_reports_owner_created ON bg_reports(parent_session_id, created_at);
  `,
  `
  ALTER TABLE bg_tasks ADD COLUMN last_send_hash TEXT;
  `,
  `
  CREATE TABLE IF NOT EXISTS bg_notices (
    id TEXT PRIMARY KEY,
    from_session_id TEXT,
    to_session_id TEXT NOT NULL,
    message TEXT NOT NULL,
    no_reply INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    delivered_at INTEGER,
    last_error TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_bg_notices_pending ON bg_notices(delivered_at, created_at);
  `,
  `
  CREATE TABLE IF NOT EXISTS bg_payloads (
    id TEXT PRIMARY KEY,
    task_id TEXT,
    source_session_id TEXT,
    message_id TEXT,
    content_type TEXT NOT NULL DEFAULT 'text/markdown',
    body TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_bg_payloads_task ON bg_payloads(task_id, created_at);
  ALTER TABLE bg_reports ADD COLUMN payload_id TEXT;
  ALTER TABLE bg_reports ADD COLUMN source_message_id TEXT;
  `,
  `
  CREATE TABLE IF NOT EXISTS app_mail (
    id TEXT PRIMARY KEY,
    from_app TEXT NOT NULL,
    to_app TEXT NOT NULL,
    target_kind TEXT NOT NULL DEFAULT 'app',
    target_ref TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    notified_at INTEGER,
    read_at INTEGER,
    expires_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_app_mail_unread ON app_mail(to_app, read_at, created_at);
  `,
  `
  ALTER TABLE bg_tasks ADD COLUMN thread_id TEXT;
  ALTER TABLE bg_tasks ADD COLUMN result_mode TEXT NOT NULL DEFAULT 'summary';
  ALTER TABLE bg_notices ADD COLUMN wake TEXT NOT NULL DEFAULT 'queue';
  CREATE INDEX IF NOT EXISTS idx_bg_tasks_thread ON bg_tasks(thread_id);
  CREATE INDEX IF NOT EXISTS idx_bg_notices_target ON bg_notices(to_session_id, created_at);
  `,
];

interface JobRow {
  id: string;
  name: string;
  spec_yaml: string;
  enabled: number;
  status: string;
  rules_version: number;
  next_due_at: number | null;
  paused_reason: string | null;
  consecutive_failures: number;
  iteration: number;
  source_path: string | null;
  created_at: number;
  updated_at: number;
}

interface RunRow {
  id: string;
  job_id: string;
  occurrence_id: string;
  idempotency_key: string;
  trigger_kind: string;
  status: string;
  failure_class: string | null;
  skipped_reason: string | null;
  attempt_no: number;
  slot: number;
  parent_run_id: string | null;
  resume_from_step: string | null;
  started_at: number;
  finished_at: number | null;
  tokens_in: number;
  tokens_out: number;
  cost: number;
  summary: string | null;
  session_id: string | null;
}

interface StepRow {
  run_id: string;
  step_id: string;
  runner: string;
  status: string;
  exit_code: number | null;
  stdout: string;
  stderr: string;
  stdout_ref: string | null;
  stderr_ref: string | null;
  tokens_in: number;
  tokens_out: number;
  duration_ms: number;
  error_fingerprint: string | null;
  failure_class: string | null;
  error_message: string | null;
}

interface BgTaskRow {
  id: string;
  idempotency_key: string;
  owner_session_id: string;
  child_session_id: string | null;
  prompt: string;
  cwd: string | null;
  agent: string | null;
  model: string | null;
  source: string;
  source_ref: string | null;
  mode: string;
  progress_mode: string;
  notify_mode: string;
  status: string;
  failure_class: string | null;
  deadline_at: number;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  last_event_at: number | null;
  last_message_id: string | null;
  progress_count: number;
  progress_at: number | null;
  progress_index: number;
  last_send_hash: string | null;
  thread_id: string | null;
  result_mode: string;
}

interface BgReportRow {
  seq: number;
  id: string;
  task_id: string;
  parent_session_id: string;
  child_session_id: string | null;
  status: string;
  failure_class: string | null;
  summary: string;
  artifacts: string | null;
  payload_id: string | null;
  source_message_id: string | null;
  created_at: number;
  delivery_state: string;
  dead_reason: string | null;
  accept_attempts: number;
  accept_ref: string | null;
  next_attempt_at: number | null;
  accepted_at: number | null;
  consume_nudges: number;
  last_nudge_at: number | null;
  consumed_at: number | null;
  read_at: number | null;
  reader_session_id: string | null;
  last_error: string | null;
}

function toBgTask(row: BgTaskRow): BgTask {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    ownerSessionId: row.owner_session_id,
    childSessionId: row.child_session_id,
    prompt: row.prompt,
    cwd: row.cwd,
    agent: row.agent,
    model: row.model,
    source: row.source as BgTask["source"],
    sourceRef: row.source_ref,
    mode: row.mode as BgTask["mode"],
    progressMode: row.progress_mode as BgTask["progressMode"],
    notifyMode: row.notify_mode as BgTask["notifyMode"],
    status: row.status as BgTaskStatus,
    failureClass: row.failure_class,
    deadlineAt: row.deadline_at,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    lastEventAt: row.last_event_at,
    lastMessageId: row.last_message_id,
    progressCount: row.progress_count,
    progressAt: row.progress_at,
    progressIndex: row.progress_index,
    lastSendHash: row.last_send_hash,
    threadId: row.thread_id ?? null,
    resultMode: row.result_mode === "pointer" ? "pointer" : "summary",
  };
}

function toBgReport(row: BgReportRow): BgReport {
  let artifacts: string[] = [];
  if (row.artifacts) {
    try {
      const parsed = JSON.parse(row.artifacts) as unknown;
      if (Array.isArray(parsed)) artifacts = parsed.filter((item): item is string => typeof item === "string");
    } catch {
      artifacts = [];
    }
  }
  return {
    seq: row.seq,
    id: row.id,
    taskId: row.task_id,
    parentSessionId: row.parent_session_id,
    childSessionId: row.child_session_id,
    status: row.status as BgTaskStatus,
    failureClass: row.failure_class,
    summary: row.summary,
    artifacts,
    payloadId: row.payload_id,
    sourceMessageId: row.source_message_id,
    createdAt: row.created_at,
    deliveryState: row.delivery_state as BgDeliveryState,
    deadReason: row.dead_reason as BgDeadReason | null,
    acceptAttempts: row.accept_attempts,
    acceptRef: row.accept_ref,
    nextAttemptAt: row.next_attempt_at,
    acceptedAt: row.accepted_at,
    consumeNudges: row.consume_nudges,
    lastNudgeAt: row.last_nudge_at,
    consumedAt: row.consumed_at,
    readAt: row.read_at,
    readerSessionId: row.reader_session_id,
    lastError: row.last_error,
  };
}

function toRunRecord(row: RunRow): RunRecord {
  return {
    id: row.id,
    jobId: row.job_id,
    occurrenceId: row.occurrence_id,
    idempotencyKey: row.idempotency_key,
    triggerKind: row.trigger_kind as TriggerKind,
    status: row.status as RunStatus,
    failureClass: row.failure_class as FailureClass | null,
    skippedReason: row.skipped_reason,
    attemptNo: row.attempt_no,
    slot: row.slot ?? 0,
    parentRunId: row.parent_run_id,
    resumeFromStep: row.resume_from_step,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    tokensIn: row.tokens_in,
    tokensOut: row.tokens_out,
    cost: row.cost,
    summary: row.summary,
    sessionId: row.session_id,
  };
}

function toStepRecord(row: StepRow): StepRecord {
  return {
    runId: row.run_id,
    stepId: row.step_id,
    runner: row.runner as StepRecord["runner"],
    status: row.status as StepRecord["status"],
    exitCode: row.exit_code,
    stdout: row.stdout,
    stderr: row.stderr,
    output: row.stdout,
    tokensIn: row.tokens_in,
    tokensOut: row.tokens_out,
    durationMs: row.duration_ms,
    failureClass: (row.failure_class as FailureClass | null) ?? undefined,
    errorMessage: row.error_message ?? undefined,
    stdoutRef: row.stdout_ref ?? undefined,
    stderrRef: row.stderr_ref ?? undefined,
  };
}

function parseStringArrayColumn(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

export class Store {
  private readonly db: Database;
  private readonly clock: () => number;

  constructor(path: string, options: { now?: () => number; readonly?: boolean } = {}) {
    this.clock = options.now ?? (() => Date.now());
    this.db = new Database(path, { create: options.readonly !== true, readonly: options.readonly === true });
    if (options.readonly === true) {
      this.db.exec("PRAGMA busy_timeout = 3000;");
      return;
    }
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 3000;");
    this.migrate();
  }

  private migrate(): void {
    const applied = new Set<number>();
    try {
      const rows = this.db.query("SELECT version FROM schema_migrations").all() as Array<{ version: number }>;
      for (const row of rows) applied.add(row.version);
    } catch (error) {
      if (!/no such table/i.test((error as Error).message)) throw error;
      applied.clear();
    }
    for (let index = 0; index < MIGRATIONS.length; index++) {
      const version = index + 1;
      if (applied.has(version)) continue;
      const sql = MIGRATIONS[index];
      if (!sql) continue;
      this.db.transaction(() => {
        this.db.exec(sql);
        this.db
          .query("INSERT OR REPLACE INTO schema_migrations (version, applied_at) VALUES (?, ?)")
          .run(version, this.clock());
      })();
    }
  }

  close(): void {
    this.db.close();
  }

  upsertJob(job: PulseJob, specYaml: string, nextDueAt: number | null, now: number): void {
    this.db
      .query(
        `INSERT INTO jobs (id, name, spec_yaml, enabled, status, rules_version, next_due_at,
          consecutive_failures, iteration, source_path, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           spec_yaml = excluded.spec_yaml,
           enabled = excluded.enabled,
           rules_version = excluded.rules_version,
           next_due_at = CASE
             WHEN jobs.spec_yaml = excluded.spec_yaml THEN COALESCE(jobs.next_due_at, excluded.next_due_at)
             ELSE excluded.next_due_at
           END,
           source_path = excluded.source_path,
           updated_at = excluded.updated_at`,
      )
      .run(
        job.id,
        job.name,
        specYaml,
        job.enabled ? 1 : 0,
        job.status,
        job.rulesVersion,
        nextDueAt,
        job.sourcePath ?? null,
        now,
        now,
      );
  }

  getJobRow(id: string): JobRow | null {
    return (this.db.query("SELECT * FROM jobs WHERE id = ?").get(id) as JobRow | null) ?? null;
  }

  listJobRows(): JobRow[] {
    return this.db.query("SELECT * FROM jobs ORDER BY id").all() as JobRow[];
  }

  updateJobState(
    id: string,
    patch: {
      status?: JobStatus;
      nextDueAt?: number | null;
      pausedReason?: string | null;
      consecutiveFailures?: number;
      iteration?: number;
      enabled?: boolean;
    },
    now: number,
  ): void {
    const current = this.getJobRow(id);
    if (!current) return;
    const status = patch.status ?? (current.status as JobStatus);
    const nextDueAt = patch.nextDueAt !== undefined ? patch.nextDueAt : current.next_due_at;
    const failures = patch.consecutiveFailures ?? current.consecutive_failures;
    const iteration = patch.iteration ?? current.iteration;
    const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : current.enabled;
    const pausedReason =
      patch.pausedReason !== undefined ? patch.pausedReason : status === "active" ? null : current.paused_reason;
    this.db
      .query(
        `UPDATE jobs SET status = ?, next_due_at = ?, paused_reason = ?, consecutive_failures = ?, iteration = ?,
          enabled = ?, updated_at = ? WHERE id = ?`,
      )
      .run(status, nextDueAt, pausedReason, failures, iteration, enabled, now, id);
  }

  removeJob(id: string): void {
    this.db.transaction(() => {
      this.db.query("DELETE FROM jobs WHERE id = ?").run(id);
      this.db.query("DELETE FROM kv_state WHERE key = ?").run(`a2a_rate:${id}`);
    })();
  }

  insertRun(input: NewRunInput): { run: RunRecord; duplicated: boolean } {
    const existing = this.db
      .query("SELECT * FROM runs WHERE idempotency_key = ?")
      .get(input.idempotencyKey) as RunRow | null;
    if (existing) return { run: toRunRecord(existing), duplicated: true };
    try {
      this.db
        .query(
          `INSERT INTO runs (id, job_id, occurrence_id, idempotency_key, trigger_kind, status,
            attempt_no, parent_run_id, resume_from_step, slot, started_at)
           VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.jobId,
          input.occurrenceId,
          input.idempotencyKey,
          input.triggerKind,
          input.attemptNo,
          input.parentRunId ?? null,
          input.resumeFromStep ?? null,
          input.slot ?? 0,
          input.startedAt,
        );
    } catch (error) {
      const raced = this.db
        .query("SELECT * FROM runs WHERE idempotency_key = ?")
        .get(input.idempotencyKey) as RunRow | null;
      if (raced) return { run: toRunRecord(raced), duplicated: true };
      throw error;
    }
    const row = this.db.query("SELECT * FROM runs WHERE id = ?").get(input.id) as RunRow;
    return { run: toRunRecord(row), duplicated: false };
  }

  updateRunFailure(runId: string, failureClass: string, reason: string, now: number): void {
    this.db
      .query(
        `UPDATE runs SET status = 'failed', failure_class = ?, skipped_reason = ?, finished_at = ?,
           summary = COALESCE(summary, ?) WHERE id = ?`,
      )
      .run(failureClass, reason, now, reason, runId);
  }

  finishRun(
    id: string,
    patch: {
      status: RunStatus;
      failureClass?: FailureClass;
      skippedReason?: string;
      finishedAt: number;
      tokensIn: number;
      tokensOut: number;
      summary: string;
      sessionId?: string;
    },
  ): void {
    this.db
      .query(
        `UPDATE runs SET status = ?, failure_class = ?, skipped_reason = ?, finished_at = ?,
          tokens_in = ?, tokens_out = ?, summary = ?, session_id = COALESCE(?, session_id)
         WHERE id = ?`,
      )
      .run(
        patch.status,
        patch.failureClass ?? null,
        patch.skippedReason ?? null,
        patch.finishedAt,
        patch.tokensIn,
        patch.tokensOut,
        patch.summary,
        patch.sessionId ?? null,
        id,
      );
  }

  getRun(id: string): RunRecord | null {
    const row = this.db.query("SELECT * FROM runs WHERE id = ?").get(id) as RunRow | null;
    return row ? toRunRecord(row) : null;
  }

  findRunByIdempotencyKey(key: string): RunRecord | null {
    const row = this.db.query("SELECT * FROM runs WHERE idempotency_key = ?").get(key) as RunRow | null;
    return row ? toRunRecord(row) : null;
  }

  listRuns(jobId: string, limit = 20): RunRecord[] {
    const rows = this.db
      .query("SELECT * FROM runs WHERE job_id = ? ORDER BY started_at DESC LIMIT ?")
      .all(jobId, limit) as RunRow[];
    return rows.map(toRunRecord);
  }

  listRecentRuns(limit = 20): RunRecord[] {
    const rows = this.db
      .query("SELECT * FROM runs ORDER BY started_at DESC LIMIT ?")
      .all(limit) as RunRow[];
    return rows.map(toRunRecord);
  }

  insertStep(runId: string, outcome: StepOutcome, tokensIn: number, tokensOut: number, fingerprint?: string): void {
    this.db
      .query(
        `INSERT INTO steps (run_id, step_id, runner, status, exit_code, stdout, stderr,
          stdout_ref, stderr_ref, tokens_in, tokens_out, duration_ms, error_fingerprint, failure_class, error_message)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id, step_id) DO UPDATE SET
           status = excluded.status,
           exit_code = excluded.exit_code,
           stdout = excluded.stdout,
           stderr = excluded.stderr,
           stdout_ref = excluded.stdout_ref,
           stderr_ref = excluded.stderr_ref,
           tokens_in = excluded.tokens_in,
           tokens_out = excluded.tokens_out,
           duration_ms = excluded.duration_ms,
           error_fingerprint = excluded.error_fingerprint,
           failure_class = excluded.failure_class,
           error_message = excluded.error_message`,
      )
      .run(
        runId,
        outcome.stepId,
        outcome.runner,
        outcome.status,
        outcome.exitCode,
        outcome.stdout,
        outcome.stderr,
        outcome.stdoutRef ?? null,
        outcome.stderrRef ?? null,
        tokensIn,
        tokensOut,
        outcome.durationMs,
        fingerprint ?? null,
        outcome.failureClass ?? null,
        outcome.errorMessage ?? null,
      );
  }

  listSteps(runId: string): StepRecord[] {
    const rows = this.db.query("SELECT * FROM steps WHERE run_id = ? ORDER BY rowid").all(runId) as StepRow[];
    return rows.map(toStepRecord);
  }

  kvGet(key: string): string | null {
    const row = this.db.query("SELECT value FROM kv_state WHERE key = ?").get(key) as { value: string } | null;
    return row?.value ?? null;
  }

  kvSet(key: string, value: string, now: number): void {
    this.db
      .query(
        `INSERT INTO kv_state (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, now);
  }

  sumTokensSince(jobId: string, since: number): number {
    const row = this.db
      .query("SELECT COALESCE(SUM(tokens_in + tokens_out), 0) AS total FROM runs WHERE job_id = ? AND started_at >= ?")
      .get(jobId, since) as { total: number } | null;
    return row?.total ?? 0;
  }

  countOccurrencesSince(jobId: string, since: number): number {
    const row = this.db
      .query("SELECT COUNT(DISTINCT occurrence_id) AS total FROM runs WHERE job_id = ? AND started_at >= ?")
      .get(jobId, since) as { total: number } | null;
    return row?.total ?? 0;
  }

  usageByJob(since: number): Array<{ key: string; runs: number; tokensIn: number; tokensOut: number }> {
    return this.db
      .query(
        `SELECT job_id AS key, COUNT(*) AS runs,
                COALESCE(SUM(tokens_in), 0) AS tokensIn,
                COALESCE(SUM(tokens_out), 0) AS tokensOut
         FROM runs WHERE started_at >= ? GROUP BY job_id ORDER BY (tokensIn + tokensOut) DESC`,
      )
      .all(since) as Array<{ key: string; runs: number; tokensIn: number; tokensOut: number }>;
  }

  usageByDay(since: number, zone?: string): Array<{ key: string; runs: number; tokensIn: number; tokensOut: number }> {
    const rows = this.db
      .query("SELECT started_at, tokens_in, tokens_out FROM runs WHERE started_at >= ? ORDER BY started_at ASC")
      .all(since) as Array<{ started_at: number; tokens_in: number; tokens_out: number }>;
    const buckets = new Map<string, { runs: number; tokensIn: number; tokensOut: number }>();
    for (const row of rows) {
      const parts = getZonedParts(row.started_at, zone);
      const key = `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
      const bucket = buckets.get(key) ?? { runs: 0, tokensIn: 0, tokensOut: 0 };
      bucket.runs += 1;
      bucket.tokensIn += row.tokens_in;
      bucket.tokensOut += row.tokens_out;
      buckets.set(key, bucket);
    }
    return [...buckets.entries()]
      .map(([key, value]) => ({ key, ...value }))
      .sort((a, b) => a.key.localeCompare(b.key));
  }

  recentFingerprints(jobId: string, limit: number): string[] {
    const rows = this.db
      .query(
        `SELECT fp FROM (
           SELECT fp, started_at FROM (
             SELECT s.error_fingerprint AS fp, r.started_at AS started_at,
                    ROW_NUMBER() OVER (
                      PARTITION BY r.occurrence_id ORDER BY r.attempt_no DESC, r.started_at DESC
                    ) AS rn
             FROM steps s JOIN runs r ON r.id = s.run_id
             WHERE r.job_id = ? AND s.error_fingerprint IS NOT NULL
           ) WHERE rn = 1
           ORDER BY started_at DESC LIMIT ?
         ) ORDER BY started_at ASC`,
      )
      .all(jobId, limit) as Array<{ fp: string }>;
    return rows.map((row) => row.fp);
  }

  acquireLease(key: string, holder: string, ttlSec: number, now: number): boolean {
    const result = this.db
      .query(
        `INSERT INTO leases (key, holder, expires_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
         WHERE leases.expires_at <= ? OR leases.holder = excluded.holder`,
      )
      .run(key, holder, now + ttlSec * 1000, now);
    return Number(result.changes ?? 0) > 0;
  }

  releaseLease(key: string, holder: string): void {
    this.db.query("DELETE FROM leases WHERE key = ? AND holder = ?").run(key, holder);
  }

  hasLease(key: string, now: number): boolean {
    const row = this.db.query("SELECT expires_at FROM leases WHERE key = ?").get(key) as
      | { expires_at: number }
      | null;
    return row !== null && row.expires_at > now;
  }

  recordNotification(input: {
    id: string;
    jobId: string;
    runId: string;
    channel: string;
    kind: string;
    fingerprint?: string;
    severity: string;
    createdAt: number;
    suppressed: boolean;
    ackAt?: number;
    deliveryState?: "delivered" | "failed" | "suppressed";
    summary?: string;
  }): void {
    this.db
      .query(
        `INSERT INTO notifications (id, job_id, run_id, channel, kind, fingerprint, severity, created_at, suppressed, ack_at, delivery_state, summary)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.jobId,
        input.runId,
        input.channel,
        input.kind,
        input.fingerprint ?? null,
        input.severity,
        input.createdAt,
        input.suppressed ? 1 : 0,
        input.ackAt ?? null,
        input.deliveryState ?? (input.suppressed ? "suppressed" : "delivered"),
        input.summary ?? null,
      );
  }

  findRecentNotification(
    jobId: string,
    fingerprint: string,
    since: number,
  ): { id: string; createdAt: number } | null {
    const row = this.db
      .query(
        `SELECT id, created_at AS createdAt FROM notifications
         WHERE job_id = ? AND fingerprint = ? AND suppressed = 0 AND created_at >= ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(jobId, fingerprint, since) as { id: string; createdAt: number } | null;
    return row ?? null;
  }

  countNotificationsForFingerprint(jobId: string, fingerprint: string, since: number): number {
    const row = this.db
      .query(
        `SELECT COUNT(*) AS total FROM notifications
         WHERE job_id = ? AND fingerprint = ? AND created_at >= ?`,
      )
      .get(jobId, fingerprint, since) as { total: number } | null;
    return row?.total ?? 0;
  }

  hasEscalation(jobId: string, fingerprint: string, since: number): boolean {
    const row = this.db
      .query(
        `SELECT 1 AS hit FROM notifications
         WHERE job_id = ? AND fingerprint = ? AND kind = 'critical' AND created_at >= ? LIMIT 1`,
      )
      .get(jobId, fingerprint, since) as { hit: number } | null;
    return row?.hit === 1;
  }

  listNotifications(limit = 20): Array<{
    id: string;
    jobId: string;
    runId: string;
    severity: string;
    kind: string;
    fingerprint: string | null;
    createdAt: number;
    suppressed: boolean;
    ackAt: number | null;
  }> {
    const rows = this.db
      .query(
        `SELECT id, job_id AS jobId, run_id AS runId, severity, kind, fingerprint,
                created_at AS createdAt, suppressed, ack_at AS ackAt
         FROM notifications ORDER BY created_at DESC LIMIT ?`,
      )
      .all(limit) as Array<{
      id: string;
      jobId: string;
      runId: string;
      severity: string;
      kind: string;
      fingerprint: string | null;
      createdAt: number;
      suppressed: number;
      ackAt: number | null;
    }>;
    return rows.map((row) => ({
      id: row.id,
      jobId: row.jobId,
      runId: row.runId,
      severity: row.severity,
      kind: row.kind,
      fingerprint: row.fingerprint,
      createdAt: row.createdAt,
      suppressed: row.suppressed === 1,
      ackAt: row.ackAt,
    }));
  }

  ackNotification(id: string, now: number): boolean {
    const result = this.db.query("UPDATE notifications SET ack_at = ? WHERE id = ?").run(now, id);
    return Number(result.changes ?? 0) > 0;
  }

  pendingAcks(olderThan: number, limit = 100): Array<{
    id: string;
    jobId: string;
    severity: string;
    createdAt: number;
    fingerprint: string | null;
    channel: string;
    summary: string | null;
  }> {
    return this.db
      .query(
        `SELECT id, job_id AS jobId, severity, created_at AS createdAt, fingerprint, channel, summary
         FROM notifications WHERE severity = 'critical' AND ack_at IS NULL AND suppressed = 0
           AND delivery_state = 'delivered' AND kind NOT IN ('reminder') AND created_at <= ?
         ORDER BY created_at ASC LIMIT ?`,
      )
      .all(olderThan, limit) as Array<{
      id: string;
      jobId: string;
      severity: string;
      createdAt: number;
      fingerprint: string | null;
      channel: string;
      summary: string | null;
    }>;
  }
  failStaleRuns(cutoff: number, now: number): number {
    const result = this.db
      .query(
        `UPDATE runs SET status = 'failed', failure_class = 'interrupted', finished_at = ?,
           summary = COALESCE(summary, 'interrupted')
         WHERE status IN ('running','queued') AND started_at < ?`,
      )
      .run(now, cutoff);
    return Number(result.changes ?? 0);
  }

  vacuum(): void {
    this.db.exec("VACUUM;");
  }

  prune(now: number, retentionMs: number, jobId?: string): number {
    const cutoff = now - retentionMs;
    const scoped = jobId !== undefined;
    let removed = 0;
    this.db.transaction(() => {
      this.db
        .query(
          `DELETE FROM steps WHERE run_id IN (
             SELECT id FROM runs WHERE started_at < ? AND status NOT IN ('running','queued')
             ${scoped ? "AND job_id = ?" : ""}
           )`,
        )
        .run(...(scoped ? [cutoff, jobId] : [cutoff]));
      const result = this.db
        .query(
          `DELETE FROM runs WHERE started_at < ? AND status NOT IN ('running','queued')
           ${scoped ? "AND job_id = ?" : ""}`,
        )
        .run(...(scoped ? [cutoff, jobId] : [cutoff]));
      removed = Number(result.changes ?? 0);
    })();
    return removed;
  }

  pruneNotifications(now: number, retentionMs: number, jobId?: string): number {
    const cutoff = now - retentionMs;
    const scoped = jobId !== undefined;
    let removed = 0;
    this.db.transaction(() => {
      const rows = this.db
        .query(
          `SELECT id FROM notifications
           WHERE created_at < ? AND NOT (severity = 'critical' AND ack_at IS NULL)
           ${scoped ? "AND job_id = ?" : ""}`,
        )
        .all(...(scoped ? [cutoff, jobId] : [cutoff])) as Array<{ id: string }>;
      const result = this.db
        .query(
          `DELETE FROM notifications
           WHERE created_at < ? AND NOT (severity = 'critical' AND ack_at IS NULL)
           ${scoped ? "AND job_id = ?" : ""}`,
        )
        .run(...(scoped ? [cutoff, jobId] : [cutoff]));
      removed = Number(result.changes ?? 0);
      for (const row of rows) {
        this.db.query("DELETE FROM kv_state WHERE key LIKE ?").run(`reminder:${row.id}:%`);
        this.db.query("DELETE FROM kv_state WHERE key = ?").run(`reminder_count:${row.id}`);
      }
    })();
    return removed;
  }

  createA2aTask(input: {
    id: string;
    messageId: string;
    jobId: string;
    occurrenceId: string;
    state: string;
    summary?: string;
    runId?: string;
    callbackUrl?: string;
    now: number;
  }): void {
    this.db
      .query(
        `INSERT INTO a2a_tasks (id, message_id, job_id, occurrence_id, state, summary, run_id, callback_url, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.messageId,
        input.jobId,
        input.occurrenceId,
        input.state,
        input.summary ?? null,
        input.runId ?? null,
        input.callbackUrl ?? null,
        input.now,
        input.now,
      );
  }

  updateA2aTask(
    id: string,
    patch: { state?: string; summary?: string; runId?: string; now: number },
  ): void {
    const current = this.getA2aTask(id);
    if (!current) return;
    this.db
      .query("UPDATE a2a_tasks SET state = ?, summary = ?, run_id = ?, updated_at = ? WHERE id = ?")
      .run(
        patch.state ?? current.state,
        patch.summary ?? current.summary,
        patch.runId ?? current.runId,
        patch.now,
        id,
      );
  }

  getA2aTask(id: string): {
    id: string;
    messageId: string;
    jobId: string;
    occurrenceId: string;
    state: string;
    summary: string | null;
    runId: string | null;
    callbackUrl: string | null;
    createdAt: number;
    updatedAt: number;
  } | null {
    const row = this.db
      .query(
        `SELECT id, message_id AS messageId, job_id AS jobId, occurrence_id AS occurrenceId,
                state, summary, run_id AS runId, callback_url AS callbackUrl,
                created_at AS createdAt, updated_at AS updatedAt
         FROM a2a_tasks WHERE id = ?`,
      )
      .get(id) as
      | {
          id: string;
          messageId: string;
          jobId: string;
          occurrenceId: string;
          state: string;
          summary: string | null;
          runId: string | null;
          callbackUrl: string | null;
          createdAt: number;
          updatedAt: number;
        }
      | null;
    return row ?? null;
  }

  findA2aTaskByMessageId(jobId: string, messageId: string): ReturnType<Store["getA2aTask"]> {
    const scoped = `${jobId}|${messageId}`;
    const row = this.db.query("SELECT id FROM a2a_tasks WHERE message_id = ?").get(scoped) as
      | { id: string }
      | null;
    if (row) return this.getA2aTask(row.id);
    const legacy = this.db
      .query("SELECT id FROM a2a_tasks WHERE message_id = ? AND job_id = ?")
      .get(messageId, jobId) as { id: string } | null;
    return legacy ? this.getA2aTask(legacy.id) : null;
  }

  pruneOrphanA2aTasks(now: number, retentionMs: number): number {
    const cutoff = now - retentionMs;
    const rows = this.db
      .query(
        `SELECT id, job_id AS jobId FROM a2a_tasks
         WHERE created_at < ? AND state != 'working' AND job_id NOT IN (SELECT id FROM jobs)`,
      )
      .all(cutoff) as Array<{ id: string; jobId: string }>;
    let removed = 0;
    for (const row of rows) {
      this.db.query("DELETE FROM a2a_callbacks WHERE task_id = ?").run(row.id);
      const result = this.db.query("DELETE FROM a2a_tasks WHERE id = ?").run(row.id);
      removed += Number(result.changes ?? 0);
      this.db.query("DELETE FROM kv_state WHERE key = ?").run(`a2a_rate:${row.jobId}`);
    }
    return removed;
  }

  countStaleRuns(cutoff: number): number {
    const row = this.db
      .query("SELECT COUNT(*) AS total FROM runs WHERE status IN ('running','queued') AND started_at < ?")
      .get(cutoff) as { total: number } | null;
    return row?.total ?? 0;
  }

  cancelRunsByOccurrence(jobId: string, occurrenceId: string, now: number): number {
    const result = this.db
      .query(
        `UPDATE runs SET status = 'canceled', failure_class = 'user_cancel', finished_at = ?,
           summary = COALESCE(summary, 'canceled') WHERE job_id = ? AND occurrence_id = ?
           AND status IN ('running','queued')`,
      )
      .run(now, jobId, occurrenceId);
    return Number(result.changes ?? 0);
  }

  bumpA2aWindow(jobId: string, windowStart: number, limit: number): { allowed: boolean; count: number; resetAt: number } {
    const key = `a2a_rate:${jobId}`;
    const resetAt = windowStart + 3_600_000;
    let count = 0;
    this.db.transaction(() => {
      const row = this.db.query("SELECT value FROM kv_state WHERE key = ?").get(key) as { value: string } | null;
      let windowValue = 0;
      if (row) {
        try {
          const parsed = JSON.parse(row.value) as { w?: number; c?: number };
          windowValue = Number(parsed.w ?? 0);
          count = windowValue === windowStart ? Number(parsed.c ?? 0) : 0;
        } catch {
          count = 0;
        }
      }
      count += 1;
      this.db
        .query(
          `INSERT INTO kv_state (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .run(key, JSON.stringify({ w: windowStart, c: count }), this.clock());
    })();
    return { allowed: count <= limit, count, resetAt };
  }

  upsertExposure(input: {
    jobId: string;
    capability: string;
    description?: string;
    inputSchema?: Record<string, unknown>;
    outputSchema?: Record<string, unknown>;
    allowedCallers?: string[];
    now: number;
  }): void {
    this.db
      .query(
        `INSERT INTO exposures (job_id, capability, description, input_schema, output_schema, allowed_callers, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(job_id) DO UPDATE SET capability = excluded.capability, description = excluded.description,
           input_schema = excluded.input_schema, output_schema = excluded.output_schema,
           allowed_callers = excluded.allowed_callers, updated_at = excluded.updated_at`,
      )
      .run(
        input.jobId,
        input.capability,
        input.description ?? null,
        input.inputSchema ? JSON.stringify(input.inputSchema) : null,
        input.outputSchema ? JSON.stringify(input.outputSchema) : null,
        input.allowedCallers ? JSON.stringify(input.allowedCallers) : null,
        input.now,
      );
  }
  listExposures(): Array<{
    jobId: string;
    capability: string;
    description: string | null;
    inputSchema: Record<string, unknown> | null;
    outputSchema: Record<string, unknown> | null;
    allowedCallers: string[];
  }> {
    const rows = this.db
      .query(
        "SELECT job_id AS jobId, capability, description, input_schema, output_schema, allowed_callers FROM exposures ORDER BY job_id",
      )
      .all() as Array<{
      jobId: string;
      capability: string;
      description: string | null;
      input_schema: string | null;
      output_schema: string | null;
      allowed_callers: string | null;
    }>;
    return rows.map((row) => ({
      jobId: row.jobId,
      capability: row.capability,
      description: row.description,
      inputSchema: row.input_schema ? (JSON.parse(row.input_schema) as Record<string, unknown>) : null,
      outputSchema: row.output_schema ? (JSON.parse(row.output_schema) as Record<string, unknown>) : null,
      allowedCallers: parseStringArrayColumn(row.allowed_callers),
    }));
  }

  deleteMissingExposures(keepJobIds: string[]): number {
    if (keepJobIds.length === 0) {
      return Number(this.db.query("DELETE FROM exposures").run().changes ?? 0);
    }
    const placeholders = keepJobIds.map(() => "?").join(",");
    return Number(
      this.db
        .query(`DELETE FROM exposures WHERE job_id NOT IN (${placeholders})`)
        .run(...keepJobIds).changes ?? 0,
    );
  }

  failStaleA2aTasks(now: number): number {
    const rows = this.db
      .query("SELECT id, callback_url AS callbackUrl FROM a2a_tasks WHERE state = 'working'")
      .all() as Array<{ id: string; callbackUrl: string | null }>;
    const tx = this.db.transaction(() => {
      this.db
        .query(
          `UPDATE a2a_tasks SET state = 'failed', summary = COALESCE(summary, 'interrupted'), updated_at = ?
           WHERE state = 'working'`,
        )
        .run(now);
      for (const row of rows) {
        if (row.callbackUrl) this.enqueueA2aCallback(row.id, now);
      }
    });
    tx();
    return rows.length;
  }

  finalizeA2aTaskAndEnqueue(
    id: string,
    patch: { state: string; summary?: string; runId?: string; now: number },
  ): void {
    const tx = this.db.transaction(() => {
      const current = this.getA2aTask(id);
      if (!current) return;
      const terminal = current.state !== "working";
      this.db
        .query("UPDATE a2a_tasks SET state = ?, summary = ?, run_id = ?, updated_at = ? WHERE id = ?")
        .run(
          terminal ? current.state : patch.state,
          (terminal ? current.summary ?? patch.summary : patch.summary) ?? null,
          patch.runId ?? current.runId,
          patch.now,
          id,
        );
      if (terminal) return;
      if (current.callbackUrl) this.enqueueA2aCallback(id, patch.now);
    });
    tx();
  }

  enqueueA2aCallback(taskId: string, now: number): void {
    this.db
      .query(
        `INSERT INTO a2a_callbacks (task_id, state, attempts, next_attempt_at, last_error, created_at, updated_at)
         VALUES (?, 'pending', 0, ?, NULL, ?, ?)
         ON CONFLICT(task_id) DO UPDATE SET
           state = 'pending', attempts = 0, next_attempt_at = excluded.next_attempt_at,
           last_error = NULL, updated_at = excluded.updated_at
         WHERE a2a_callbacks.state NOT IN ('delivered', 'failed')`,
      )
      .run(taskId, now, now, now);
  }

  getA2aCallback(taskId: string): A2aCallbackRow | null {
    const row = this.db
      .query(
        `SELECT task_id AS taskId, state, attempts, next_attempt_at AS nextAttemptAt,
                last_error AS lastError, created_at AS createdAt, updated_at AS updatedAt
         FROM a2a_callbacks WHERE task_id = ?`,
      )
      .get(taskId) as A2aCallbackRow | null;
    return row ?? null;
  }

  claimDueCallbacks(now: number, limit: number, leaseMs: number): Array<{ taskId: string; attempts: number }> {
    return this.db
      .query(
        `UPDATE a2a_callbacks SET next_attempt_at = ? + ?, updated_at = ?
         WHERE task_id IN (
           SELECT task_id FROM a2a_callbacks WHERE state = 'pending' AND next_attempt_at <= ?
           ORDER BY next_attempt_at LIMIT ?
         ) AND state = 'pending'
         RETURNING task_id AS taskId, attempts`,
      )
      .all(now, leaseMs, now, now, limit) as Array<{ taskId: string; attempts: number }>;
  }

  markA2aCallbackDelivered(taskId: string, now: number): void {
    this.db
      .query("UPDATE a2a_callbacks SET state = 'delivered', last_error = NULL, updated_at = ? WHERE task_id = ?")
      .run(now, taskId);
  }

  markA2aCallbackFailure(
    taskId: string,
    attempts: number,
    nextAttemptAt: number,
    lastError: string,
    now: number,
  ): A2aCallbackState {
    const state: A2aCallbackState = attempts >= 10 ? "failed" : "pending";
    this.db
      .query(
        "UPDATE a2a_callbacks SET state = ?, attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ? WHERE task_id = ?",
      )
      .run(state, attempts, nextAttemptAt, lastError, now, taskId);
    return state;
  }

  deleteExposure(jobId: string): void {
    this.db.query("DELETE FROM exposures WHERE job_id = ?").run(jobId);
  }

  pruneA2aTasks(now: number, retentionMs: number, activeIds: string[] = []): number {
    const cutoff = now - retentionMs;
    const rows = this.db
      .query("SELECT id FROM a2a_tasks WHERE created_at < ? AND state != 'working'")
      .all(cutoff) as Array<{ id: string }>;
    let removed = 0;
    for (const row of rows) {
      if (activeIds.includes(row.id)) continue;
      const pending = this.db
        .query("SELECT 1 AS hit FROM a2a_callbacks WHERE task_id = ? AND state = 'pending'")
        .get(row.id) as { hit: number } | null;
      if (pending) continue;
      this.db.query("DELETE FROM a2a_callbacks WHERE task_id = ?").run(row.id);
      const result = this.db.query("DELETE FROM a2a_tasks WHERE id = ?").run(row.id);
      removed += Number(result.changes ?? 0);
    }
    return removed;
  }

  statsSnapshot(now: number): {
    jobsByStatus: Record<string, number>;
    runs24hByStatus: Record<string, number>;
    unackedCritical: number;
    todayTokens: number;
    tokens24h: number;
    notificationsTotal: number;
    runsTotal: number;
    a2aTasks: number;
    a2aWorking: number;
    exposuresTotal: number;
  } {
    const safe = <T>(query: () => T, fallback: T): T => {
      try {
        return query();
      } catch {
        return fallback;
      }
    };
    const groupCounts = (sql: string, arg?: number): Record<string, number> =>
      safe(() => {
        const rows = (arg === undefined ? this.db.query(sql).all() : this.db.query(sql).all(arg)) as Array<{
          status: string;
          total: number;
        }>;
        const out: Record<string, number> = {};
        for (const row of rows) out[row.status] = row.total;
        return out;
      }, {});
    const jobsByStatus = groupCounts("SELECT status, COUNT(*) AS total FROM jobs GROUP BY status");
    const runs24hByStatus = groupCounts(
      "SELECT status, COUNT(*) AS total FROM runs WHERE started_at >= ? GROUP BY status",
      now - 86_400_000,
    );
    const unackedCritical = safe(() => {
      const row = this.db
        .query(
          "SELECT COUNT(*) AS total FROM notifications WHERE severity = 'critical' AND ack_at IS NULL AND suppressed = 0 AND delivery_state = 'delivered'",
        )
        .get() as { total: number } | null;
      return row?.total ?? 0;
    }, 0);
    const todayTokens = safe(() => {
      const row = this.db
        .query("SELECT COALESCE(SUM(tokens_in + tokens_out), 0) AS total FROM runs WHERE started_at >= ?")
        .get(now - 86_400_000) as { total: number } | null;
      return row?.total ?? 0;
    }, 0);
    const notificationsTotal = safe(() => {
      const row = this.db.query("SELECT COUNT(*) AS total FROM notifications").get() as { total: number } | null;
      return row?.total ?? 0;
    }, 0);
    const runsTotal = safe(() => {
      const row = this.db.query("SELECT COUNT(*) AS total FROM runs").get() as { total: number } | null;
      return row?.total ?? 0;
    }, 0);
    const a2aTasks = safe(() => {
      const row = this.db.query("SELECT COUNT(*) AS total FROM a2a_tasks").get() as { total: number } | null;
      return row?.total ?? 0;
    }, 0);
    const a2aWorking = safe(() => {
      const row = this.db
        .query("SELECT COUNT(*) AS total FROM a2a_tasks WHERE state = 'working'")
        .get() as { total: number } | null;
      return row?.total ?? 0;
    }, 0);
    const exposuresTotal = safe(() => {
      const row = this.db.query("SELECT COUNT(*) AS total FROM exposures").get() as { total: number } | null;
      return row?.total ?? 0;
    }, 0);
    return {
      jobsByStatus,
      runs24hByStatus,
      unackedCritical,
      todayTokens,
      tokens24h: todayTokens,
      notificationsTotal,
      runsTotal,
      a2aTasks,
      a2aWorking,
      exposuresTotal,
    };
  }
  hasAnyActiveRuns(): boolean {
    const row = this.db
      .query("SELECT 1 AS hit FROM runs WHERE status IN ('running','queued') LIMIT 1")
      .get() as { hit: number } | null;
    return row?.hit === 1;
  }

  vacuumSafe(): { ok: boolean; error?: string } {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        this.db.exec("VACUUM;");
        return { ok: true };
      } catch (error) {
        const message = (error as Error).message;
        if (!/busy|locked/i.test(message)) return { ok: false, error: message };
      }
    }
    return { ok: false, error: "vacuum busy after 3 attempts" };
  }

  hasActiveRuns(jobId: string): boolean {
    const row = this.db
      .query("SELECT 1 AS hit FROM runs WHERE job_id = ? AND status IN ('running','queued') LIMIT 1")
      .get(jobId) as { hit: number } | null;
    return row?.hit === 1;
  }

  pruneOrphanRuns(now: number, retentionMs: number): number {
    const cutoff = now - retentionMs;
    let removed = 0;
    this.db.transaction(() => {
      this.db
        .query(
          `DELETE FROM steps WHERE run_id IN (
             SELECT id FROM runs
             WHERE started_at < ? AND status NOT IN ('running','queued')
               AND job_id NOT IN (SELECT id FROM jobs)
           )`,
        )
        .run(cutoff);
      const result = this.db
        .query(
          `DELETE FROM runs
           WHERE started_at < ? AND status NOT IN ('running','queued')
             AND job_id NOT IN (SELECT id FROM jobs)`,
        )
        .run(cutoff);
      removed = Number(result.changes ?? 0);
    })();
    return removed;
  }

  pruneOrphanNotifications(now: number, retentionMs: number): number {
    const cutoff = now - retentionMs;
    const result = this.db
      .query(
        `DELETE FROM notifications
         WHERE created_at < ? AND NOT (severity = 'critical' AND ack_at IS NULL)
           AND job_id NOT IN (SELECT id FROM jobs)`,
      )
      .run(cutoff);
    return Number(result.changes ?? 0);
  }

  insertBgTask(task: BgTask): { task: BgTask; duplicated: boolean } {
    const result = this.db
      .query(
        `INSERT INTO bg_tasks (
          id, idempotency_key, owner_session_id, child_session_id, prompt, cwd, agent, model,
          source, source_ref, mode, progress_mode, notify_mode, status, failure_class, deadline_at, created_at,
          started_at, finished_at, last_event_at, last_message_id, thread_id, result_mode
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(idempotency_key) DO NOTHING`,
      )
      .run(
        task.id,
        task.idempotencyKey,
        task.ownerSessionId,
        task.childSessionId,
        task.prompt,
        task.cwd,
        task.agent,
        task.model,
        task.source,
        task.sourceRef,
        task.mode,
        task.progressMode,
        task.notifyMode,
        task.status,
        task.failureClass,
        task.deadlineAt,
        task.createdAt,
        task.startedAt,
        task.finishedAt,
        task.lastEventAt,
        task.lastMessageId,
        task.threadId,
        task.resultMode,
      );
    if (Number(result.changes ?? 0) === 0) {
      const existing = this.findBgTaskByIdempotencyKey(task.idempotencyKey);
      if (existing) return { task: existing, duplicated: true };
    }
    return { task, duplicated: false };
  }

  findBgTaskByIdempotencyKey(key: string): BgTask | null {
    const row = this.db.query("SELECT * FROM bg_tasks WHERE idempotency_key = ?").get(key) as BgTaskRow | null;
    return row ? toBgTask(row) : null;
  }

  getBgTask(id: string): BgTask | null {
    const row = this.db.query("SELECT * FROM bg_tasks WHERE id = ?").get(id) as BgTaskRow | null;
    return row ? toBgTask(row) : null;
  }

  listBgTasks(filter: { ownerSessionId?: string; statuses?: BgTaskStatus[]; threadId?: string } = {}): BgTask[] {
    const clauses: string[] = [];
    const params: Array<string> = [];
    if (filter.ownerSessionId) {
      clauses.push("owner_session_id = ?");
      params.push(filter.ownerSessionId);
    }
    if (filter.threadId) {
      clauses.push("thread_id = ?");
      params.push(filter.threadId);
    }
    if (filter.statuses && filter.statuses.length > 0) {
      clauses.push(`status IN (${filter.statuses.map(() => "?").join(",")})`);
      params.push(...filter.statuses);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.query(`SELECT * FROM bg_tasks${where} ORDER BY created_at DESC`).all(...params) as BgTaskRow[];
    return rows.map(toBgTask);
  }

  markBgTaskRunning(id: string, childSessionId: string, at: number): boolean {
    const result = this.db
      .query(
        `UPDATE bg_tasks SET status = 'running', child_session_id = ?, started_at = ?, last_event_at = ?
         WHERE id = ? AND status = 'spawning'`,
      )
      .run(childSessionId, at, at, id);
    return Number(result.changes ?? 0) > 0;
  }

  insertBgNotice(notice: {
    id: string;
    fromSessionId: string | null;
    toSessionId: string;
    message: string;
    noReply: boolean;
    createdAt: number;
    wake?: "queue" | "none";
  }): void {
    this.db
      .query(
        `INSERT INTO bg_notices (id, from_session_id, to_session_id, message, no_reply, created_at, wake)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        notice.id,
        notice.fromSessionId,
        notice.toSessionId,
        notice.message,
        notice.noReply ? 1 : 0,
        notice.createdAt,
        notice.wake ?? "queue",
      );
  }

  findRecentBgNotice(toSessionId: string, message: string, since: number): string | null {
    const row = this.db
      .query(
        `SELECT id FROM bg_notices
          WHERE to_session_id = ? AND message = ? AND created_at >= ?
          ORDER BY created_at DESC LIMIT 1`,
      )
      .get(toSessionId, message, since) as { id: string } | null;
    return row?.id ?? null;
  }

  countBgNotices(toSessionId: string, since = 0): number {
    const row = this.db
      .query("SELECT COUNT(*) AS n FROM bg_notices WHERE to_session_id = ? AND created_at >= ?")
      .get(toSessionId, since) as { n: number } | null;
    return Number(row?.n ?? 0);
  }

  listPendingBgNotices(limit = 20): Array<{
    id: string;
    fromSessionId: string | null;
    toSessionId: string;
    message: string;
    noReply: boolean;
    attempts: number;
  }> {
    const rows = this.db
      .query(
        `SELECT id, from_session_id AS fromSessionId, to_session_id AS toSessionId, message,
                no_reply AS noReply, attempts
           FROM bg_notices
          WHERE delivered_at IS NULL AND attempts < 3
          ORDER BY created_at ASC LIMIT ?`,
      )
      .all(limit) as Array<{
      id: string;
      fromSessionId: string | null;
      toSessionId: string;
      message: string;
      noReply: number;
      attempts: number;
    }>;
    return rows.map((row) => ({
      id: row.id,
      fromSessionId: row.fromSessionId,
      toSessionId: row.toSessionId,
      message: row.message,
      noReply: row.noReply === 1,
      attempts: row.attempts,
    }));
  }

  markBgNoticeDelivered(id: string, at: number): void {
    this.db.query("UPDATE bg_notices SET delivered_at = ?, attempts = attempts + 1 WHERE id = ?").run(at, id);
  }

  failBgNoticePermanently(id: string, error: string): void {
    this.db
      .query("UPDATE bg_notices SET attempts = 3, last_error = ? WHERE id = ?")
      .run(error.slice(0, 200), id);
  }

  markBgNoticeFailed(id: string, error: string): void {
    this.db
      .query("UPDATE bg_notices SET attempts = attempts + 1, last_error = ? WHERE id = ?")
      .run(error.slice(0, 200), id);
  }

  listBgNotices(toSessionId: string, limit = 20): Array<{
    id: string;
    fromSessionId: string | null;
    message: string;
    deliveredAt: number | null;
    createdAt: number;
  }> {
    return this.db
      .query(
        `SELECT id, from_session_id AS fromSessionId, message, delivered_at AS deliveredAt, created_at AS createdAt
           FROM bg_notices WHERE to_session_id = ? ORDER BY created_at DESC LIMIT ?`,
      )
      .all(toSessionId, limit) as Array<{
      id: string;
      fromSessionId: string | null;
      message: string;
      deliveredAt: number | null;
      createdAt: number;
    }>;
  }

  insertBgPayload(payload: {
    id: string;
    taskId: string | null;
    sourceSessionId: string | null;
    messageId: string | null;
    body: string;
    sha256: string;
    createdAt: number;
    expiresAt: number | null;
  }): void {
    this.db
      .query(
        `INSERT INTO bg_payloads (id, task_id, source_session_id, message_id, body, sha256, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        payload.id,
        payload.taskId,
        payload.sourceSessionId,
        payload.messageId,
        payload.body,
        payload.sha256,
        payload.createdAt,
        payload.expiresAt,
      );
  }

  getBgPayload(id: string): {
    id: string;
    taskId: string | null;
    sourceSessionId: string | null;
    messageId: string | null;
    body: string;
    sha256: string;
    createdAt: number;
  } | null {
    return this.db
      .query(
        `SELECT id, task_id AS taskId, source_session_id AS sourceSessionId, message_id AS messageId,
                body, sha256, created_at AS createdAt
           FROM bg_payloads WHERE id = ?`,
      )
      .get(id) as
      | {
          id: string;
          taskId: string | null;
          sourceSessionId: string | null;
          messageId: string | null;
          body: string;
          sha256: string;
          createdAt: number;
        }
      | null;
  }

  listBgPayloads(taskId: string, limit = 20): Array<{ id: string; size: number; createdAt: number; messageId: string | null }> {
    return this.db
      .query(
        `SELECT id, length(body) AS size, created_at AS createdAt, message_id AS messageId
           FROM bg_payloads WHERE task_id = ? ORDER BY rowid DESC LIMIT ?`,
      )
      .all(taskId, limit) as Array<{ id: string; size: number; createdAt: number; messageId: string | null }>;
  }

  pruneBgPayloads(now: number): number {
    const result = this.db.query("DELETE FROM bg_payloads WHERE expires_at IS NOT NULL AND expires_at < ?").run(now);
    return Number(result.changes ?? 0);
  }

  pruneBgPayloadsForTask(taskId: string, keep: number): number {
    const result = this.db
      .query(
        `DELETE FROM bg_payloads WHERE id IN (
           SELECT id FROM bg_payloads WHERE task_id = ? ORDER BY rowid DESC LIMIT -1 OFFSET ?
         )`,
      )
      .run(taskId, Math.max(1, keep));
    return Number(result.changes ?? 0);
  }

  bgPayloadTotalBytes(): number {
    const row = this.db.query("SELECT COALESCE(SUM(length(body)), 0) AS n FROM bg_payloads").get() as { n: number } | null;
    return Number(row?.n ?? 0);
  }

  enforceBgPayloadByteCap(maxBytes: number): number {
    const rows = this.db
      .query("SELECT id, length(body) AS size FROM bg_payloads ORDER BY rowid ASC")
      .all() as Array<{ id: string; size: number }>;
    let total = rows.reduce((sum, row) => sum + Number(row.size ?? 0), 0);
    if (total <= maxBytes) return 0;
    const doomed: string[] = [];
    for (const row of rows) {
      if (total <= maxBytes) break;
      doomed.push(row.id);
      total -= Number(row.size ?? 0);
    }
    if (doomed.length === 0) return 0;
    const stmt = this.db.query("DELETE FROM bg_payloads WHERE id = ?");
    let removed = 0;
    for (const id of doomed) removed += Number(stmt.run(id).changes ?? 0);
    return removed;
  }

  insertAppMail(mail: AppMail): void {
    this.db
      .query(
        `INSERT INTO app_mail (id, from_app, to_app, target_kind, target_ref, body, created_at, notified_at, read_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        mail.id,
        mail.fromApp,
        mail.toApp,
        mail.targetKind,
        mail.targetRef,
        mail.body,
        mail.createdAt,
        mail.notifiedAt,
        mail.readAt,
        mail.expiresAt,
      );
  }

  listAppMail(toApp: string, options: { unreadOnly?: boolean; unnotifiedOnly?: boolean; limit?: number } = {}): AppMail[] {
    const where = ["to_app = ?"];
    if (options.unreadOnly !== false) where.push("read_at IS NULL");
    if (options.unnotifiedOnly) where.push("notified_at IS NULL");
    const limit = Math.max(1, Math.min(options.limit ?? 20, MAIL_QUERY_MAX));
    return this.db
      .query(
        `SELECT id, from_app AS fromApp, to_app AS toApp, target_kind AS targetKind, target_ref AS targetRef,
                body, created_at AS createdAt, notified_at AS notifiedAt, read_at AS readAt, expires_at AS expiresAt
           FROM app_mail WHERE ${where.join(" AND ")} ORDER BY created_at ASC LIMIT ?`,
      )
      .all(toApp, limit) as AppMail[];
  }

  countAppMail(toApp: string, unreadOnly = true): number {
    const sql = unreadOnly
      ? "SELECT COUNT(*) AS n FROM app_mail WHERE to_app = ? AND read_at IS NULL"
      : "SELECT COUNT(*) AS n FROM app_mail WHERE to_app = ?";
    const row = this.db.query(sql).get(toApp) as { n: number } | null;
    return Number(row?.n ?? 0);
  }

  listPendingAppMail(limit = 5): AppMail[] {
    return this.db
      .query(
        `SELECT id, from_app AS fromApp, to_app AS toApp, target_kind AS targetKind, target_ref AS targetRef,
                body, created_at AS createdAt, notified_at AS notifiedAt, read_at AS readAt, expires_at AS expiresAt
           FROM app_mail
          WHERE target_kind = 'app' AND read_at IS NULL AND notified_at IS NULL
          ORDER BY created_at ASC LIMIT ?`,
      )
      .all(Math.max(1, Math.min(limit, MAIL_QUERY_MAX))) as AppMail[];
  }

  listAppMailApps(): string[] {
    const rows = this.db
      .query("SELECT DISTINCT to_app AS app FROM app_mail WHERE target_kind = 'app' ORDER BY to_app")
      .all() as Array<{ app: string }>;
    return rows.map((row) => row.app);
  }

  markAppMailRead(ids: string[], at: number): number {
    if (ids.length === 0) return 0;
    const stmt = this.db.query("UPDATE app_mail SET read_at = ? WHERE id = ? AND read_at IS NULL");
    let changed = 0;
    for (const id of ids) changed += Number(stmt.run(at, id).changes ?? 0);
    return changed;
  }

  markAppMailNotified(ids: string[], at: number): void {
    if (ids.length === 0) return;
    const stmt = this.db.query("UPDATE app_mail SET notified_at = ? WHERE id = ? AND notified_at IS NULL");
    for (const id of ids) stmt.run(at, id);
  }

  pruneAppMail(now: number): number {
    const expired = this.db.query("DELETE FROM app_mail WHERE expires_at IS NOT NULL AND expires_at < ?").run(now);
    let removed = Number(expired.changes ?? 0);
    const overflow = this.db
      .query(
        `DELETE FROM app_mail WHERE id IN (
           SELECT id FROM app_mail WHERE read_at IS NOT NULL ORDER BY created_at DESC LIMIT -1 OFFSET ?
         )`,
      )
      .run(MAIL_RETENTION_ROWS);
    removed += Number(overflow.changes ?? 0);
    return removed;
  }

  setBgTaskSendHash(id: string, hash: string): void {
    this.db.query("UPDATE bg_tasks SET last_send_hash = ? WHERE id = ?").run(hash, id);
  }

  updateBgTaskDeadline(id: string, deadlineAt: number): boolean {
    const result = this.db
      .query("UPDATE bg_tasks SET deadline_at = ? WHERE id = ? AND status IN ('spawning','running')")
      .run(deadlineAt, id);
    return Number(result.changes ?? 0) > 0;
  }

  pruneBg(now: number, retentionMs: number): number {
    const cutoff = now - retentionMs;
    const terminal = this.db
      .query(
        `SELECT id FROM bg_tasks
          WHERE status NOT IN ('spawning','running') AND COALESCE(finished_at, created_at) < ?`,
      )
      .all(cutoff) as Array<{ id: string }>;
    if (terminal.length === 0) return 0;
    const ids = terminal.map((row) => row.id);
    const placeholders = ids.map(() => "?").join(",");
    this.db.transaction(() => {
      this.db.query(`DELETE FROM bg_journal WHERE task_id IN (${placeholders})`).run(...ids);
      this.db.query(`DELETE FROM bg_reports WHERE task_id IN (${placeholders})`).run(...ids);
      this.db.query(`DELETE FROM bg_tasks WHERE id IN (${placeholders})`).run(...ids);
    })();
    return ids.length;
  }

  bumpBgProgress(id: string, count: number, at: number, index: number): void {
    this.db
      .query("UPDATE bg_tasks SET progress_count = ?, progress_at = ?, progress_index = ? WHERE id = ?")
      .run(count, at, index, id);
  }

  touchBgTask(id: string, at: number, lastMessageId?: string | null): void {
    this.db
      .query("UPDATE bg_tasks SET last_event_at = ?, last_message_id = COALESCE(?, last_message_id) WHERE id = ?")
      .run(at, lastMessageId ?? null, id);
  }

  finishBgTask(input: {
    taskId: string;
    status: BgTaskStatus;
    failureClass?: string | null;
    summary: string;
    artifacts?: string[];
    lastMessageId?: string | null;
    payloadId?: string | null;
    at: number;
    reportId: string;
    reportCreatedAt: number;
    actor: string;
    evidence?: string | null;
  }): { finished: boolean; report: BgReport | null } {
    let finished = false;
    this.db.transaction(() => {
      const result = this.db
        .query(
          `UPDATE bg_tasks
              SET status = ?, failure_class = ?, finished_at = ?, last_message_id = COALESCE(?, last_message_id)
            WHERE id = ? AND status IN ('spawning','running')`,
        )
        .run(input.status, input.failureClass ?? null, input.at, input.lastMessageId ?? null, input.taskId);
      if (Number(result.changes ?? 0) === 0) return;
      finished = true;
      const task = this.getBgTask(input.taskId);
      if (!task) return;
      this.db
        .query(
          `INSERT INTO bg_reports (
            id, task_id, parent_session_id, child_session_id, status, failure_class, summary, artifacts,
            created_at, delivery_state, payload_id, source_message_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
          ON CONFLICT(task_id) DO NOTHING`,
        )
        .run(
          input.reportId,
          input.taskId,
          task.ownerSessionId,
          task.childSessionId,
          input.status,
          input.failureClass ?? null,
          input.summary,
          JSON.stringify(input.artifacts ?? []),
          input.reportCreatedAt,
          input.payloadId ?? null,
          input.lastMessageId ?? null,
        );
      this.appendBgJournal({
        taskId: input.taskId,
        checkpoint: "terminal",
        at: input.at,
        actor: input.actor,
        evidence: input.evidence ?? null,
        errorClass: input.failureClass ?? null,
      });
    })();
    return { finished, report: this.getBgReportByTask(input.taskId) };
  }

  getBgReportByTask(taskId: string): BgReport | null {
    const row = this.db.query("SELECT * FROM bg_reports WHERE task_id = ?").get(taskId) as BgReportRow | null;
    return row ? toBgReport(row) : null;
  }

  getBgReportById(id: string): BgReport | null {
    const row = this.db.query("SELECT * FROM bg_reports WHERE id = ?").get(id) as BgReportRow | null;
    return row ? toBgReport(row) : null;
  }

  listBgReports(filter: { deliveryStates?: BgDeliveryState[]; ownerSessionId?: string } = {}): BgReport[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.deliveryStates && filter.deliveryStates.length > 0) {
      clauses.push(`delivery_state IN (${filter.deliveryStates.map(() => "?").join(",")})`);
      params.push(...filter.deliveryStates);
    }
    if (filter.ownerSessionId) {
      clauses.push("parent_session_id = ?");
      params.push(filter.ownerSessionId);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.query(`SELECT * FROM bg_reports${where} ORDER BY seq ASC`).all(...params) as BgReportRow[];
    return rows.map(toBgReport);
  }

  listUnreadBgReports(ownerSessionId: string): BgReport[] {
    const rows = this.db
      .query(
        `SELECT * FROM bg_reports
          WHERE parent_session_id = ? AND read_at IS NULL AND delivery_state IN ('accepted','consumed')
          ORDER BY seq ASC`,
      )
      .all(ownerSessionId) as BgReportRow[];
    return rows.map(toBgReport);
  }

  updateBgReport(
    id: string,
    patch: {
      deliveryState?: BgDeliveryState;
      deadReason?: BgDeadReason | null;
      acceptAttempts?: number;
      acceptRef?: string | null;
      nextAttemptAt?: number | null;
      acceptedAt?: number | null;
      consumeNudges?: number;
      lastNudgeAt?: number | null;
      consumedAt?: number | null;
      readAt?: number | null;
      readerSessionId?: string | null;
      lastError?: string | null;
    },
    options: { force?: boolean } = {},
  ): boolean {
    const current = this.db.query("SELECT delivery_state FROM bg_reports WHERE id = ?").get(id) as
      | { delivery_state: string }
      | null;
    if (!current) return false;
    if (patch.deliveryState && options.force !== true) {
      const rank = BG_DELIVERY_RANK[patch.deliveryState as BgDeliveryState];
      const currentRank = BG_DELIVERY_RANK[current.delivery_state as BgDeliveryState];
      if (rank < currentRank) return false;
    }
    const fields: string[] = [];
    const params: Array<string | number | null> = [];
    const set = (column: string, value: string | number | null | undefined): void => {
      if (value === undefined) return;
      fields.push(`${column} = ?`);
      params.push(value);
    };
    set("delivery_state", patch.deliveryState);
    set("dead_reason", patch.deadReason);
    set("accept_attempts", patch.acceptAttempts);
    set("accept_ref", patch.acceptRef);
    set("next_attempt_at", patch.nextAttemptAt);
    set("accepted_at", patch.acceptedAt);
    set("consume_nudges", patch.consumeNudges);
    set("last_nudge_at", patch.lastNudgeAt);
    set("consumed_at", patch.consumedAt);
    set("read_at", patch.readAt);
    set("reader_session_id", patch.readerSessionId);
    set("last_error", patch.lastError);
    if (fields.length === 0) return true;
    params.push(id);
    this.db.query(`UPDATE bg_reports SET ${fields.join(", ")} WHERE id = ?`).run(...params);
    return true;
  }

  claimBgReport(id: string, now: number): boolean {
    const result = this.db
      .query(
        `UPDATE bg_reports SET delivery_state = 'delivering'
          WHERE id = ? AND delivery_state IN ('pending','deferred')
            AND (next_attempt_at IS NULL OR next_attempt_at <= ?)`,
      )
      .run(id, now);
    return Number(result.changes ?? 0) > 0;
  }

  retryBgReport(id: string, attempts: number, nextAttemptAt: number, error: string): void {
    this.db
      .query(
        `UPDATE bg_reports
            SET delivery_state = 'pending', accept_attempts = ?, next_attempt_at = ?, last_error = ?
          WHERE id = ?`,
      )
      .run(attempts, nextAttemptAt, error, id);
  }

  resetBgDeliveries(): number {
    const result = this.db
      .query("UPDATE bg_reports SET delivery_state = 'pending' WHERE delivery_state = 'delivering'")
      .run();
    return Number(result.changes ?? 0);
  }

  countBgUnconsumed(ownerSessionId: string): number {
    const row = this.db
      .query(
        `SELECT COUNT(*) AS n FROM bg_reports
          WHERE parent_session_id = ? AND delivery_state = 'accepted'
            AND consumed_at IS NULL AND read_at IS NULL`,
      )
      .get(ownerSessionId) as { n: number };
    return Number(row.n ?? 0);
  }

  countBgReportsSince(ownerSessionId: string, since: number): number {
    const row = this.db
      .query("SELECT COUNT(*) AS n FROM bg_reports WHERE parent_session_id = ? AND created_at >= ?")
      .get(ownerSessionId, since) as { n: number };
    return Number(row.n ?? 0);
  }

  appendBgJournal(input: {
    taskId: string;
    checkpoint: BgCheckpoint;
    at: number;
    actor: string;
    evidence?: string | null;
    errorClass?: string | null;
  }): void {
    this.db
      .query("INSERT INTO bg_journal (task_id, checkpoint, at, actor, evidence, error_class) VALUES (?, ?, ?, ?, ?, ?)")
      .run(input.taskId, input.checkpoint, input.at, input.actor, input.evidence ?? null, input.errorClass ?? null);
  }

  listBgJournal(taskId: string): Array<{ checkpoint: BgCheckpoint; at: number; actor: string; evidence: string | null; errorClass: string | null }> {
    const rows = this.db
      .query("SELECT checkpoint, at, actor, evidence, error_class AS errorClass FROM bg_journal WHERE task_id = ? ORDER BY id ASC")
      .all(taskId) as Array<{ checkpoint: BgCheckpoint; at: number; actor: string; evidence: string | null; errorClass: string | null }>;
    return rows;
  }

  countBgTasksSince(ownerSessionId: string, since: number): number {
    const row = this.db
      .query("SELECT COUNT(*) AS n FROM bg_tasks WHERE owner_session_id = ? AND created_at >= ?")
      .get(ownerSessionId, since) as { n: number };
    return Number(row.n ?? 0);
  }
}
