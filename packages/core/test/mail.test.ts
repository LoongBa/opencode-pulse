import { describe, expect, test } from "bun:test";
import {
  MAIL_BODY_MAX,
  mailSummary,
  normalizeMailFrom,
  parseMailTarget,
  renderMailBody,
  renderMailNotice,
  renderMailOneLine,
} from "../src/mail.ts";
import type { AppMail } from "../src/types.ts";

describe("mail 目标解析", () => {
  test("应用名与 oc 会话", () => {
    expect(parseMailTarget("deveco")).toEqual({ kind: "app", value: "deveco" });
    expect(parseMailTarget(" oc:ses_abc123 ")).toEqual({ kind: "session", value: "ses_abc123" });
  });

  test("非法目标拒绝", () => {
    expect(parseMailTarget("")).toBeNull();
    expect(parseMailTarget("Deveco")).toBeNull();
    expect(parseMailTarget("oc:")).toBeNull();
    expect(parseMailTarget("oc:ses_")).toBeNull();
    expect(parseMailTarget("a/b")).toBeNull();
  });
});

describe("mail 正文与摘要", () => {
  test("正文脱敏并截断", () => {
    const long = "x".repeat(MAIL_BODY_MAX + 50);
    const body = renderMailBody(long);
    expect(body.length).toBe(MAIL_BODY_MAX);
    expect(body.endsWith("…")).toBe(true);
    expect(renderMailBody("token=supersecretvalue", ["supersecretvalue"])).not.toContain("supersecretvalue");
    expect(renderMailBody("   ")).toBe("");
  });

  test("摘要单行且限长", () => {
    expect(mailSummary("a\n\nb   c")).toBe("a b c");
    expect(mailSummary("y".repeat(400)).length).toBe(160);
  });

  test("from 归一化", () => {
    expect(normalizeMailFrom("OC")).toBe("oc");
    expect(normalizeMailFrom(null)).toBe("unknown");
    expect(normalizeMailFrom("bad name!")).toBe("badname");
  });
});

describe("mail 渲染", () => {
  const mail: AppMail = {
    id: "bgm_1",
    fromApp: "oc",
    toApp: "deveco",
    targetKind: "app",
    targetRef: "deveco",
    body: "hello\nthere",
    createdAt: 0,
    notifiedAt: null,
    readAt: null,
    expiresAt: null,
  };

  test("单行渲染带 id 与来源", () => {
    const line = renderMailOneLine(mail);
    expect(line).toContain("[mail bgm_1]");
    expect(line).toContain("oc->deveco");
    expect(line).toContain("hello there");
  });

  test("桌面通知标题带来源", () => {
    const notice = renderMailNotice("oc", "hello");
    expect(notice.title).toContain("oc");
    expect(notice.message).toBe("hello");
  });
});
