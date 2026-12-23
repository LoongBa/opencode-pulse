import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Store } from "../src/store.ts";
import { applyEscalation, sendAckReminders } from "../src/alerting.ts";
import { createGovernedNotifier } from "../src/notify-governance.ts";
import { JOB_TEMPLATES, createJobFromTemplate, listTemplates } from "../src/templates.ts";
import { exportJobs, importJobs } from "../src/portability.ts";
import { validateJob } from "../src/spec.ts";
import { makeJob, tempDir } from "./helpers.ts";
import type { NotifyPayload } from "../src/types.ts";

function payload(patch: Partial<NotifyPayload> = {}): NotifyPayload {
  return {
    jobId: "job-a",
    jobName: "job-a",
    runId: "r1",
    status: "failed",
    severity: "warn",
    summary: "boom",
    tokens: 0,
    durationMs: 1,
    fingerprint: "fp-err",
    ...patch,
  };
}

describe("v1.3 告警升级（L-01）", () => {
  test("第 3 次同指纹升级 critical，第 4 次抑制；成功态不升级", async () => {
    const store = new Store(":memory:");
    const sent: NotifyPayload[] = [];
    const base = createGovernedNotifier({
      store,
      log: () => {},
      now: () => 1000,
      secrets: [],
      notify: async (item) => {
        sent.push(item);
      },
    });
    const job = makeJob({ delivery: { silentOnNoop: true, channels: ["session_only", "desktop"], dedupeWindowMin: 60 } });
    const notify = async (item: NotifyPayload): Promise<unknown> => {
      const escalation = applyEscalation(store, job, item, 1000);
      if (escalation.suppress) {
        store.recordNotification({
          id: crypto.randomUUID(),
          jobId: job.id,
          runId: item.runId,
          channel: "desktop",
          kind: "escalation_suppressed",
          fingerprint: item.fingerprint,
          severity: item.severity,
          createdAt: 1000,
          suppressed: true,
          summary: item.summary,
        });
        return { suppressed: true };
      }
      return base(escalation.payload, job);
    };
    await notify(payload({ runId: "r1" }));
    await notify(payload({ runId: "r2" }));
    await notify(payload({ runId: "r3" }));
    await notify(payload({ runId: "r4" }));
    expect(sent.length).toBe(2);
    expect(sent[0]?.severity).toBe("warn");
    expect(sent[1]?.severity).toBe("critical");
    const critical = store.listNotifications(20).filter((item) => item.kind === "critical");
    expect(critical.length).toBe(1);

    const successPayload = payload({ status: "succeeded", severity: "info", fingerprint: undefined, runId: "s1" });
    for (let i = 0; i < 3; i++) {
      const escalation = applyEscalation(store, job, successPayload, 1000);
      expect(escalation.escalated).toBe(false);
    }

    const noPush = makeJob({ id: "job-nopush", delivery: { silentOnNoop: true, channels: ["session_only"], dedupeWindowMin: 60 } });
    const escalation = applyEscalation(store, noPush, payload({ jobId: "job-nopush" }), 1000);
    expect(escalation.suppress).toBe(false);
    store.close();
  });
});

describe("v1.3 ACK 提醒（L-02）", () => {
  test("超窗口提醒一次，每小时内不重复，ACK 后停止，且不新增待 ACK", async () => {
    const store = new Store(":memory:");
    const kv = new Map<string, string>();
    let now = 1_000_000;
    const sent: NotifyPayload[] = [];
    store.recordNotification({
      id: "n1",
      jobId: "job-a",
      runId: "r1",
      channel: "desktop",
      kind: "critical",
      fingerprint: "fp",
      severity: "critical",
      createdAt: now,
      suppressed: false,
      deliveryState: "delivered",
      summary: "原始告警",
    });
    const job = makeJob({ delivery: { silentOnNoop: true, channels: ["session_only", "desktop"], ackReminderMin: 30 } });
    const deps = {
      store,
      now: () => now,
      log: () => {},
      deliver: async (item: NotifyPayload) => {
        sent.push(item);
      },
      kvGet: (key: string) => kv.get(key) ?? null,
      kvSet: (key: string, value: string) => {
        kv.set(key, value);
      },
    };
    expect(store.pendingAcks(now).length).toBe(1);
    expect(await sendAckReminders([job], deps)).toBe(0);
    now += 31 * 60_000;
    expect(await sendAckReminders([job], deps)).toBe(1);
    expect(await sendAckReminders([job], deps)).toBe(0);
    expect(store.pendingAcks(now + 1000).length).toBe(1);
    expect(sent[0]?.fingerprint).toBe("reminder|n1");
    store.ackNotification("n1", now + 2000);
    now += 2 * 3_600_000;
    expect(await sendAckReminders([job], deps)).toBe(0);
    store.close();
  });
});

describe("v1.3 模板（L-03）", () => {
  test("全部模板合法、llm 定时模板带 preGate、session 为 new", () => {
    const names = listTemplates().map((item) => item.name);
    expect(names.length).toBe(5);
    expect(new Set(names).size).toBe(5);
    for (const name of names) {
      const job = createJobFromTemplate(name, `tpl-${name.slice(0, 3)}`);
      const check = validateJob(job);
      expect(check.ok).toBe(true);
      const hasLlm = job.pipeline.some((step) => step.runner === "llm");
      if (hasLlm) {
        expect(job.preGate).toBeTruthy();
        for (const step of job.pipeline) {
          if (step.runner === "llm") expect(step.session ?? "new").toBe("new");
        }
      }
    }
    expect(JOB_TEMPLATES["loop-fix-tests"]?.build("tpl-loop").pipeline.some((step) => step.gate)).toBe(true);
  });
});

describe("v1.3 导入导出（L-04）", () => {
  test("默认脱敏不可回灌，--raw 可回灌且同名跳过", () => {
    const store = new Store(":memory:");
    const job = makeJob({
      delivery: {
        silentOnNoop: true,
        channels: ["webhook"],
        webhook: { url: "https://hooks.example.com/services/SECRETTOKEN", kind: "generic" },
      },
    });
    const outMasked = tempDir("pulse-exp-masked-");
    const masked = exportJobs([job], outMasked, false);
    expect(masked.masked).toBe(true);
    const maskedText = readFileSync(join(outMasked, `${job.id}.yaml`), "utf8");
    expect(maskedText).not.toContain("SECRETTOKEN");
    expect(maskedText).toContain("{{PULSE_MASKED}}");
    const maskedImport = importJobs(outMasked, new Set(), (item) => store.upsertJob(item, "spec", null, 0));
    expect(maskedImport.imported.length).toBe(0);
    expect(maskedImport.errors.length).toBe(1);
    expect(maskedImport.errors[0]?.errors.join()).toContain("展示掩码");

    const outRaw = tempDir("pulse-exp-raw-");
    exportJobs([job], outRaw, true);
    const rawText = readFileSync(join(outRaw, `${job.id}.yaml`), "utf8");
    expect(rawText).toContain("SECRETTOKEN");
    const imported: string[] = [];
    const result = importJobs(outRaw, new Set(), (item) => imported.push(item.id));
    expect(result.imported.length).toBe(1);
    expect(imported[0]).toBe(job.id);
    const again = importJobs(outRaw, new Set([job.id]), () => {});
    expect(again.skipped.length).toBe(1);
    store.close();
  });

  test("--raw 拒绝写入 git 工作树", () => {
    const repo = tempDir("pulse-exp-git-");
    const git = (args: string[]): void => {
      Bun.spawnSync({ cmd: ["git", ...args], cwd: repo, stdout: "pipe", stderr: "pipe" });
    };
    git(["init"]);
    mkdirSync(join(repo, "out"), { recursive: true });
    const job = makeJob();
    expect(() => exportJobs([job], join(repo, "out"), true)).toThrow();
  });
});