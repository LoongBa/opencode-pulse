import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { createPulseRuntime, parseLoopInvocation, registerPulsePlugin } from "../src/index.ts";
import type { OcCommandDefinition, OcPluginApi, OcToolDefinition } from "../src/index.ts";
import { tempDir } from "../../core/test/helpers.ts";

const homes: string[] = [];

function tempHome(): string {
  const dir = tempDir("pulse-home-");
  homes.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of homes.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      void 0;
    }
  }
});

describe("loop 语法解析", () => {
  test("完整参数", () => {
    const parsed = parseLoopInvocation('3m --verify "pnpm test" --max 8 --session sess-1 修复剩余报错');
    expect(parsed.intervalSec).toBe(180);
    expect(parsed.verifyCommand).toBe("pnpm test");
    expect(parsed.maxIterations).toBe(8);
    expect(parsed.sessionId).toBe("sess-1");
    expect(parsed.prompt).toBe("修复剩余报错");
  });

  test("带前缀 /loop 也能解析", () => {
    const parsed = parseLoopInvocation("/loop 30s 巡检健康接口");
    expect(parsed.intervalSec).toBe(30);
    expect(parsed.prompt).toBe("巡检健康接口");
  });

  test("缺参数报错", () => {
    expect(() => parseLoopInvocation("--max 3 只有描述")).toThrow("缺少间隔");
    expect(() => parseLoopInvocation("3m")).toThrow("缺少任务描述");
  });
});

describe("OC 薄壳注册", () => {
  test("命令与工具注册齐全", async () => {
    const commands: OcCommandDefinition[] = [];
    const tools: OcToolDefinition[] = [];
    const api: OcPluginApi = {
      command: (definition) => commands.push(definition),
      tool: (definition) => tools.push(definition),
    };
    const runtime = createPulseRuntime({ home: tempHome(), log: () => {} });
    registerPulsePlugin(api, runtime);
    expect(commands.map((item) => item.name)).toEqual(["loop", "pulse"]);
    expect(tools.map((item) => item.name)).toEqual([
      "pulse_create",
      "pulse_list",
      "pulse_control",
      "pulse_logs",
      "pulse_doctor",
    ]);
    const loop = commands.find((item) => item.name === "loop");
    const message = await loop!.handler('2m --verify "echo ok" --max 3 修复类型错误', { sessionId: "s-1" });
    expect(message).toContain("已创建");
    const list = await commands.find((item) => item.name === "pulse")!.handler("status", {});
    expect(list).toContain("interval");
    runtime.store.close();
  });

  test("工具创建任务并校验", async () => {
    const commands: OcCommandDefinition[] = [];
    const tools: OcToolDefinition[] = [];
    const api: OcPluginApi = {
      command: (definition) => commands.push(definition),
      tool: (definition) => tools.push(definition),
    };
    const runtime = createPulseRuntime({ home: tempHome(), log: () => {} });
    registerPulsePlugin(api, runtime);
    const create = tools.find((item) => item.name === "pulse_create")!;
    const result = (await create.handler(
      { id: "daily-report", prompt: "汇总昨日提交", kind: "cron", cron: "0 8 * * *" },
      {},
    )) as { ok: boolean };
    expect(result.ok).toBe(true);
    const bad = (await create.handler({ id: "Bad_ID", prompt: "x" }, {})) as { ok: boolean; errors: string[] };
    expect(bad.ok).toBe(false);
    expect(bad.errors.length).toBeGreaterThan(0);
    runtime.store.close();
  });
});
