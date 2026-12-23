import { describe, expect, test } from "bun:test";
import { ExprError, evaluate, evaluateCondition, truthy } from "../src/expr.ts";

const scope = {
  weekday: 3,
  hour: 9,
  env: { CI: "true", BRANCH: "main" },
  git: { branch: "main", dirty: false, headHash: "abc123" },
  kv: { lastCommitHash: "abc123" },
  steps: {
    collect: { exitCode: 0, status: "succeeded", stdout: "异常：3 条", output: "异常：3 条" },
    analyze: { exitCode: 0, status: "succeeded", output: "需要处理" },
    skipped: { exitCode: null, status: "skipped", output: "" },
  },
};

describe("受限表达式", () => {
  test("字面量与比较", () => {
    expect(evaluate("1 == 1", scope)).toBe(true);
    expect(evaluate("'a' != 'b'", scope)).toBe(true);
    expect(evaluate("3 > 2", scope)).toBe(true);
    expect(evaluate("weekday >= 3", scope)).toBe(true);
  });

  test("in 与数组", () => {
    expect(evaluateCondition("weekday in [1,2,3,4,5]", scope)).toBe(true);
    expect(evaluateCondition("weekday in [6,7]", scope)).toBe(false);
  });

  test("路径解析与方法", () => {
    expect(evaluateCondition("steps.collect.exitCode == 0", scope)).toBe(true);
    expect(evaluateCondition("steps.analyze.output.contains('处理')", scope)).toBe(true);
    expect(evaluateCondition("env.CI == 'true' and git.branch == 'main'", scope)).toBe(true);
    expect(evaluateCondition("kv.lastCommitHash == git.headHash", scope)).toBe(true);
    expect(evaluateCondition("git.dirty", scope)).toBe(false);
  });

  test("逻辑运算与短路", () => {
    expect(evaluateCondition("not git.dirty", scope)).toBe(true);
    expect(evaluateCondition("git.dirty or weekday == 3", scope)).toBe(true);
    expect(evaluateCondition("weekday == 3 and hour == 9", scope)).toBe(true);
    expect(evaluateCondition("false and missing.path.deep", scope)).toBe(false);
  });

  test("跳过步骤的空输出安全", () => {
    expect(evaluateCondition("steps.skipped.exitCode == null", scope)).toBe(true);
    expect(evaluateCondition("steps.skipped.output == ''", scope)).toBe(true);
  });

  test("非法表达式明确报错", () => {
    expect(() => evaluate("weekday ==", scope)).toThrow(ExprError);
    expect(() => evaluate("a.b(", scope)).toThrow(ExprError);
    expect(() => evaluate("1 + 1", scope)).toThrow(ExprError);
    expect(() => evaluate("unknown.method2()", scope)).toThrow(ExprError);
  });

  test("truthy 语义", () => {
    expect(truthy("")).toBe(false);
    expect(truthy(0)).toBe(false);
    expect(truthy(null)).toBe(false);
    expect(truthy([])).toBe(false);
    expect(truthy("x")).toBe(true);
  });
});
