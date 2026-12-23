import { deliver } from "./delivery.ts";
import type { DeliverySpec, LogFn, NotifyPayload, PulseJob } from "./types.ts";
import type { Store } from "./store.ts";
import { newId } from "./util.ts";
import { getZonedParts, windowContains } from "./zoned.ts";

export interface GovernanceOptions {
  store: Store;
  log: LogFn;
  now: () => number;
  secrets: string[];
  notify?: (payload: NotifyPayload, job: PulseJob) => Promise<void>;
  onDelivered?: (payload: NotifyPayload, job: PulseJob) => Promise<void>;
}

export interface GovernanceResult {
  delivered: boolean;
  suppressed: boolean;
  reason?: string;
  notificationId?: string;
}

const CRITICAL = "critical";

export function parseQuietHours(window: string | undefined, now: number, zone?: string): boolean {
  if (!window) return false;
  return windowContains(window, getZonedParts(now, zone));
}

function dedupeKey(payload: NotifyPayload): string {
  return `${payload.status}|${payload.summary}`;
}

export function isOverdue(lastRunAt: number | null, expectRunWithin: string | undefined, now: number): boolean {
  if (!expectRunWithin) return false;
  const minutes = Number(expectRunWithin.replace(/[^0-9]/g, ""));
  if (!Number.isFinite(minutes) || minutes <= 0) return false;
  if (lastRunAt === null) return true;
  return now - lastRunAt > minutes * 60_000;
}

export function createGovernedNotifier(options: GovernanceOptions) {
  return async (payload: NotifyPayload, job: PulseJob): Promise<GovernanceResult> => {
    const now = options.now();
    const spec: DeliverySpec = job.delivery;
    const fingerprint = payload.fingerprint ?? dedupeKey(payload);
    const recentWindow = (spec.dedupeWindowMin ?? 60) * 60_000;
    const id = newId();

    const recent = options.store.findRecentNotification(payload.jobId, fingerprint, now - recentWindow);
    if (recent && payload.severity !== CRITICAL) {
      options.store.recordNotification({
        id,
        jobId: payload.jobId,
        runId: payload.runId,
        channel: spec.channels.join(","),
        kind: "dedupe",
        fingerprint,
        severity: payload.severity,
        createdAt: now,
        suppressed: true,
      });
      options.log("info", "notify.deduped", { jobId: payload.jobId, runId: payload.runId, fingerprint, since: recent.id });
      return { delivered: false, suppressed: true, reason: "dedupe", notificationId: id };
    }

    if (parseQuietHours(spec.quietHours, now, job.trigger.timezone) && payload.severity !== CRITICAL) {
      options.store.recordNotification({
        id,
        jobId: payload.jobId,
        runId: payload.runId,
        channel: spec.channels.join(","),
        kind: "quiet_hours",
        fingerprint,
        severity: payload.severity,
        createdAt: now,
        suppressed: true,
      });
      options.log("info", "notify.quiet_hours", { jobId: payload.jobId, runId: payload.runId });
      return { delivered: false, suppressed: true, reason: "quiet_hours", notificationId: id };
    }

    let delivered = false;
    let failure: string | undefined;
    try {
      if (options.notify) await options.notify(payload, job);
      else await deliver(spec, payload, { log: options.log, secrets: options.secrets });
      delivered = true;
    } catch (error) {
      failure = (error as Error).message;
      options.log("warn", "notify.delivery_error", { jobId: payload.jobId, error: failure });
    }
    options.store.recordNotification({
      id,
      jobId: payload.jobId,
      runId: payload.runId,
      channel: spec.channels.join(","),
      kind: payload.severity === CRITICAL ? "critical" : "normal",
      fingerprint,
      severity: payload.severity,
      createdAt: now,
      suppressed: false,
      deliveryState: delivered ? "delivered" : "failed",
      summary: payload.summary,
    });
    if (delivered && options.onDelivered) {
      try {
        await options.onDelivered(payload, job);
      } catch (error) {
        options.log("warn", "notify.on_delivered_error", { jobId: payload.jobId, error: (error as Error).message });
      }
    }
    if (!delivered) {
      return { delivered: false, suppressed: false, reason: `delivery_error: ${failure ?? "unknown"}`, notificationId: id };
    }
    return { delivered: true, suppressed: false, notificationId: id };
  };
}
