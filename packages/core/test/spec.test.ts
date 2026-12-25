import { describe, expect, test } from "bun:test";
import { computeNextDue, jobToYaml, parseJobYaml, validateJob } from "../src/spec.ts";
import { makeJob } from "./helpers.ts";

function baseRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    specVersion: 1,
    id: "daily-report",
    name: "日报",
    trigger: { kind: "cron", cron: "1 12 * * *", catchUp: false, overlap: "skip" },
    pipeline: [{ id: "collect", runner: "shell", command: "./collect.sh", timeoutSec: 120 }],
    guard: { maxConsecutiveFailures: 3 },
    delivery: { silentOnNoop: true, channels: ["session_only"] },
    retention: { history: "30d", artifacts: "7d" },
    ...overrides,
  };
}

describe("规格校验", () => {
  test("最小合法任务", () => {
    const result = validateJob(baseRaw());
    expect(result.ok).toBe(true);
    expect(result.job?.guard.stopOnPass).toBe(true);
    expect(result.job?.trigger.overlap).toBe("skip");
  });

  test("非法 id", () => {
    const result = validateJob(baseRaw({ id: "Bad_ID" }));
    expect(result.ok).toBe(false);
    expect(result.errors.join()).toContain("id 非法");
  });

  test("非法 cron", () => {
    const result = validateJob(baseRaw({ trigger: { kind: "cron", cron: "61 * * * *", catchUp: false, overlap: "skip" } }));
    expect(result.ok).toBe(false);
    expect(result.errors.join()).toContain("cron 非法");
  });

  test("interval 缺少 intervalSec", () => {
    const result = validateJob(baseRaw({ trigger: { kind: "interval", catchUp: false, overlap: "skip" } }));
    expect(result.ok).toBe(false);
    expect(result.errors.join()).toContain("intervalSec");
  });

  test("shell 步骤缺 command", () => {
    const result = validateJob(baseRaw({ pipeline: [{ id: "x", runner: "shell", timeoutSec: 10 }] }));
    expect(result.ok).toBe(false);
    expect(result.errors.join()).toContain("必须提供 command");
  });

  test("重复步骤 id 与自依赖", () => {
    const duplicate = validateJob(
      baseRaw({
        pipeline: [
          { id: "a", runner: "builtin", command: "echo 1", timeoutSec: 5 },
          { id: "a", runner: "builtin", command: "echo 2", timeoutSec: 5 },
        ],
      }),
    );
    expect(duplicate.ok).toBe(false);
    expect(duplicate.errors.join()).toContain("重复");

    const selfDep = validateJob(
      baseRaw({ pipeline: [{ id: "a", runner: "builtin", command: "echo 1", timeoutSec: 5, dependsOn: ["a"] }] }),
    );
    expect(selfDep.ok).toBe(false);
    expect(selfDep.errors.join()).toContain("依赖自身");
  });

  test("grants 禁止裸通配", () => {
    const result = validateJob(baseRaw({ grants: { shell: [{ command: "*" }] } }));
    expect(result.ok).toBe(false);
    expect(result.errors.join()).toContain("裸通配");
  });

  test("a2aCallers 校验", () => {
    const grants = { shell: [{ command: "echo *" }] };
    const empty = validateJob(baseRaw({ a2a: true, grants, a2aCallers: [""] }));
    expect(empty.ok).toBe(false);
    expect(empty.errors.join()).toContain("a2aCallers 不能包含空字符串");

    const nonA2a = validateJob(baseRaw({ a2aCallers: ["agent-a"] }));
    expect(nonA2a.ok).toBe(false);
    expect(nonA2a.errors.join()).toContain("a2aCallers 仅在 a2a=true 时有意义");

    const badType = validateJob(baseRaw({ a2a: true, grants, a2aCallers: "agent-a" }));
    expect(badType.ok).toBe(false);
    expect(badType.errors.join()).toContain("a2aCallers 必须是字符串数组");
  });

  test("webhook 渠道必须有 webhook 配置", () => {
    const result = validateJob(baseRaw({ delivery: { silentOnNoop: true, channels: ["webhook"] } }));
    expect(result.ok).toBe(false);
    expect(result.errors.join()).toContain("必须提供 delivery.webhook");
  });

  test("L1 条件被保留", () => {
    const result = validateJob(
      baseRaw({
        trigger: {
          kind: "cron",
          cron: "0 7 * * *",
          onlyIf: "weekday in [1,2,3,4,5]",
          skipIf: "kv.x == '1'",
          maintenanceWindow: "07:00-08:30",
          catchUp: false,
          overlap: "skip",
        },
      }),
    );
    expect(result.ok).toBe(true);
    expect(result.job?.trigger.onlyIf).toContain("weekday");
    expect(result.job?.trigger.maintenanceWindow).toBe("07:00-08:30");
  });

  test("stopOnPass=false 且无上限被拒绝", () => {
    const result = validateJob(
      baseRaw({
        pipeline: [
          { id: "fix", runner: "builtin", command: "echo x", timeoutSec: 5 },
          { id: "verify", runner: "builtin", command: "echo y", timeoutSec: 5, gate: true },
        ],
        guard: { maxConsecutiveFailures: 3, stopOnPass: false },
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.errors.join()).toContain("stopOnPass=false");
  });

  test("非法 when 表达式在创建期被拒绝", () => {
    const result = validateJob(
      baseRaw({ pipeline: [{ id: "a", runner: "builtin", command: "echo a", timeoutSec: 5, when: "a.b(" }] }),
    );
    expect(result.ok).toBe(false);
    expect(result.errors.join()).toContain("when 表达式非法");
  });

  test("非法 maintenanceWindow 被拒绝", () => {
    const result = validateJob(
      baseRaw({ trigger: { kind: "cron", cron: "0 7 * * *", maintenanceWindow: "早上", catchUp: false, overlap: "skip" } }),
    );
    expect(result.ok).toBe(false);
    expect(result.errors.join()).toContain("maintenanceWindow");
  });

  test("YAML 往返", () => {
    const job = makeJob();
    const yaml = jobToYaml(job);
    const parsed = parseJobYaml(yaml);
    expect(parsed.ok).toBe(true);
    expect(parsed.job?.id).toBe(job.id);
    expect(parsed.job?.pipeline.length).toBe(job.pipeline.length);
  });

  test("YAML 语法错误明确失败", () => {
    const parsed = parseJobYaml("id: [unclosed");
    expect(parsed.ok).toBe(false);
    expect(parsed.errors[0]).toContain("YAML");
  });
});

describe("下次触发计算", () => {
  test("cron 与 interval", () => {
    const now = Date.parse("2026-12-23T09:00:00");
    const cronJob = makeJob({
      trigger: { kind: "cron", cron: "0 12 * * *", catchUp: false, overlap: "skip" },
    });
    const cronNext = computeNextDue(cronJob, now);
    expect(cronNext).not.toBeNull();
    expect(new Date(cronNext!).getHours()).toBe(12);

    const intervalJob = makeJob({
      trigger: { kind: "interval", intervalSec: 180, catchUp: false, overlap: "skip" },
    });
    expect(computeNextDue(intervalJob, now)).toBe(now + 180_000);

    const atJob = makeJob({ trigger: { kind: "at", delay: "+40m", catchUp: false, overlap: "skip" } });
    expect(computeNextDue(atJob, now)).toBe(now + 40 * 60_000);

    const manualJob = makeJob();
    expect(computeNextDue(manualJob, now)).toBeNull();
  });
});
