import type { GuardDecision, GuardInput, JobStatus } from "./types.ts";
import { getZonedParts } from "./zoned.ts";

const LOOP_FINGERPRINT_WINDOW = 3;

export function evaluateGuards(input: GuardInput): GuardDecision {
  const { job, outcome, previousFailures, previousIteration, dailyTokens, recentFingerprints, now } = input;
  const guard = job.guard;
  const iteration = previousIteration + 1;

  if (guard.expiresAt) {
    const expiresAt = Date.parse(guard.expiresAt);
    if (!Number.isNaN(expiresAt) && now >= expiresAt) {
      return { status: "archived", reason: "ttl_expired", notify: "warn" };
    }
  }

  if (guard.maxDailyTokens !== undefined && dailyTokens > guard.maxDailyTokens) {
    return { status: "paused", reason: "daily_token_budget_exceeded", notify: "warn" };
  }

  const succeeded = outcome.status === "succeeded" || outcome.status === "noop";
  const hasGate = job.pipeline.some((step) => step.gate);
  const gateOk = hasGate ? outcome.gatePassed === true : outcome.gatePassed !== false;

  if (succeeded && gateOk) {
    if (hasGate && guard.stopOnPass !== false) {
      return { status: "completed", reason: "gate_passed", notify: "info" };
    }
    const maxIterations = guard.maxIterations;
    if (maxIterations !== undefined && iteration >= maxIterations) {
      return { status: "archived", reason: "max_iterations_reached", notify: "info" };
    }
    return { status: "active", reason: "run_ok", notify: "info" };
  }

  const failures = previousFailures + 1;

  const fingerprints = [...recentFingerprints];
  if (outcome.fingerprint) fingerprints.push(outcome.fingerprint);
  if (fingerprints.length >= LOOP_FINGERPRINT_WINDOW) {
    const window = fingerprints.slice(-LOOP_FINGERPRINT_WINDOW);
    const first = window[0];
    if (first !== undefined && window.every((item) => item === first)) {
      return { status: "tripped", reason: "error_fingerprint_loop", notify: "critical" };
    }
  }

  if (failures >= guard.maxConsecutiveFailures) {
    return { status: "tripped", reason: "consecutive_failures", notify: "critical" };
  }

  const maxIterations = guard.maxIterations;
  if (maxIterations !== undefined && iteration >= maxIterations) {
    return { status: "archived", reason: "max_iterations_reached", notify: "warn" };
  }

  const nextStatus: JobStatus = job.status === "active" ? "active" : job.status;
  return { status: nextStatus, reason: outcome.failureClass ?? "failed", notify: "warn" };
}

export function dayStart(now: number, zone?: string): number {
  const parts = getZonedParts(now, zone);
  return Date.UTC(parts.year, parts.month - 1, parts.day) + offsetAdjustment(parts, now);
}

function offsetAdjustment(parts: { year: number; month: number; day: number; hour: number; minute: number; second: number }, now: number): number {
  const wall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return now - wall;
}
