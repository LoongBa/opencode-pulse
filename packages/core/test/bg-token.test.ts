import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  BG_PAYLOAD_KEEP_PER_TASK,
  extractDiffBlocks,
  renderBgDigest,
  BG_SUMMARY_FAIL_MAX,
  BG_SUMMARY_MAX,
  BgService,
  extractErrorExcerpt,
  listPayloadSections,
  renderBgResult,
  slicePayloadEdges,
  slicePayloadSection,
} from "../src/bg.ts";
import { Store } from "../src/store.ts";
import { silentLog, tempDir } from "./helpers.ts";

const dirs: string[] = [];

function openStore(now = () => 1_000): Store {
  const dir = tempDir("pulse-bg-token-");
  dirs.push(dir);
  return new Store(join(dir, "pulse.db"), { now });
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

const SAMPLE = [
  "# 结论",
  "构建通过，产物已生成。",
  "",
  "## 改动",
  "- packages/core/src/bg.ts",
  "- packages/daemon/src/mail.ts",
  "",
  "## 验证",
  "bun test 全绿。",
].join("\n");

describe("A1/A2 注入面瘦身", () => {
  test("renderBgResult 不再带 hint 行", () => {
    const bg = new BgService({ store: openStore(), now: () => 1_000, log: silentLog });
    const { task } = bg.spawn({ idempotencyKey: "a1", ownerSessionId: "ses_p", prompt: "do" });
    const report = bg.finalize({ taskId: task.id, status: "completed", text: "[pulse:done] 做完了", actor: "test" })!;
    const rendered = renderBgResult(report);
    expect(rendered.includes("hint:")).toBe(false);
    expect(rendered).toContain("status=completed");
  });

  test("成功摘要限 120 字，失败放宽到 300 且带 error 摘录", () => {
    const store = openStore();
    const bg = new BgService({ store, now: () => 1_000, log: silentLog });
    const longSummary = "成".repeat(400);

    const ok = bg.spawn({ idempotencyKey: "a2-ok", ownerSessionId: "ses_p", prompt: "do" });
    const okReport = bg.finalize({ taskId: ok.task.id, status: "completed", summary: longSummary, actor: "test" })!;
    expect(okReport.summary.length).toBe(BG_SUMMARY_MAX);

    const bad = bg.spawn({ idempotencyKey: "a2-bad", ownerSessionId: "ses_p", prompt: "do" });
    const badReport = bg.finalize({
      taskId: bad.task.id,
      status: "failed",
      failureClass: "exit-code",
      text: "步骤 2 执行失败\nError: ENOENT no such file bun.lock",
      actor: "test",
    })!;
    expect(badReport.summary.length).toBeLessThanOrEqual(BG_SUMMARY_FAIL_MAX);
    expect(badReport.summary).toContain("ENOENT");
    expect(badReport.failureClass).toBe("exit-code");
  });

  test("error 摘录优先强错误行，代码块内忽略", () => {
    expect(extractErrorExcerpt("开始干活\n正常输出\n错误：权限不足\n")).toBe("错误：权限不足");
    expect(extractErrorExcerpt("开始干活\n步骤执行失败\nError: ENOENT no such file")).toBe("Error: ENOENT no such file");
    expect(extractErrorExcerpt("```\nError: 在代码块里忽略\n```\n正常结束\n")).toBeNull();
    expect(extractErrorExcerpt("FAILED test_filter_by_status\nError: expect(received).toBe")).toBe(
      "FAILED test_filter_by_status ; Error: expect(received).toBe",
    );
  });
});

describe("A3/A4 结果体模式", () => {
  test("pointer 模式只注入 taskId/payloadId/status", () => {
    const bg = new BgService({ store: openStore(), now: () => 1_000, log: silentLog });
    const { task } = bg.spawn({ idempotencyKey: "a4", ownerSessionId: "ses_p", prompt: "do", resultMode: "pointer" });
    const report = bg.finalize({ taskId: task.id, status: "completed", text: "[pulse:done] 完成", actor: "test" })!;
    const pointer = renderBgResult(report, "pointer");
    expect(pointer).toContain(`task=${task.id}`);
    expect(pointer).toContain(`payload: ${report.payloadId}`);
    expect(pointer).not.toContain("summary:");
    expect(pointer.length).toBeLessThan(renderBgResult(report, "summary").length);
  });

  test("digest 每条都带 taskId 与 payloadId", () => {
    const bg = new BgService({ store: openStore(), now: () => 1_000, log: silentLog });
    const first = bg.spawn({ idempotencyKey: "d1", ownerSessionId: "ses_p", prompt: "do" });
    const second = bg.spawn({ idempotencyKey: "d2", ownerSessionId: "ses_p", prompt: "do2" });
    const r1 = bg.finalize({ taskId: first.task.id, status: "completed", text: "[pulse:done] 甲", actor: "test" })!;
    const r2 = bg.finalize({ taskId: second.task.id, status: "failed", text: "Error: 乙失败", actor: "test" })!;
    const digest = renderBgDigest([r1, r2]);
    expect(digest).toContain("[bg-digest] 2 条");
    expect(digest).toContain(first.task.id);
    expect(digest).toContain(second.task.id);
    expect(digest).toContain(r1.payloadId!);
    expect(digest).toContain(r2.payloadId!);
  });

  test("threadId 默认为自身，传入则同链共享", () => {
    const bg = new BgService({ store: openStore(), now: () => 1_000, log: silentLog });
    const root = bg.spawn({ idempotencyKey: "t1", ownerSessionId: "ses_p", prompt: "do" });
    expect(root.task.threadId).toBe(root.task.id);
    const child = bg.spawn({ idempotencyKey: "t2", ownerSessionId: "ses_p", prompt: "do2", threadId: root.task.id });
    expect(child.task.threadId).toBe(root.task.id);
  });
});

describe("B4 服务端动作", () => {
  test("抽取 diff 块", () => {
    const text = ["说明", "```diff", "diff --git a/x b/x", "--- a/x", "+++ b/x", "@@ -1 +1 @@", "-a", "+b", "```"].join("\n");
    const diff = extractDiffBlocks(text);
    expect(diff).toContain("diff --git a/x b/x");
    expect(diff.includes("说明")).toBe(false);
    expect(extractDiffBlocks("没有 diff")).toBe("");
  });
});

describe("B1/B3 读取面切片", () => {
  test("列出小节并按标题切片", () => {
    const sections = listPayloadSections(SAMPLE);
    expect(sections.map((item) => item.name)).toEqual(["结论", "改动", "验证"]);
    const hit = slicePayloadSection(SAMPLE, "验证")!;
    expect(hit.matched).toBe(true);
    expect(hit.body).toContain("bun test 全绿");
    expect(hit.body.includes("## 改动")).toBe(false);
    expect(slicePayloadSection(SAMPLE, "验证", 5)!.body.length).toBe(5);
    expect(slicePayloadSection(SAMPLE, "不存在")).toBeNull();
  });

  test("head/tail 取行", () => {
    const head = slicePayloadEdges(SAMPLE, "head", 2);
    expect(head.body).toBe("# 结论\n构建通过，产物已生成。");
    expect(head.truncated).toBe(true);
    const tail = slicePayloadEdges(SAMPLE, "tail", 2);
    expect(tail.body).toContain("bun test 全绿。");
    expect(tail.body.includes("# 结论")).toBe(false);
  });
});

describe("payload 治理", () => {
  test("入库脱敏、按任务保留最新 5 条并落 journal", () => {
    const store = openStore();
    const bg = new BgService({ store, now: () => 1_000, log: silentLog, secrets: ["supersecretvalue"] });
    const { task } = bg.spawn({ idempotencyKey: "gov", ownerSessionId: "ses_p", prompt: "do" });
    bg.attachChild(task.id, "ses_c");
    const ids: string[] = [];
    for (let i = 0; i < BG_PAYLOAD_KEEP_PER_TASK + 3; i++) {
      const report = bg.finalize({
        taskId: task.id,
        status: "failed",
        failureClass: "retry",
        text: `第 ${i} 批 token=supersecretvalue`,
        actor: "test",
      });
      if (report?.payloadId) ids.push(report.payloadId);
    }
    const kept = store.listBgPayloads(task.id, 50);
    expect(kept.length).toBe(BG_PAYLOAD_KEEP_PER_TASK);
    expect(kept.some((item) => item.id === ids[0]!)).toBe(false);
    const journals = store.listBgJournal(task.id).filter((entry) => entry.checkpoint === "payload");
    expect(journals.length).toBeGreaterThan(0);
    const surviving = store.getBgPayload(kept[0]!.id)!;
    expect(surviving.body.includes("supersecretvalue")).toBe(false);
  });

  test("全局字节上限淘汰最旧", () => {
    const store = openStore();
    store.insertBgPayload({
      id: "bgp_a",
      taskId: "bg_x",
      sourceSessionId: null,
      messageId: null,
      body: "a".repeat(100),
      sha256: "h1",
      createdAt: 1_000,
      expiresAt: null,
    });
    store.insertBgPayload({
      id: "bgp_b",
      taskId: "bg_y",
      sourceSessionId: null,
      messageId: null,
      body: "b".repeat(100),
      sha256: "h2",
      createdAt: 2_000,
      expiresAt: null,
    });
    const removed = store.enforceBgPayloadByteCap(150);
    expect(removed).toBe(1);
    expect(store.getBgPayload("bgp_a")).toBeNull();
    expect(store.getBgPayload("bgp_b")).not.toBeNull();
  });
});
