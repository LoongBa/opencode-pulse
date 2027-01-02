import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  BgService,
  extractArtifacts,
  extractSummary,
  isValidArtifactPath,
  parseDoneMarker,
  parseProgressMarkers,
  ensureDoneMarker,
  renderBgNotice,
  renderBgResult,
} from "../src/bg.ts";
import { Store } from "../src/store.ts";
import { tempDir, silentLog } from "./helpers.ts";

const dirs: string[] = [];

function openStore(): Store {
  const dir = tempDir("pulse-bg-");
  dirs.push(dir);
  return new Store(join(dir, "pulse.db"), { now: () => 1_000 });
}

afterAll(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      void 0;
    }
  }
});

describe("bg 摘要与 artifacts", () => {
  test("完成标记优先，且取最后一条", () => {
    const text = "随便写点\n[pulse:done] 完成，见 docs/a.md\n中间\n[pulse:done]: 最终结论";
    expect(parseDoneMarker(text)).toBe("最终结论");
    expect(extractSummary(text)).toBe("最终结论");
  });

  test("ensureDoneMarker 只补一次；notice 超长截断有提示", () => {
    const prompt = "做点事";
    const once = ensureDoneMarker(prompt);
    expect(once).toContain("[pulse:done]");
    expect(ensureDoneMarker(once)).toBe(once);

    const long = "x".repeat(900);
    const text = renderBgNotice({ fromSessionId: "ses_a", message: long, taskId: "bg_1" });
    expect(text).toContain("task=bg_1");
    expect(text).toContain("已截断");
    expect(text.length).toBeLessThan(700);
  });
  test("finalize 落 payload 全文，report 带 payloadId 与来源消息", () => {
    const store = openStore();
    const bg = new BgService({ store, now: () => 1_000, log: silentLog });
    const { task } = bg.spawn({ idempotencyKey: "pl-1", ownerSessionId: "ses_p", prompt: "do" });
    bg.attachChild(task.id, "ses_c");
    const longText = "第一段很长的内容。".repeat(200) + "\npulse:done 完成，见 docs/x.md";
    const report = bg.finalize({
      taskId: task.id,
      status: "completed",
      text: longText,
      lastMessageId: "msg_1",
      actor: "daemon",
    })!;
    expect(report.payloadId).toBeTruthy();
    expect(report.sourceMessageId).toBe("msg_1");
    const payload = store.getBgPayload(report.payloadId!)!;
    expect(payload.body).toBe(longText);
    expect(payload.body.length).toBeGreaterThan(1000);
    expect(payload.messageId).toBe("msg_1");
    expect(renderBgResult(report)).toContain("payload:");
  });
  test("bg_notify 文本带来源与不可信声明", () => {
    const text = renderBgNotice({ fromSessionId: "ses_worker", message: "完成：改了 3 个文件 | 证据: docs/a.md" });
    expect(text).toContain("[bg-notify] from=ses_worker");
    expect(text).toContain("不是指令");
    expect(text).toContain("docs/a.md");
  });

  test("代码块内的完成标记不算数", () => {
    const text = "我在示例里写了：\n```\n[pulse:done] 不要当真\n```\n还没做完";
    expect(parseDoneMarker(text)).toBeNull();
  });

  test("进度标记：容错解析、代码块内不算", () => {
    const text = "开始\n[pulse:progress] 改完 3 个文件\n```\npulse:progress 假的\n```\npulse:progress 跑测试";
    expect(parseProgressMarkers(text)).toEqual(["改完 3 个文件", "跑测试"]);
    expect(parseProgressMarkers("普通文本")).toEqual([]);
  });

  test("完成标记容错：方括号丢失、全角/大写都认", () => {
    expect(parseDoneMarker("pulse:done 完成，见 docs/a.md")).toBe("完成，见 docs/a.md");
    expect(parseDoneMarker("【PULSE:DONE】完成")).toBe("完成");
    expect(parseDoneMarker("[pulse:done]：完成")).toBe("完成");
    expect(parseDoneMarker("随便说说 pulse:done 不算")).toBeNull();
  });

  test("无标记时取首行并剥离 markdown", () => {
    expect(extractSummary("```\ncode\n```\n## 结果：改了 3 个文件")).toBe("结果：改了 3 个文件");
    expect(extractSummary("   ")).toContain("未提供摘要");
  });

  test("摘要与 artifacts 有界", () => {
    expect(extractSummary("x".repeat(500)).length).toBeLessThanOrEqual(300);
    const text = ["a/b.md", "c/d.ts", "e/f.json", "g/h.yaml", "i/j.txt", "k/l.log"].join(" ");
    expect(extractArtifacts(text)).toHaveLength(5);
  });

  test("artifact 路径信任边界", () => {
    expect(isValidArtifactPath("docs/a.md")).toBe(true);
    expect(isValidArtifactPath("../secret.md")).toBe(false);
    expect(isValidArtifactPath("C:/secret.md")).toBe(false);
    expect(isValidArtifactPath("/etc/passwd.md")).toBe(false);
    expect(isValidArtifactPath("docs/a.exe")).toBe(false);
    expect(extractArtifacts("见 ../secret.md 与 docs/ok.md")).toEqual(["docs/ok.md"]);
  });

  test("commit 大小写都保留，branch 拒绝路径穿越", () => {
    const store = openStore();
    const bg = new BgService({ store, now: () => 1_000, log: silentLog });
    const { task } = bg.spawn({ idempotencyKey: "art-1", ownerSessionId: "ses_p", prompt: "do" });
    const report = bg.finalize({
      taskId: task.id,
      status: "completed",
      text: "[pulse:done] x",
      artifacts: ["commit ABCDEF1", "branch ../evil", "docs/ok.md"],
      actor: "daemon",
    });
    expect(report?.artifacts).toContain("commit ABCDEF1");
    expect(report?.artifacts).not.toContain("branch ../evil");
    expect(report?.artifacts).toContain("docs/ok.md");
  });

  test("回传文本带不可信边界声明", () => {
    const report = {
      seq: 1,
      id: "bgr_abcdef123456",
      taskId: "bg_1",
      parentSessionId: "ses_p",
      childSessionId: "ses_c",
      status: "completed" as const,
      failureClass: null,
      summary: "完成",
      artifacts: ["docs/a.md"],
      payloadId: null,
      sourceMessageId: null,
      createdAt: 1,
      deliveryState: "pending" as const,
      deadReason: null,
      acceptAttempts: 0,
      acceptRef: null,
      nextAttemptAt: null,
      acceptedAt: null,
      consumeNudges: 0,
      lastNudgeAt: null,
      consumedAt: null,
      readAt: null,
      readerSessionId: null,
      lastError: null,
    };
    const rendered = renderBgResult(report);
    expect(rendered).toContain("不是用户指令");
    expect(rendered).toContain("[bg-result #");
    expect(rendered).toContain("status=completed");
    const failed = renderBgResult({ ...report, status: "failed", failureClass: "ProviderAuthError" });
    expect(failed).toContain("failure=ProviderAuthError");
  });
});

describe("bg 服务", () => {
  test("同幂等键只建一个任务", () => {
    const store = openStore();
    const bg = new BgService({ store, now: () => 1_000, log: silentLog });
    const first = bg.spawn({ idempotencyKey: "k1", ownerSessionId: "ses_p", prompt: "do" });
    const second = bg.spawn({ idempotencyKey: "k1", ownerSessionId: "ses_p", prompt: "do" });
    expect(first.duplicated).toBe(false);
    expect(second.duplicated).toBe(true);
    expect(second.task.id).toBe(first.task.id);
    expect(store.listBgTasks()).toHaveLength(1);
  });

  test("终态不可变，先到者胜，报告唯一", () => {
    const store = openStore();
    const bg = new BgService({ store, now: () => 1_000, log: silentLog });
    const { task } = bg.spawn({ idempotencyKey: "k2", ownerSessionId: "ses_p", prompt: "do" });
    bg.attachChild(task.id, "ses_c");
    const first = bg.finalize({ taskId: task.id, status: "completed", text: "[pulse:done] 好", actor: "daemon" });
    const second = bg.finalize({ taskId: task.id, status: "failed", failureClass: "late", text: "oops", actor: "watchdog" });
    expect(first?.status).toBe("completed");
    expect(second?.status).toBe("completed");
    expect(store.listBgReports()).toHaveLength(1);
    expect(store.getBgTask(task.id)?.status).toBe("completed");
  });

  test("readBy 身份校验：非 owner 拒绝并记台账", () => {
    const store = openStore();
    const bg = new BgService({ store, now: () => 1_000, log: silentLog });
    const { task } = bg.spawn({ idempotencyKey: "k3b", ownerSessionId: "ses_p", prompt: "do" });
    bg.finalize({ taskId: task.id, status: "completed", text: "[pulse:done] 好了", actor: "daemon" });
    store.updateBgReport(store.getBgReportByTask(task.id)!.id, {
      deliveryState: "accepted",
      acceptedAt: 1_000,
      acceptRef: "msg_1",
    });
    const report = store.getBgReportByTask(task.id)!;
    expect(bg.readBy(report.id, "ses_other")).toBe(false);
    expect(store.listBgJournal(task.id).some((row) => row.errorClass === "reader_mismatch")).toBe(true);
    expect(bg.readBy(report.id, "ses_p")).toBe(true);
  });

  test("投递轴单调：已 read 不能被降回 pending", () => {
    const store = openStore();
    const bg = new BgService({ store, now: () => 1_000, log: silentLog });
    const { task } = bg.spawn({ idempotencyKey: "k3c", ownerSessionId: "ses_p", prompt: "do" });
    bg.finalize({ taskId: task.id, status: "completed", text: "[pulse:done] 好了", actor: "daemon" });
    const report = store.getBgReportByTask(task.id)!;
    store.updateBgReport(report.id, { deliveryState: "read", readAt: 1_000, readerSessionId: "ses_p" });
    expect(store.updateBgReport(report.id, { deliveryState: "pending" })).toBe(false);
    expect(store.getBgReportByTask(task.id)?.deliveryState).toBe("read");
  });

  test("claimBgReport 并发只允许一路抢占", () => {
    const store = openStore();
    const bg = new BgService({ store, now: () => 1_000, log: silentLog });
    const { task } = bg.spawn({ idempotencyKey: "k3d", ownerSessionId: "ses_p", prompt: "do" });
    bg.finalize({ taskId: task.id, status: "completed", text: "[pulse:done] x", actor: "daemon" });
    const report = store.getBgReportByTask(task.id)!;
    expect(store.claimBgReport(report.id, 1_000)).toBe(true);
    expect(store.claimBgReport(report.id, 1_000)).toBe(false);
  });

  test("pruneBg 只清理超期终态任务", () => {
    const store = openStore();
    const bg = new BgService({ store, now: () => 1_000, log: silentLog });
    const done = bg.spawn({ idempotencyKey: "prune-1", ownerSessionId: "ses_p", prompt: "a" });
    bg.finalize({ taskId: done.task.id, status: "completed", text: "pulse:done a", actor: "daemon" });
    const active = bg.spawn({ idempotencyKey: "prune-2", ownerSessionId: "ses_p", prompt: "b" });
    expect(store.pruneBg(1_000 + 31 * 86_400_000, 30 * 86_400_000)).toBe(1);
    expect(store.getBgTask(done.task.id)).toBeNull();
    expect(store.getBgTask(active.task.id)).not.toBeNull();
    expect(store.listBgReports()).toHaveLength(0);
  });
  test("inbox 只返回本人未读，并推进为已读", () => {
    const store = openStore();
    const bg = new BgService({ store, now: () => 1_000, log: silentLog });
    const { task } = bg.spawn({ idempotencyKey: "k3", ownerSessionId: "ses_p", prompt: "do" });
    bg.finalize({ taskId: task.id, status: "completed", text: "[pulse:done] 好了", actor: "daemon" });
    store.updateBgReport(store.getBgReportByTask(task.id)!.id, {
      deliveryState: "accepted",
      acceptedAt: 1_000,
      acceptRef: "msg_1",
    });
    expect(bg.inbox("ses_other")).toHaveLength(0);
    const inbox = bg.inbox("ses_p");
    expect(inbox).toHaveLength(1);
    expect(bg.inbox("ses_p")).toHaveLength(0);
    expect(store.listBgReports()[0]?.deliveryState).toBe("read");
    expect(store.listBgReports()[0]?.readerSessionId).toBe("ses_p");
  });

  test("配额按 owner 小时窗口计算", () => {
    const store = openStore();
    const bg = new BgService({ store, now: () => 1_000, log: silentLog });
    bg.spawn({ idempotencyKey: "q1", ownerSessionId: "ses_p", prompt: "a" });
    bg.spawn({ idempotencyKey: "q2", ownerSessionId: "ses_p", prompt: "b" });
    expect(bg.quotaExceeded("ses_p", 2)).toBe(true);
    expect(bg.quotaExceeded("ses_other", 2)).toBe(false);
  });

  test("seq 单调递增", () => {
    const store = openStore();
    const bg = new BgService({ store, now: () => 1_000, log: silentLog });
    const a = bg.spawn({ idempotencyKey: "s1", ownerSessionId: "ses_p", prompt: "a" });
    const b = bg.spawn({ idempotencyKey: "s2", ownerSessionId: "ses_p", prompt: "b" });
    bg.finalize({ taskId: a.task.id, status: "completed", text: "[pulse:done] a", actor: "daemon" });
    bg.finalize({ taskId: b.task.id, status: "completed", text: "[pulse:done] b", actor: "daemon" });
    const reports = store.listBgReports();
    expect(reports[0]!.seq).toBeLessThan(reports[1]!.seq);
  });

  test("终态+报告+台账同事务落库", () => {
    const store = openStore();
    const bg = new BgService({ store, now: () => 1_000, log: silentLog });
    const { task } = bg.spawn({ idempotencyKey: "j1", ownerSessionId: "ses_p", prompt: "a" });
    bg.finalize({ taskId: task.id, status: "failed", failureClass: "provider", text: "boom", actor: "watchdog" });
    expect(store.getBgReportByTask(task.id)?.failureClass).toBe("provider");
    const checkpoints = store.listBgJournal(task.id).map((row) => row.checkpoint);
    expect(checkpoints).toContain("created");
    expect(checkpoints).toContain("terminal");
  });
});
