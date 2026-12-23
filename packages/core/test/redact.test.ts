import { describe, expect, test } from "bun:test";
import { fingerprint, normalizeForFingerprint, tailText } from "../src/fingerprint.ts";
import { redact, redactDeep, redactKnown } from "../src/redact.ts";

describe("错误指纹", () => {
  test("时间戳/地址/行号抖动归一", () => {
    const a = "2026-12-23T09:00:00Z TypeError at src/a.ts:42:7 pid 0x7ffd1234 took 120ms";
    const b = "2026-12-23T10:31:12Z TypeError at src/a.ts:87:3 pid 0x7ffe9876 took 98ms";
    expect(normalizeForFingerprint(a)).toBe(normalizeForFingerprint(b));
    expect(fingerprint(a)).toBe(fingerprint(b));
  });

  test("不同错误得到不同指纹", () => {
    expect(fingerprint("TypeError: x is not a function")).not.toBe(fingerprint("SyntaxError: unexpected token"));
  });

  test("tailText 截取尾部", () => {
    expect(tailText("a\nb\nc\nd", 2)).toBe("c\nd");
    expect(tailText("a", 5)).toBe("a");
  });
});

describe("脱敏", () => {
  test("键值型凭据", () => {
    const text = "token=abc12345 secret: hunter2 password = p@ssw0rd";
    const masked = redact(text);
    expect(masked).not.toContain("abc12345");
    expect(masked).not.toContain("hunter2");
    expect(masked).not.toContain("p@ssw0rd");
    expect(masked).toContain("***");
  });

  test("常见 token 形态与 URL 凭据", () => {
    expect(redact("ghp_1234567890abcdefghij")).toBe("***");
    expect(redact("sk-abcdefghijklmnop")).toBe("***");
    expect(redact("Authorization: Bearer abcdefghijklmn")).toContain("***");
    expect(redact("https://user:pw123456@example.com/hook")).toBe("https://user:***@example.com/hook");
  });

  test("已知 secret 与嵌套对象", () => {
    expect(redactKnown("echo topsecretvalue", ["topsecretvalue"])).toContain("***");
    const nested = redactDeep({ a: "topsecretvalue", b: ["topsecretvalue", 1] }, ["topsecretvalue"]);
    expect(JSON.stringify(nested)).not.toContain("topsecretvalue");
  });
});
