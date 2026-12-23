import type { Store } from "./store.ts";
import type { NotifyPayload, PulseJob } from "./types.ts";
import { newId } from "./util.ts";

export interface EscalationResult {
  payload: NotifyPayload;
  suppress: boolean;
  escalated: boolean;
}

const ESCALATE_THRESHOLD = 3;

export function applyEscalation(
  store: Store,
  job: PulseJob,
  payload: NotifyPayload,
  now: number,
): EscalationResult {
  if (payload.severity !== "warn" || !payload.fingerprint) {
    return { payload, suppress: false, escalated: false };
  }
  const windowMs = (job.delivery.dedupeWindowMin ?? 60) * 60_000;
  const since = now - windowMs;
  const count = store.countNotificationsForFingerprint(job.id, payload.fingerprint, since);
  if (count + 1 < ESCALATE_THRESHOLD) return { payload, suppress: false, escalated: false };
  if (store.hasEscalation(job.id, payload.fingerprint, since)) {
    return { payload, suppress: true, escalated: false };
  }
  const hasPush = job.delivery.channels.some((channel) => channel === "desktop" || channel === "webhook");
  if (!hasPush) return { payload, suppress: true, escalated: false };
  return {
    payload: { ...payload, severity: "critical", summary: `${payload.summary}\n[已升级：同问题第 ${count + 1} 次]` },
    suppress: false,
    escalated: true,
  };
}

export interface ReminderDeps {
  store: Store;
  now: () => number;
  log: (level: "debug" | "info" | "warn" | "error", event: string, fields?: Record<string, unknown>) => void;
  deliver: (payload: NotifyPayload, job: PulseJob) => Promise<unknown>;
  kvGet: (key: string) => string | null;
  kvSet: (key: string, value: string) => void;
}

const DEFAULT_ACK_REMINDER_MIN = 30;
const MAX_REMINDERS = 3;

export async function sendAckReminders(jobs: PulseJob[], deps: ReminderDeps): Promise<number> {
  const now = deps.now();
  const pending = deps.store.pendingAcks(now);
  let sent = 0;
  for (const item of pending) {
    const job = jobs.find((candidate) => candidate.id === item.jobId);
    if (!job) continue;
    const reminderMin = job.delivery.ackReminderMin ?? DEFAULT_ACK_REMINDER_MIN;
    if (now - item.createdAt < reminderMin * 60_000) continue;
    const hourBucket = Math.floor(now / 3_600_000);
    const limitKey = `reminder:${item.id}:${hourBucket}`;
    if (deps.kvGet(limitKey)) continue;
    const countKey = `reminder_count:${item.id}`;
    const count = Number(deps.kvGet(countKey) ?? "0");
    if (Number.isFinite(count) && count >= MAX_REMINDERS) continue;
    const payload: NotifyPayload = {
      jobId: job.id,
      jobName: job.name,
      runId: item.id,
      status: "failed",
      severity: "warn",
      summary: `未读提醒：${item.summary ?? job.name}（原告警 ${new Date(item.createdAt).toISOString()}）`,
      tokens: 0,
      durationMs: 0,
      fingerprint: `reminder|${item.id}`,
    };
    try {
      await deps.deliver(payload, job);
      deps.store.recordNotification({
        id: newId(),
        jobId: job.id,
        runId: item.id,
        channel: item.channel,
        kind: "reminder",
        fingerprint: payload.fingerprint,
        severity: "warn",
        createdAt: now,
        suppressed: false,
        deliveryState: "delivered",
        summary: payload.summary,
      });
      deps.kvSet(limitKey, "1");
      deps.kvSet(countKey, String(count + 1));
      sent += 1;
      deps.log("info", "notify.reminded", { jobId: job.id, notificationId: item.id, count: count + 1 });
    } catch (error) {
      deps.log("warn", "notify.reminder_error", { jobId: job.id, error: (error as Error).message });
    }
  }
  return sent;
}
