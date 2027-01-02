export const SPEC_VERSION = 1;
export type SpecVersion = typeof SPEC_VERSION;

export type TriggerKind = "cron" | "at" | "interval" | "adaptive" | "event" | "manual" | "a2a";

export type A2aCallbackState = "pending" | "delivered" | "failed";

export interface A2aCallbackRow {
  taskId: string;
  state: A2aCallbackState;
  attempts: number;
  nextAttemptAt: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}
export type EventKind = "fs" | "hook" | "webhook" | "mcp";
export type RunnerKind = "shell" | "http" | "llm" | "builtin" | "code";
export type JobStatus = "active" | "paused" | "tripped" | "dormant" | "completed" | "archived" | "missed";
export type RunStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "noop"
  | "timeout"
  | "blocked"
  | "skipped"
  | "canceled";
export type StepStatus = "pending" | "running" | "succeeded" | "failed" | "skipped" | "timeout";
export type FailureClass =
  | "config"
  | "environment"
  | "host"
  | "model"
  | "gate"
  | "user_cancel"
  | "condition"
  | "pregate"
  | "lock"
  | "interrupted";
export type SessionMode = "new" | "inherit" | "named" | "reuse" | "worktree";
export type OverlapPolicy = "skip" | "queue_one" | "parallel";
export type BackoffKind = "fixed" | "exponential";
export type DeliveryChannel = "session_only" | "desktop" | "webhook";
export type WebhookKind = "feishu" | "telegram" | "slack" | "generic";

export interface TriggerEventSpec {
  type: EventKind;
  pattern?: string;
  path?: string;
}

export interface TriggerSpec {
  kind: TriggerKind;
  cron?: string;
  timezone?: string;
  runAt?: string;
  delay?: string;
  intervalSec?: number;
  idleAware?: boolean;
  event?: TriggerEventSpec;
  onlyIf?: string;
  skipIf?: string;
  maintenanceWindow?: string;
  catchUp: boolean;
  overlap: OverlapPolicy;
}

export interface RetrySpec {
  max: number;
  backoff: BackoffKind;
  onFail: "continue" | "abort";
}

export interface ModelSpec {
  primary: string;
  fallback?: string[];
  onRateLimit?: "backoff" | "fail";
}

export interface HttpStepSpec {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  expectStatus?: number[];
  jsonPath?: string;
}

export interface StepSpec {
  id: string;
  runner: RunnerKind;
  dependsOn?: string[];
  when?: string;
  gate?: boolean;
  sideEffect?: boolean;
  timeoutSec: number;
  retry?: RetrySpec;
  command?: string;
  http?: HttpStepSpec;
  prompt?: string;
  model?: ModelSpec;
  session?: SessionMode;
  sessionId?: string;
  allowedTools?: string[];
}

export type PreGateSpec =
  | {
      kind: "command";
      command: string;
      triggerOn: "non_zero" | "zero" | "output_changed";
      timeoutSec: number;
    }
  | {
      kind: "llm";
      prompt: string;
      model?: ModelSpec;
      timeoutSec: number;
    };

export interface LockSpec {
  scope: "repo" | "workdir" | "global";
  waitSec: number;
}

export interface GuardSpec {
  maxIterations?: number;
  expiresAt?: string;
  stopOnPass?: boolean;
  maxConsecutiveFailures: number;
  maxRunRetries?: number;
  maxDailyTokens?: number;
  compactEveryN?: number;
  expectRunWithin?: string;
  lock?: LockSpec;
  onPass?: "keep" | "merge" | "pr" | "discard";
}

export interface DeliverySpec {
  silentOnNoop: boolean;
  quietHours?: string;
  dedupeWindowMin?: number;
  ackReminderMin?: number;
  digestEveryMin?: number;
  channels: DeliveryChannel[];
  webhook?: { url: string; kind: WebhookKind };
}

export interface GrantsSpec {
  shell?: Array<{ command: string; cwd?: string }>;
  network?: Array<{ host: string }>;
}

export interface RetentionSpec {
  history: string;
  artifacts: string;
  keepWorktree?: string;
}

export interface PulseJob {
  specVersion: SpecVersion;
  id: string;
  name: string;
  enabled: boolean;
  status: JobStatus;
  rulesVersion: number;
  requires?: string[];
  workspace?: "repo" | "worktree";
  driver?: "opencode" | "dsh" | "generic-cli";
  driverCommand?: string[];
  a2a?: boolean;
  a2aLimitPerHour?: number;
  a2aCallers?: string[];
  a2aSkill?: {
    description?: string;
    inputSchema?: Record<string, unknown>;
    outputSchema?: Record<string, unknown>;
  };
  trigger: TriggerSpec;
  preGate?: PreGateSpec;
  pipeline: StepSpec[];
  guard: GuardSpec;
  delivery: DeliverySpec;
  grants: GrantsSpec;
  retention: RetentionSpec;
  dependsOnJobs?: string[];
  sourcePath?: string;
}

export interface StepOutcome {
  stepId: string;
  runner: RunnerKind;
  status: StepStatus;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  output: string;
  tokensIn: number;
  tokensOut: number;
  durationMs: number;
  failureClass?: FailureClass;
  errorMessage?: string;
  stdoutRef?: string;
  stderrRef?: string;
  sessionId?: string;
}

export interface RunOutcome {
  runId: string;
  jobId: string;
  status: RunStatus;
  skippedReason?: string;
  failureClass?: FailureClass;
  steps: StepOutcome[];
  gatePassed: boolean | null;
  tokensIn: number;
  tokensOut: number;
  startedAt: number;
  finishedAt: number;
  summary: string;
  fingerprint?: string;
  sessionId?: string;
  attemptNo: number;
  parentRunId?: string;
  duplicated?: boolean;
  slot?: number;
}

export interface StepRecord extends StepOutcome {
  runId: string;
}

export interface RunRecord {
  id: string;
  jobId: string;
  occurrenceId: string;
  idempotencyKey: string;
  triggerKind: TriggerKind;
  status: RunStatus;
  failureClass: FailureClass | null;
  skippedReason: string | null;
  attemptNo: number;
  slot: number;
  parentRunId: string | null;
  resumeFromStep: string | null;
  startedAt: number;
  finishedAt: number | null;
  tokensIn: number;
  tokensOut: number;
  cost: number;
  summary: string | null;
  sessionId: string | null;
}

export interface JobState {
  status: JobStatus;
  consecutiveFailures: number;
  iteration: number;
  nextDueAt: number | null;
  rulesVersion: number;
}

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFn = (level: LogLevel, event: string, fields?: Record<string, unknown>) => void;

export interface KvAccess {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

export interface LlmRequest {
  prompt: string;
  model?: string;
  session?: SessionMode;
  sessionId?: string;
  allowedTools?: string[];
  cwd?: string;
  timeoutSec?: number;
  env?: Record<string, string>;
  signal: AbortSignal;
}

export interface LlmResponse {
  output: string;
  tokensIn: number;
  tokensOut: number;
  sessionId?: string;
}

export interface LlmBridge {
  run(request: LlmRequest): Promise<LlmResponse>;
}

export interface RunContext {
  job: PulseJob;
  runId: string;
  attemptNo: number;
  workdir: string;
  repoRoot?: string;
  startedAt: number;
  signal: AbortSignal;
  now: () => number;
  env: Record<string, string>;
  readonly outcomes: StepOutcome[];
  kv: KvAccess;
  log: LogFn;
  llm?: LlmBridge;
  artifactsDir: string;
  secrets: string[];
  skipUntilStep?: string;
  dryRun: boolean;
}

export interface Runner {
  readonly kind: RunnerKind;
  execute(step: StepSpec, ctx: RunContext): Promise<StepOutcome>;
}

export interface NotifyPayload {
  jobId: string;
  jobName: string;
  runId: string;
  status: RunStatus | JobStatus;
  severity: "info" | "warn" | "critical";
  summary: string;
  tokens: number;
  durationMs: number;
  fingerprint?: string;
}

export interface GuardInput {
  job: PulseJob;
  outcome: RunOutcome;
  previousFailures: number;
  previousIteration: number;
  dailyTokens: number;
  recentFingerprints: string[];
  now: number;
}

export interface GuardDecision {
  status?: JobStatus;
  reason?: string;
  notify: NotifyPayload["severity"];
}

export type BgTaskStatus =
  | "spawning"
  | "running"
  | "completed"
  | "unverified"
  | "failed"
  | "timeout"
  | "canceled"
  | "orphaned";

export type BgMode = "single" | "multi" | "watch";

export type BgProgressMode = "off" | "heartbeat" | "report" | "both";

export type BgNotifyMode = "off" | "toast" | "desktop" | "both";

export type BgSource = "tool" | "schedule" | "loop" | "cli" | "manual";

export type BgResultMode = "summary" | "pointer";

export type BgWake = "queue" | "none";

export type BgDeliveryState =
  | "pending"
  | "deferred"
  | "delivering"
  | "accepted"
  | "consumed"
  | "read"
  | "dead";

export type BgDeadReason =
  | "owner-lost"
  | "deliver-exhausted"
  | "nudge-exhausted"
  | "quota"
  | "circuit-open";

export type BgCheckpoint =
  | "created"
  | "accepted"
  | "consumed"
  | "terminal"
  | "read"
  | "delivery-failed"
  | "dead"
  | "progress"
  | "send"
  | "drift"
  | "payload";

export type MailTargetKind = "app" | "session";

export interface AppMail {
  id: string;
  fromApp: string;
  toApp: string;
  targetKind: MailTargetKind;
  targetRef: string;
  body: string;
  createdAt: number;
  notifiedAt: number | null;
  readAt: number | null;
  expiresAt: number | null;
}

export interface BgTask {
  id: string;
  idempotencyKey: string;
  ownerSessionId: string;
  childSessionId: string | null;
  prompt: string;
  cwd: string | null;
  agent: string | null;
  model: string | null;
  source: BgSource;
  sourceRef: string | null;
  mode: BgMode;
  progressMode: BgProgressMode;
  notifyMode: BgNotifyMode;
  status: BgTaskStatus;
  failureClass: string | null;
  deadlineAt: number;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  lastEventAt: number | null;
  lastMessageId: string | null;
  progressCount: number;
  progressAt: number | null;
  progressIndex: number;
  lastSendHash: string | null;
  threadId: string | null;
  resultMode: BgResultMode;
}

export interface BgReport {
  seq: number;
  id: string;
  taskId: string;
  parentSessionId: string;
  childSessionId: string | null;
  status: BgTaskStatus;
  failureClass: string | null;
  summary: string;
  artifacts: string[];
  payloadId: string | null;
  sourceMessageId: string | null;
  createdAt: number;
  deliveryState: BgDeliveryState;
  deadReason: BgDeadReason | null;
  acceptAttempts: number;
  acceptRef: string | null;
  nextAttemptAt: number | null;
  acceptedAt: number | null;
  consumeNudges: number;
  lastNudgeAt: number | null;
  consumedAt: number | null;
  readAt: number | null;
  readerSessionId: string | null;
  lastError: string | null;
}
