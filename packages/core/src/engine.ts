import { join } from "node:path";
import { tmpdir } from "node:os";
import { ensureDir } from "./artifacts.ts";
import { deliver } from "./delivery.ts";
import { evaluateCondition, mentionsNamespace } from "./expr.ts";
import { fingerprint } from "./fingerprint.ts";
import { dayStart, evaluateGuards } from "./guards.ts";
import { runPipeline } from "./pipeline.ts";
import { runPreGate, type PreGateResult } from "./pregate.ts";
import { redactKnown } from "./redact.ts";
import { buildScope, maintenanceWindowActive, readGitInfo } from "./scope.ts";
import { computeNextDue } from "./spec.ts";
import { createWorktree, finalizeWorktree, writeKeepNoteJson, type WorktreeInfo } from "./worktree.ts";
import type { Store } from "./store.ts";
import type {
  FailureClass,
  LlmBridge,
  LogFn,
  NotifyPayload,
  PulseJob,
  RunContext,
  RunOutcome,
  Runner,
  RunnerKind,
  StepOutcome,
} from "./types.ts";
import { newId, sha256Hex, sleepMs } from "./util.ts";

export interface EngineDeps {
  now: () => number;
  store: Store;
  runners: Partial<Record<RunnerKind, Runner>>;
  llm?: LlmBridge;
  llmFor?: (job: PulseJob) => { bridge?: LlmBridge; error?: string };
  log: LogFn;
  notify?: (payload: NotifyPayload, job: PulseJob) => Promise<unknown>;
  workdir: (job: PulseJob) => string;
  artifactsRoot?: string;
  env?: Record<string, string>;
  secrets?: string[];
  retryDelayMs?: (retryIndex: number) => number;
}

export interface ExecuteOptions {
  scheduledAt?: number;
  dryRun?: boolean;
  attemptNo?: number;
  parentRunId?: string;
  resumeFromStep?: string;
  triggerKind?: PulseJob["trigger"]["kind"];
  signal?: AbortSignal;
  slot?: number;
}

const RETRYABLE_CLASSES: FailureClass[] = ["host", "model"];
const MAX_RETRY_LIMIT = 5;

function artifactsDirFor(root: string | undefined, runId: string): string {
  const base = root ?? join(tmpdir(), "pulse-artifacts");
  return join(base, runId);
}

function failureClassOf(steps: StepOutcome[], fallback: FailureClass): FailureClass {
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (step && step.failureClass) return step.failureClass;
  }
  return fallback;
}

function summarize(job: PulseJob, outcome: RunOutcome): string {
  const last = outcome.steps[outcome.steps.length - 1];
  const stepText = last ? `${last.stepId}=${last.status}` : "no-steps";
  return `${job.name}: ${outcome.status} (${stepText})`;
}

function classifyError(error: unknown): FailureClass {
  const message = error instanceof Error ? error.message : String(error);
  if (/timeout|timed out/i.test(message)) return "environment";
  if (/abort/i.test(message)) return "user_cancel";
  if (/ENOENT|not found|cannot find/i.test(message)) return "environment";
  return "host";
}

function retryDelayMs(retryIndex: number): number {
  return Math.min(1000 * 2 ** retryIndex, 8000);
}

function emptyOutcome(job: PulseJob, runId: string, startedAt: number, attemptNo: number, patch: Partial<RunOutcome>): RunOutcome {
  const outcome: RunOutcome = {
    runId,
    jobId: job.id,
    status: "skipped",
    steps: [],
    gatePassed: null,
    tokensIn: 0,
    tokensOut: 0,
    startedAt,
    finishedAt: startedAt,
    summary: "",
    attemptNo,
    ...patch,
  };
  outcome.summary = summarize(job, outcome);
  return outcome;
}

interface AttemptSpec {
  attemptNo: number;
  parentRunId?: string;
  scheduledAt: number;
  triggerKind: PulseJob["trigger"]["kind"];
  workdir: string;
  repoRoot?: string;
  slot: number;
  startedAt: number;
  secrets: string[];
  dryRun: boolean;
  resumeFromStep?: string;
  preflightError?: string;
  preflightDriverError?: string;
}

interface AttemptOutcome {
  outcome: RunOutcome;
  retryable: boolean;
  duplicated: boolean;
}

export async function executeJob(
  job: PulseJob,
  deps: EngineDeps,
  options: ExecuteOptions = {},
): Promise<RunOutcome> {
  const now = deps.now();
  const scheduledAt = options.scheduledAt ?? now;
  const triggerKind = options.triggerKind ?? job.trigger.kind;
  const workdir = deps.workdir(job);
  const secrets = [...(deps.secrets ?? [])];
  const dryRun = options.dryRun === true;
  const controller = new AbortController();
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener("abort", () => controller.abort(), { once: true });
  }
  const lockHolder = `run-${newId()}`;
  const hasLlmStep = job.pipeline.some((step) => step.runner === "llm");
  const driverSelection = hasLlmStep ? deps.llmFor?.(job) : undefined;
  const driverError = hasLlmStep ? driverSelection?.error : undefined;
  const hasSideEffect = job.pipeline.some((step) => step.sideEffect === true);
  const baseAttempt = options.attemptNo ?? 1;
  const slot = options.slot ?? 0;
  const runKey = newId().slice(0, 8);
  const repoRoot = readGitInfo(workdir).root || workdir;
  let worktree: WorktreeInfo | null = null;
  let worktreeError: string | undefined;
  if (job.workspace === "worktree" && !dryRun) {
    try {
      const stable = sha256Hex(`${job.id}:${scheduledAt}`).slice(0, 8);
      worktree = createWorktree(workdir, `${job.id}-${stable}-${slot}`, now);
    } catch (error) {
      worktreeError = (error as Error).message;
      deps.log("error", "run.worktree_create_failed", { jobId: job.id, error: worktreeError });
    }
  }
  const executionDir = worktree ? worktree.path : workdir;
  const maxRetries = Math.min(MAX_RETRY_LIMIT, Math.max(0, job.guard.maxRunRetries ?? 0));
  let lockKey: string | null = null;
  let lockAcquired = false;

  const notifyOutcome = async (outcome: RunOutcome): Promise<void> => {
    if (dryRun) return;
    const silenced =
      job.delivery.silentOnNoop && (outcome.status === "noop" || outcome.status === "skipped");
    if (silenced) return;
    const severity: NotifyPayload["severity"] =
      outcome.status === "succeeded" || outcome.status === "noop"
        ? "info"
        : outcome.status === "skipped" || outcome.status === "blocked"
          ? "info"
          : "warn";
    const payload: NotifyPayload = {
      jobId: job.id,
      jobName: job.name,
      runId: outcome.runId,
      status: outcome.status,
      severity,
      summary: outcome.summary,
      tokens: outcome.tokensIn + outcome.tokensOut,
      durationMs: outcome.finishedAt - outcome.startedAt,
      fingerprint: outcome.fingerprint,
    };
    try {
      if (deps.notify) await deps.notify(payload, job);
      else await deliver(job.delivery, payload, { log: deps.log, secrets });
    } catch (error) {
      deps.log("warn", "run.delivery_error", { jobId: job.id, runId: outcome.runId, error: (error as Error).message });
    }
  };

  const runAttempt = async (spec: AttemptSpec): Promise<AttemptOutcome> => {
    const occurrenceId = `${job.id}:${spec.scheduledAt}`;
    const idempotencyKey = sha256Hex(
      `${job.id}|${spec.triggerKind}|${spec.scheduledAt}|${spec.attemptNo}|${spec.slot}`,
    );
    const runId = spec.dryRun ? `dry-${newId().slice(0, 8)}` : newId();
    const ctx: RunContext = {
      job,
      runId,
      attemptNo: spec.attemptNo,
      workdir: spec.workdir,
      repoRoot: spec.repoRoot,
      startedAt: spec.startedAt,
      signal: controller.signal,
      now: deps.now,
      env: { ...(deps.env ?? {}), PULSE_OCCURRENCE_ID: occurrenceId },
      outcomes: [],
      kv: {
        get: (key) => deps.store.kvGet(key),
        set: (key, value) => deps.store.kvSet(key, value, deps.now()),
      },
      log: deps.log,
      llm: deps.llmFor?.(job).bridge ?? deps.llm,
      artifactsDir: artifactsDirFor(deps.artifactsRoot, runId),
      secrets: spec.secrets,
      skipUntilStep: spec.resumeFromStep,
      dryRun: spec.dryRun,
    };
    if (!spec.dryRun) ensureDir(ctx.artifactsDir);

    if (!spec.dryRun) {
      const inserted = deps.store.insertRun({
        id: runId,
        jobId: job.id,
        occurrenceId,
        idempotencyKey,
        triggerKind: spec.triggerKind,
        attemptNo: spec.attemptNo,
        parentRunId: spec.parentRunId,
        resumeFromStep: spec.resumeFromStep,
        slot: spec.slot,
        startedAt: spec.startedAt,
      });
      if (inserted.duplicated) {
        deps.log("info", "run.duplicated", { jobId: job.id, idempotencyKey });
        const outcome = emptyOutcome(job, inserted.run.id, inserted.run.startedAt, inserted.run.attemptNo, {
          status: inserted.run.status,
          tokensIn: inserted.run.tokensIn,
          tokensOut: inserted.run.tokensOut,
          finishedAt: inserted.run.finishedAt ?? inserted.run.startedAt,
          parentRunId: inserted.run.parentRunId ?? undefined,
          duplicated: true,
        });
        return { outcome, retryable: false, duplicated: true };
      }
    }

    let status: RunOutcome["status"] = "failed";
    let failureClass: FailureClass | undefined;
    let skippedReason: string | undefined;
    let safeSteps: StepOutcome[] = [];
    let tokensIn = 0;
    let tokensOut = 0;
    let gatePassed: boolean | null = null;
    let fingerprintValue: string | undefined;
    let sessionId: string | undefined;

    const driverFailure = spec.preflightDriverError;
    if (spec.preflightError || driverFailure) {
      status = "failed";
      failureClass = "config";
      skippedReason = redactKnown(
        spec.preflightError
          ? `worktree_create_failed: ${spec.preflightError}`
          : `driver_unavailable: ${driverFailure}`,
        spec.secrets,
      );
    } else try {
      const pipeline = await runPipeline(ctx, deps.runners);
      safeSteps = pipeline.steps.map((step) => ({
        ...step,
        stdout: redactKnown(step.stdout, spec.secrets),
        stderr: redactKnown(step.stderr, spec.secrets),
        output: redactKnown(step.output, spec.secrets),
        errorMessage: step.errorMessage ? redactKnown(step.errorMessage, spec.secrets) : undefined,
      }));
      const hasGate = job.pipeline.some((step) => step.gate);
      const gateEvaluated = hasGate && pipeline.gatePassed !== null;
      const gateFailed = !spec.dryRun && gateEvaluated && pipeline.gatePassed === false;
      const gateMissing = !spec.dryRun && hasGate && pipeline.gatePassed === null;
      const failedStep = safeSteps.find((step) => step.status !== "succeeded" && step.status !== "skipped");
      const failedSpec = failedStep ? job.pipeline.find((step) => step.id === failedStep.stepId) : undefined;
      const failedStepIsGate = failedSpec?.gate === true;
      const toleratedFailure = pipeline.toleratedFailures > 0;

      const canceled = controller.signal.aborted || pipeline.failureClass === "user_cancel";
      status = spec.dryRun
        ? "skipped"
        : canceled
          ? "canceled"
          : pipeline.failed || gateFailed || gateMissing || toleratedFailure
            ? "failed"
            : pipeline.noop
              ? "noop"
              : "succeeded";
      failureClass =
        failedStepIsGate || gateMissing || gateFailed
          ? "gate"
          : pipeline.failed || toleratedFailure
            ? (pipeline.failureClass ?? failureClassOf(pipeline.steps, "environment"))
            : undefined;
      skippedReason = spec.dryRun
        ? "dry_run"
        : gateFailed
          ? "gate_failed"
          : gateMissing
            ? "gate_not_evaluated"
            : toleratedFailure
            ? "tolerated_step_failures"
            : undefined;
      gatePassed = pipeline.gatePassed;
      tokensIn = pipeline.tokensIn;
      tokensOut = pipeline.tokensOut;
      fingerprintValue = failedStep ? fingerprint(`${failedStep.stderr}\n${failedStep.stdout}`) : undefined;
      sessionId = safeSteps.find((step) => step.sessionId)?.sessionId;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      deps.log("error", "run.exception", { jobId: job.id, runId, error: message });
      status = "failed";
      failureClass = classifyError(error);
      skippedReason = redactKnown(`exception: ${message}`, spec.secrets);
      safeSteps = ctx.outcomes;
    }

    const finishedAt = deps.now();
    if (!spec.dryRun) {
      deps.store.finishRun(runId, {
        status,
        failureClass,
        skippedReason,
        finishedAt,
        tokensIn,
        tokensOut,
        summary: summarize(job, { runId, jobId: job.id, status, steps: safeSteps, gatePassed, tokensIn, tokensOut, startedAt: spec.startedAt, finishedAt, summary: "", attemptNo: spec.attemptNo }),
        sessionId,
      });
      for (const step of safeSteps) {
        deps.store.insertStep(runId, step, step.tokensIn, step.tokensOut, step === failedStepOf(safeSteps) ? fingerprintValue : undefined);
      }
    }

    const outcome = emptyOutcome(job, runId, spec.startedAt, spec.attemptNo, {
      status,
      failureClass,
      skippedReason,
      slot: spec.slot,
      steps: safeSteps,
      gatePassed,
      tokensIn,
      tokensOut,
      finishedAt,
      fingerprint: fingerprintValue,
      sessionId,
      parentRunId: spec.parentRunId,
    });
    const retryable =
      status === "failed" &&
      failureClass !== undefined &&
      RETRYABLE_CLASSES.includes(failureClass) &&
      !hasSideEffect;
    return { outcome, retryable, duplicated: false };
  };

  try {
    const { onlyIf, skipIf, maintenanceWindow } = job.trigger;
    if (onlyIf || skipIf || maintenanceWindow) {
      const markerCtx = buildPreflightScope(job, deps, workdir, secrets, now, dryRun);
      try {
        if (onlyIf && !evaluateCondition(onlyIf, markerCtx.scope)) {
          const outcome = emptyOutcome(job, `skip-${newId().slice(0, 8)}`, now, baseAttempt, {
            status: "skipped",
            skippedReason: "condition_onlyIf_false",
            failureClass: "condition",
          });
          await notifyOutcome(outcome);
          return outcome;
        }
        if (skipIf && evaluateCondition(skipIf, markerCtx.scope)) {
          const outcome = emptyOutcome(job, `skip-${newId().slice(0, 8)}`, now, baseAttempt, {
            status: "skipped",
            skippedReason: "condition_skipIf_true",
            failureClass: "condition",
          });
          await notifyOutcome(outcome);
          return outcome;
        }
      } catch (error) {
        deps.log("warn", "run.condition_error", { jobId: job.id, error: (error as Error).message });
        const outcome = emptyOutcome(job, `skip-${newId().slice(0, 8)}`, now, baseAttempt, {
          status: "skipped",
          skippedReason: `condition_error: ${(error as Error).message}`,
          failureClass: "condition",
        });
        await notifyOutcome(outcome);
        return outcome;
      }
      if (maintenanceWindow && !maintenanceWindowActive(maintenanceWindow, now)) {
        const outcome = emptyOutcome(job, `skip-${newId().slice(0, 8)}`, now, baseAttempt, {
          status: "skipped",
          skippedReason: "outside_maintenance_window",
          failureClass: "condition",
        });
        await notifyOutcome(outcome);
        return outcome;
      }
    }

    if (job.guard.maxDailyTokens !== undefined) {
      const used = deps.store.sumTokensSince(job.id, dayStart(now));
      if (used >= job.guard.maxDailyTokens) {
        deps.log("warn", "run.budget_blocked", { jobId: job.id, used, limit: job.guard.maxDailyTokens });
        const outcome = emptyOutcome(job, `skip-${newId().slice(0, 8)}`, now, baseAttempt, {
          status: "skipped",
          skippedReason: "daily_token_budget_exceeded",
          failureClass: "condition",
        });
        await notifyOutcome(outcome);
        return outcome;
      }
    }

    if (job.guard.lock && !dryRun) {
      const scopeKey =
        job.guard.lock.scope === "global" ? "global" : job.guard.lock.scope === "repo" ? repoRoot : executionDir;
      lockKey = `lock:${scopeKey}`;
      const deadlineAt = deps.now() + Math.max(0, job.guard.lock.waitSec) * 1000;
      lockAcquired = deps.store.acquireLease(lockKey, lockHolder, 3600, deps.now());
      while (!lockAcquired && deps.now() < deadlineAt) {
        await sleepMs(500, controller.signal);
        lockAcquired = deps.store.acquireLease(lockKey, lockHolder, 3600, deps.now());
      }
      if (!lockAcquired) {
        deps.log("info", "run.blocked_by_lock", { jobId: job.id, lockKey });
        const outcome = emptyOutcome(job, `blocked-${newId().slice(0, 8)}`, now, baseAttempt, {
          status: "blocked",
          skippedReason: "blocked_by_lock",
          failureClass: "lock",
        });
        await notifyOutcome(outcome);
        return outcome;
      }
    }

    let pendingPreGateHash: { key: string; value: string } | null = null;
    if (job.preGate) {
      if (dryRun) {
        deps.log("debug", "pregate.dry_run_skipped", { jobId: job.id });
      } else {
        const preGate: PreGateResult = await runPreGate(job.preGate, buildPreflightScope(job, deps, workdir, secrets, now, dryRun).ctx);
        deps.log(preGate.hit ? "info" : "debug", "pregate.result", {
          jobId: job.id,
          hit: preGate.hit,
          reason: preGate.reason,
        });
        if (!preGate.hit) {
          const outcome = emptyOutcome(job, `skip-${newId().slice(0, 8)}`, now, baseAttempt, {
            status: "skipped",
            skippedReason: preGate.reason,
            failureClass: "pregate",
          });
          await notifyOutcome(outcome);
          return outcome;
        }
        if (preGate.nextHash) pendingPreGateHash = { key: preGate.nextHash.key, value: preGate.nextHash.value };
      }
    }

    let attempt = baseAttempt;
    let parentRunId = options.parentRunId;
    let resumeFromStep = options.resumeFromStep;
    let result: AttemptOutcome | null = null;
    for (let retryIndex = 0; retryIndex <= maxRetries; retryIndex++) {
      result = await runAttempt({
        attemptNo: attempt,
        parentRunId,
        scheduledAt,
        triggerKind,
        workdir: executionDir,
        repoRoot,
        slot,
        startedAt: deps.now(),
        secrets,
        dryRun,
        resumeFromStep,
        preflightError: worktreeError,
        preflightDriverError: driverError,
      });
      if (result.duplicated) return result.outcome;
      if (!result.retryable || retryIndex === maxRetries) break;
      const failedStep = result.outcome.steps.find(
        (step) => step.status !== "succeeded" && step.status !== "skipped",
      );
      if (failedStep) resumeFromStep = failedStep.stepId;
      deps.log("info", "run.retry_scheduled", {
        jobId: job.id,
        runId: result.outcome.runId,
        failureClass: result.outcome.failureClass,
        nextAttempt: attempt + 1,
      });
      parentRunId = result.outcome.runId;
      attempt += 1;
      try {
        await sleepMs((deps.retryDelayMs ?? retryDelayMs)(retryIndex), controller.signal);
      } catch {
        break;
      }
    }

    if (!result) {
      const outcome = emptyOutcome(job, `skip-${newId().slice(0, 8)}`, now, baseAttempt, {
        status: "failed",
        skippedReason: "no_attempt_executed",
        failureClass: "host",
      });
      await notifyOutcome(outcome);
      return outcome;
    }

    const outcome = result.outcome;

    if (!dryRun) {
      if (outcome.status !== "failed" && pendingPreGateHash) {
        deps.store.kvSet(pendingPreGateHash.key, pendingPreGateHash.value, deps.now());
      }
      const row = deps.store.getJobRow(job.id);
      const previousFailures = row?.consecutive_failures ?? 0;
      const previousIteration = row?.iteration ?? 0;
      const dailyTokens = deps.store.sumTokensSince(job.id, dayStart(now));
      const recentFingerprints = deps.store.recentFingerprints(job.id, 4);
      const decision = evaluateGuards({
        job,
        outcome,
        previousFailures,
        previousIteration,
        dailyTokens,
        recentFingerprints,
        now: deps.now(),
      });
      const atTerminal = job.trigger.kind === "at" && (outcome.status === "succeeded" || outcome.status === "noop");
      const nextStatus = atTerminal ? "completed" : (decision.status ?? job.status);
      const nextDueAt = nextStatus === "active" ? computeNextDue(job, deps.now()) : null;
      deps.store.updateJobState(
        job.id,
        {
          status: nextStatus,
          consecutiveFailures:
            outcome.status === "succeeded" || outcome.status === "noop" || outcome.status === "canceled"
              ? 0
              : previousFailures + 1,
          iteration: previousIteration + 1,
          nextDueAt,
        },
        deps.now(),
      );
      if (nextStatus !== "active" && nextStatus !== job.status) {
        deps.log("warn", "job.state_changed", {
          jobId: job.id,
          status: nextStatus,
          reason: atTerminal ? "at_completed" : decision.reason,
          severity: nextStatus === "tripped" ? "critical" : "warn",
        });
      }
    }

    if (worktree) {
      const passed = outcome.status === "succeeded" || outcome.status === "noop";
      const action = job.guard.onPass ?? (passed ? "keep" : "keep");
      const effective = passed ? action : "keep";
      try {
        const finalized = finalizeWorktree(worktree, effective, {
          message: `pulse: ${job.id} run ${outcome.runId}`,
          warn: (message, detail) => deps.log("warn", "worktree.finalize_warn", { jobId: job.id, message, ...detail }),
        });
        if (finalized.action === "discard") {
          deps.log("info", "worktree.discarded", { jobId: job.id, path: worktree.path });
        } else {
          const note = writeKeepNoteJson(repoRoot, {
            name: `${job.id}-${sha256Hex(`${job.id}:${scheduledAt}`).slice(0, 8)}-${slot}`,
            path: worktree.path,
            branch: worktree.branch,
            createdAt: deps.now(),
            runId: outcome.runId,
            status: outcome.status,
          });
          deps.log("info", "worktree.finalized", {
            jobId: job.id,
            action: finalized.action,
            path: worktree.path,
            prUrl: finalized.prUrl,
            note,
          });
        }
      } catch (error) {
        const reason = redactKnown(`worktree_finalize_failed: ${(error as Error).message}`, secrets);
        deps.log("error", "worktree.finalize_failed", { jobId: job.id, error: reason });
        if (!dryRun) deps.store.updateRunFailure(outcome.runId, "config", reason, deps.now());
        await notifyOutcome({ ...outcome, status: "failed", failureClass: "config", skippedReason: reason });
        return { ...outcome, status: "failed", failureClass: "config", skippedReason: reason };
      }
    }
    await notifyOutcome(outcome);
    deps.log("info", "run.finished", {
      jobId: job.id,
      runId: outcome.runId,
      status: outcome.status,
      reason: outcome.skippedReason,
      tokens: outcome.tokensIn + outcome.tokensOut,
    });
    return outcome;
  } finally {
    if (lockKey && lockAcquired) deps.store.releaseLease(lockKey, lockHolder);
  }
}

function failedStepOf(steps: StepOutcome[]): StepOutcome | undefined {
  return steps.find((step) => step.status !== "succeeded" && step.status !== "skipped");
}

function buildPreflightScope(
  job: PulseJob,
  deps: EngineDeps,
  workdir: string,
  secrets: string[],
  now: number,
  dryRun: boolean,
): { ctx: RunContext; scope: Record<string, unknown> } {
  const ctx: RunContext = {
    job,
    runId: `preflight-${now}`,
    attemptNo: 1,
    workdir,
    startedAt: now,
    signal: new AbortController().signal,
    now: deps.now,
    env: { ...(deps.env ?? {}) },
    outcomes: [],
    kv: {
      get: (key) => deps.store.kvGet(key),
      set: (key, value) => deps.store.kvSet(key, value, deps.now()),
    },
    log: deps.log,
    llm: deps.llmFor?.(job).bridge ?? deps.llm,
    artifactsDir: join(tmpdir(), "pulse-preflight"),
    secrets,
    dryRun,
  };
  const { onlyIf, skipIf } = job.trigger;
  const needsGit = mentionsNamespace(onlyIf ?? "", "git") || mentionsNamespace(skipIf ?? "", "git");
  const extra = needsGit ? { git: readGitInfo(workdir) } : undefined;
  return { ctx, scope: buildScope(ctx, extra) };
}

export async function deliverOutcome(job: PulseJob, outcome: RunOutcome, deps: EngineDeps): Promise<void> {
  const payload: NotifyPayload = {
    jobId: job.id,
    jobName: job.name,
    runId: outcome.runId,
    status: outcome.status,
    severity: outcome.status === "succeeded" || outcome.status === "noop" ? "info" : "warn",
    summary: outcome.summary,
    tokens: outcome.tokensIn + outcome.tokensOut,
    durationMs: outcome.finishedAt - outcome.startedAt,
  };
  await deliver(job.delivery, payload, { log: deps.log, secrets: deps.secrets ?? [] });
}
