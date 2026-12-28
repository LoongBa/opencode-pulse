import { describe, expect, test } from "bun:test";
import { executeJob } from "../src/engine.ts";
import { shellRunner } from "../src/runners/shell.ts";
import { Store } from "../src/store.ts";
import type { EngineDeps } from "../src/engine.ts";
import type { RunnerKind } from "../src/types.ts";
import { makeDeps, makeJob } from "./helpers.ts";

describe("S6 定时入口环境", () => {
  test("shell 步骤可读到 PULSE_OCCURRENCE_ID 且不等于 jobId", async () => {
    const store = new Store(":memory:");
    const job = makeJob({
      pipeline: [
        {
          id: "env",
          runner: "shell",
          command: `node -p process.env.PULSE_OCCURRENCE_ID`,
          timeoutSec: 20,
        },
      ],
    });
    const runners: Partial<Record<RunnerKind, typeof shellRunner>> = { shell: shellRunner };
    const deps: EngineDeps = makeDeps(store, runners);
    store.upsertJob(job, "spec", null, 0);
    const outcome = await executeJob(job, deps, { scheduledAt: 1_700_000_000_000, triggerKind: "manual" });
    const stdout = outcome.steps[0]?.stdout.trim() ?? "";
    expect(stdout).toBe(`${job.id}:1700000000000`);
    expect(stdout).not.toBe(job.id);
  });
});

