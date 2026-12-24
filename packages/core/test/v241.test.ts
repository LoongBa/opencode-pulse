import { describe, expect, test } from "bun:test";
import { Store } from "../src/store.ts";
import { executeJob } from "../src/engine.ts";
import { builtinRunner } from "../src/runners/builtin.ts";
import { makeDeps, makeJob } from "./helpers.ts";

describe("v2.4.1 门禁原因区分", () => {
  test("gate 已执行且失败 → gate_failed（不是 gate_not_evaluated）", async () => {
    const store = new Store(":memory:");
    const job = makeJob({
      pipeline: [
        { id: "fix", runner: "builtin", command: "echo ok", timeoutSec: 5 },
        { id: "verify", runner: "builtin", command: "fail still-broken", dependsOn: ["fix"], gate: true, timeoutSec: 5 },
      ],
    });
    const deps = makeDeps(store, { builtin: builtinRunner });
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, deps, { scheduledAt: 1000 });
    expect(outcome.status).toBe("failed");
    expect(outcome.skippedReason).toBe("gate_failed");
    expect(outcome.failureClass).toBe("gate");
    store.close();
  });

  test("gate 被 when 跳过 → gate_not_evaluated", async () => {
    const store = new Store(":memory:");
    const job = makeJob({
      pipeline: [
        { id: "fix", runner: "builtin", command: "echo ok", timeoutSec: 5 },
        { id: "verify", runner: "builtin", command: "echo v", gate: true, when: "false", timeoutSec: 5 },
      ],
    });
    const deps = makeDeps(store, { builtin: builtinRunner });
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, deps, { scheduledAt: 1000 });
    expect(outcome.skippedReason).toBe("gate_not_evaluated");
    store.close();
  });

  test("gate 失败但 onFail=continue 仍判 failed（不伪造成功）", async () => {
    const store = new Store(":memory:");
    const job = makeJob({
      pipeline: [
        {
          id: "verify",
          runner: "builtin",
          command: "fail tolerated",
          gate: true,
          retry: { max: 0, backoff: "fixed", onFail: "continue" },
          timeoutSec: 5,
        },
        { id: "after", runner: "builtin", command: "echo after", timeoutSec: 5 },
      ],
    });
    const deps = makeDeps(store, { builtin: builtinRunner });
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, deps, { scheduledAt: 1000 });
    expect(outcome.status).toBe("failed");
    expect(outcome.skippedReason).toBe("gate_failed");
    store.close();
  });
});
