import { describe, expect, test } from "bun:test";
import { fetchWithRetry } from "../src/http-retry.ts";

const noSleep = async (): Promise<void> => {};

function flakyFetch(failures: number, error: () => unknown): { impl: typeof fetch; calls: () => number } {
  let calls = 0;
  const impl = (async () => {
    calls += 1;
    if (calls <= failures) throw error();
    return new Response("ok", { status: 200 });
  }) as unknown as typeof fetch;
  return { impl, calls: () => calls };
}

describe("daemon 请求重试", () => {
  test("ECONNRESET 两次后成功", async () => {
    const flaky = flakyFetch(2, () => new Error("ECONNRESET: socket closed"));
    const response = await fetchWithRetry(flaky.impl, "http://daemon/x", {}, { sleep: noSleep });
    expect(response.status).toBe(200);
    expect(flaky.calls()).toBe(3);
  });

  test("ECONNREFUSED 用尽后抛出", async () => {
    const flaky = flakyFetch(3, () => new Error("ECONNREFUSED: Unable to connect"));
    await expect(fetchWithRetry(flaky.impl, "http://daemon/x", {}, { sleep: noSleep })).rejects.toThrow(
      "ECONNREFUSED",
    );
    expect(flaky.calls()).toBe(3);
  });

  test("503 会重试，400 不重试", async () => {
    let calls = 0;
    const impl = (async () => {
      calls += 1;
      if (calls === 1) return new Response("busy", { status: 503 });
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    const ok = await fetchWithRetry(impl, "http://daemon/x", {}, { sleep: noSleep });
    expect(ok.status).toBe(200);
    expect(calls).toBe(2);

    let badCalls = 0;
    const bad = (async () => {
      badCalls += 1;
      return new Response("bad", { status: 400 });
    }) as unknown as typeof fetch;
    const response = await fetchWithRetry(bad, "http://daemon/x", {}, { sleep: noSleep });
    expect(response.status).toBe(400);
    expect(badCalls).toBe(1);
  });

  test("非网络类错误不重试", async () => {
    const flaky = flakyFetch(1, () => new Error("boom"));
    await expect(fetchWithRetry(flaky.impl, "http://daemon/x", {}, { sleep: noSleep })).rejects.toThrow("boom");
    expect(flaky.calls()).toBe(1);
  });
});
