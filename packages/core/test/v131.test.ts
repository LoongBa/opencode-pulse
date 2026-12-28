import { describe, expect, test } from "bun:test";
import { Store } from "../src/store.ts";
import { createJobFromTemplate, listTemplates } from "../src/templates.ts";
import { makeJob } from "./helpers.ts";

const DAY = 86_400_000;

function seedRun(store: Store, id: string, jobId: string, startedAt: number): void {
  store.insertRun({
    id,
    jobId,
    occurrenceId: `${jobId}:${startedAt}`,
    idempotencyKey: `k-${id}`,
    triggerKind: "interval",
    attemptNo: 1,
    startedAt,
  });
  store.finishRun(id, { status: "succeeded", finishedAt: startedAt + 1000, tokensIn: 0, tokensOut: 0, summary: "ok" });
}

function seedNotification(
  store: Store,
  patch: {
    id: string;
    jobId: string;
    createdAt: number;
    severity?: string;
    suppressed?: boolean;
    ackAt?: number | null;
    kind?: string;
  },
): void {
  store.recordNotification({
    id: patch.id,
    jobId: patch.jobId,
    runId: "r",
    channel: "desktop",
    kind: patch.kind ?? "normal",
    fingerprint: `fp-${patch.id}`,
    severity: patch.severity ?? "warn",
    createdAt: patch.createdAt,
    suppressed: patch.suppressed ?? false,
    deliveryState: patch.suppressed ? "suppressed" : "delivered",
    ackAt: patch.ackAt ?? undefined,
  });
}

describe("v1.3.1 保留清理（M-01）", () => {
  test("runs 清理按 job 作用域，不误删其他 job", () => {
    const store = new Store(":memory:");
    const now = 30 * DAY;
    seedRun(store, "a-old", "job-a", now - 20 * DAY);
    seedRun(store, "b-old", "job-b", now - 20 * DAY);
    store.prune(now, 10 * DAY, "job-a");
    expect(store.getRun("a-old")).toBeNull();
    expect(store.getRun("b-old")).not.toBeNull();
    store.close();
  });

  test("通知清理：过期普通/已 ACK/抑制删除，未 ACK critical 保留（含 suppressed critical）", () => {
    const store = new Store(":memory:");
    const now = 30 * DAY;
    seedNotification(store, { id: "n-normal", jobId: "job-a", createdAt: now - 20 * DAY });
    seedNotification(store, { id: "n-acked", jobId: "job-a", createdAt: now - 20 * DAY, severity: "critical", ackAt: now - 19 * DAY });
    seedNotification(store, { id: "n-suppressed", jobId: "job-a", createdAt: now - 20 * DAY, suppressed: true });
    seedNotification(store, { id: "n-critical", jobId: "job-a", createdAt: now - 20 * DAY, severity: "critical" });
    seedNotification(store, {
      id: "n-critical-suppressed",
      jobId: "job-a",
      createdAt: now - 20 * DAY,
      severity: "critical",
      suppressed: true,
    });
    seedNotification(store, { id: "n-other-job", jobId: "job-b", createdAt: now - 20 * DAY });
    const removed = store.pruneNotifications(now, 10 * DAY, "job-a");
    expect(removed).toBe(3);
    const remaining = store.listNotifications(50).map((row) => row.id).sort();
    expect(remaining).toContain("n-critical");
    expect(remaining).toContain("n-critical-suppressed");
    expect(remaining).toContain("n-other-job");
    expect(remaining).not.toContain("n-acked");
    expect(remaining).not.toContain("n-normal");
    expect(remaining).not.toContain("n-suppressed");
    store.close();
  });

  test("孤儿 job 通知按默认窗口清理", () => {
    const store = new Store(":memory:");
    const now = 60 * DAY;
    seedNotification(store, { id: "n-orphan", jobId: "gone-job", createdAt: now - 40 * DAY });
    seedNotification(store, { id: "n-orphan-critical", jobId: "gone-job", createdAt: now - 40 * DAY, severity: "critical" });
    const removed = store.pruneOrphanNotifications(now, 30 * DAY);
    expect(removed).toBe(1);
    expect(store.listNotifications(10).map((row) => row.id)).toEqual(["n-orphan-critical"]);
    store.close();
  });

  test("paused_reason 落列且 resume 清空", () => {
    const store = new Store(":memory:");
    const job = makeJob();
    store.upsertJob(job, "spec", null, 0);
    store.updateJobState(job.id, { status: "paused", nextDueAt: null, pausedReason: "frequency_guard" }, 1000);
    expect(store.getJobRow(job.id)?.paused_reason).toBe("frequency_guard");
    store.updateJobState(job.id, { status: "active", pausedReason: null }, 2000);
    expect(store.getJobRow(job.id)?.paused_reason).toBeNull();
    store.close();
  });
});

describe("v1.3.1 模板依赖（M-02）", () => {
  test("requires 与 preGate/gate 命令首 token 一致", () => {
    for (const name of listTemplates().map((item) => item.name)) {
      const job = createJobFromTemplate(name, `tpl-${name.slice(0, 3)}`);
      const requires = new Set(job.requires ?? []);
      const commands: string[] = [];
      if (job.preGate?.kind === "command") commands.push(job.preGate.command);
      for (const step of job.pipeline) {
        if (step.runner === "shell" && step.command) commands.push(step.command);
      }
      for (const command of commands) {
        const bin = (command.trim().match(/^"?([A-Za-z0-9_.\\/\-]+)"?/) ?? [])[1];
        if (!bin) continue;
        expect(requires.has(bin)).toBe(true);
      }
    }
  });
});
