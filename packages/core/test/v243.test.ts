import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { Store } from "../src/store.ts";
import { pruneMissingJobs, syncExposures } from "../src/reconcile.ts";
import { validateJob, saveJobFile } from "../src/spec.ts";
import { tempDir } from "./helpers.ts";

describe("v2.4.3 maintenance 对账顺序", () => {
  test("删除 YAML 后先清 job 行，再清 exposure", () => {
    const store = new Store(":memory:");
    const dir = tempDir("pulse-maint-");
    const result = validateJob({
      specVersion: 1,
      id: "maint-job",
      name: "maint-job",
      a2a: true,
      a2aCallers: ["agent-a"],
      grants: { shell: [{ command: "echo *" }] },
      trigger: { kind: "manual", catchUp: false, overlap: "skip" },
      pipeline: [{ id: "run", runner: "builtin", command: "echo ok", timeoutSec: 5 }],
      guard: { maxConsecutiveFailures: 3 },
      delivery: { silentOnNoop: true, channels: ["session_only"] },
      retention: { history: "30d", artifacts: "7d" },
    });
    expect(result.ok).toBe(true);
    const path = saveJobFile(dir, result.job!);
    store.upsertJob({ ...result.job!, sourcePath: path }, "spec", null, 0);
    syncExposures(store, [result.job!], 1000);
    const exposures = store.listExposures();
    expect(exposures.length).toBe(1);
    expect(exposures[0]?.allowedCallers).toEqual(["agent-a"]);

    rmSync(path);
    pruneMissingJobs(store, [dir], () => {});
    expect(store.getJobRow("maint-job")).toBeNull();
    syncExposures(store, [], 2000);
    expect(store.listExposures().length).toBe(0);
    store.close();
  });
});
