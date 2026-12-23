import { describe, expect, test } from "bun:test";
import {
  buildDshArgv,
  buildOpenCodeArgv,
  createDriverBridge,
  createDshDriver,
  createGenericCliDriver,
  createOpenCodeDriver,
  renderTemplate,
} from "../src/index.ts";
import type { DriverExec, DriverRequest } from "../src/index.ts";

function request(patch: Partial<DriverRequest> = {}): DriverRequest {
  return {
    prompt: "fix tests",
    cwd: "/repo",
    resume: false,
    timeoutSec: 30,
    env: { A: "1" },
    ...patch,
  };
}

function fakeExec(): DriverExec & { calls: Array<{ argv: string[]; stdin: string; cwd: string }> } {
  const calls: Array<{ argv: string[]; stdin: string; cwd: string }> = [];
  const exec = (async (argv, options) => {
    calls.push({ argv, stdin: options.stdin, cwd: options.cwd });
    return { code: 0, stdout: "done\nsession_id: sess-123 input_tokens: 10 output_tokens: 4", stderr: "", timedOut: false };
  }) as DriverExec & { calls: typeof calls };
  exec.calls = calls;
  return exec;
}

describe("v2 Driver 命令拼装（P-01）", () => {
  test("OpenCode 走 stdin，session/model 走参数", async () => {
    const exec = fakeExec();
    const driver = createOpenCodeDriver({ exec });
    const result = await driver.execute(request({ sessionId: "sess-1", model: "fast", resume: true }), new AbortController().signal);
    const call = exec.calls[0]!;
    expect(call.argv).toContain("--session");
    expect(call.argv).toContain("sess-1");
    expect(call.argv).toContain("--model");
    expect(call.argv).not.toContain("fix tests");
    expect(call.stdin).toBe("fix tests");
    expect(call.cwd).toBe("/repo");
    expect(result.output).toContain("done");
    expect(driver.capabilities.supportsNonInteractive).toBe(true);
  });

  test("DSH headless / resume 两种 argv", () => {
    const plain = buildDshArgv(request());
    expect(plain).toContain("--profile");
    expect(plain).toContain("headless");
    expect(plain).not.toContain("--resume");
    const resumed = buildDshArgv(request({ resume: true, sessionId: "sess-9" }));
    expect(resumed).toContain("--resume");
    expect(resumed).toContain("sess-9");
  });

  test("Generic 模板替换与降级标记", async () => {
    expect(renderTemplate(["{bin}", "-p", "{prompt}"], request())).toEqual(["{bin}", "-p", "fix tests"]);
    const exec = fakeExec();
    const driver = createGenericCliDriver({ exec, template: ["claude", "-p", "{prompt}"] });
    const result = await driver.execute(request(), new AbortController().signal);
    expect(exec.calls[0]?.argv).toEqual(["claude", "-p", "fix tests"]);
    expect(result.degraded).toContain("session_reuse");
  });

  test("Bridge：不支持 resume 的能力降级并记录", async () => {
    const logs: string[] = [];
    const exec = fakeExec();
    const driver = createGenericCliDriver({ exec, template: ["cli", "-p", "{prompt}"] });
    const bridge = createDriverBridge({ driver, log: (event) => logs.push(event) });
    const response = await bridge.run({
      prompt: "hi",
      session: "reuse",
      sessionId: "sess-1",
      cwd: "/repo",
      timeoutSec: 10,
      env: {},
      signal: new AbortController().signal,
    });
    expect(response.output).toContain("done");
    expect(logs).toContain("driver.capability_degraded");
    expect(exec.calls[0]?.argv).not.toContain("--resume");
  });

  test("Bridge 透传 cwd/timeout", async () => {
    const exec = fakeExec();
    const driver = createOpenCodeDriver({ exec });
    const bridge = createDriverBridge({ driver });
    await bridge.run({
      prompt: "hi",
      cwd: "/worktree/path",
      timeoutSec: 42,
      env: { X: "y" },
      signal: new AbortController().signal,
    });
    expect(exec.calls[0]?.cwd).toBe("/worktree/path");
  });

  test("非零退出抛出错误", async () => {
    const driver = createDshDriver({
      exec: async () => ({ code: 2, stdout: "", stderr: "boom", timedOut: false }),
    });
    await expect(driver.execute(request(), new AbortController().signal)).rejects.toThrow("boom");
  });
});

describe("v2 OpenCode argv 不含 prompt", () => {
  test("buildOpenCodeArgv 以 - 结尾", () => {
    const argv = buildOpenCodeArgv(request());
    expect(argv[argv.length - 1]).toBe("-");
  });
});
