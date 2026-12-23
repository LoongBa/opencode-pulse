import { describe, expect, test } from "bun:test";
import { finalizeWorktree, type WorktreeExec } from "../src/worktree.ts";
import { validateJob } from "../src/spec.ts";

function fakeExec(behavior: {
  status?: string;
  listOutput?: string;
  failOn?: string;
  mergeOutput?: string;
}): WorktreeExec & { calls: string[][] } {
  const calls: string[][] = [];
  const exec = ((argv: string[]) => {
    calls.push(argv);
    const joined = argv.join(" ");
    if (behavior.failOn && joined.includes(behavior.failOn)) return { ok: false, stdout: "", stderr: "missing gh" };
    if (joined.startsWith("git status")) return { ok: true, stdout: behavior.status ?? "", stderr: "" };
    if (joined.startsWith("gh pr list")) return { ok: true, stdout: behavior.listOutput ?? "[]", stderr: "" };
    if (joined.startsWith("gh pr create")) return { ok: true, stdout: "https://github.com/o/r/pull/7\n", stderr: "" };
    if (joined.startsWith("gh pr merge")) return { ok: true, stdout: behavior.mergeOutput ?? "", stderr: "" };
    return { ok: true, stdout: "", stderr: "" };
  }) as unknown as WorktreeExec & { calls: string[][] };
  exec.calls = calls;
  return exec;
}

const info = { repoRoot: "/repo", path: "/repo/.pulse/worktrees/wt", branch: "pulse/job-1" };

describe("v2 worktree PR/merge（P-03/P-04）", () => {
  test("pr：先 commit 再 push，无已有 PR 时创建", () => {
    const exec = fakeExec({ status: " M file.ts" });
    const result = finalizeWorktree(info, "pr", { message: "m", exec });
    const joined = exec.calls.map((argv) => argv.join(" "));
    expect(joined.some((cmd) => cmd.startsWith("git add -A"))).toBe(true);
    expect(joined.some((cmd) => cmd.startsWith("git commit"))).toBe(true);
    expect(joined.some((cmd) => cmd.startsWith("git push -u origin"))).toBe(true);
    expect(joined.some((cmd) => cmd.startsWith("gh pr create"))).toBe(true);
    expect(result.prUrl).toBe("https://github.com/o/r/pull/7");
  });

  test("同分支已有 PR 不再创建（R4 幂等）", () => {
    const exec = fakeExec({ status: "", listOutput: '[{"number":9,"state":"OPEN"}]' });
    const result = finalizeWorktree(info, "pr", { message: "m", exec });
    expect(exec.calls.some((argv) => argv.join(" ").startsWith("gh pr create"))).toBe(false);
    expect(result.prUrl).toContain("existing-pr#9");
    expect(exec.calls.some((argv) => argv.join(" ").startsWith("git commit"))).toBe(false);
  });

  test("merge：追加 squash merge；已合并视为 noop", () => {
    const exec = fakeExec({ status: "", listOutput: '[{"number":9,"state":"OPEN"}]', mergeOutput: "already merged" });
    const result = finalizeWorktree(info, "merge", { message: "m", exec });
    expect(exec.calls.some((argv) => argv.join(" ").startsWith("gh pr merge"))).toBe(true);
    expect(result.action).toBe("merge");
  });

  test("gh 缺失：抛错且不删 worktree", () => {
    const exec = fakeExec({ status: "", failOn: "gh pr list" });
    expect(() => finalizeWorktree(info, "pr", { message: "m", exec })).toThrow(/gh pr list/);
  });

  test("discard：不推送", () => {
    const exec = fakeExec({});
    const result = finalizeWorktree(info, "discard", { message: "m", exec });
    expect(result.action).toBe("discard");
    expect(exec.calls.some((argv) => argv.join(" ").startsWith("git push"))).toBe(false);
    expect(exec.calls.some((argv) => argv.join(" ").startsWith("gh "))).toBe(false);
  });
});

describe("v2 规格：pr/merge 需 worktree，mcp 事件可用", () => {
  test("onPass=pr 无 worktree 被拒；有 worktree 接受", () => {
    const base = {
      specVersion: 1,
      id: "job-pr",
      name: "pr",
      trigger: { kind: "manual", catchUp: false, overlap: "skip" },
      pipeline: [{ id: "a", runner: "builtin", command: "echo a", timeoutSec: 5 }],
      guard: { maxConsecutiveFailures: 3, onPass: "pr" },
      delivery: { silentOnNoop: true, channels: ["session_only"] },
      retention: { history: "30d", artifacts: "7d" },
    };
    expect(validateJob(base).ok).toBe(false);
    expect(validateJob({ ...base, workspace: "worktree" }).ok).toBe(true);
  });

  test("event.type=mcp 被接受", () => {
    const result = validateJob({
      specVersion: 1,
      id: "job-mcp",
      name: "mcp",
      trigger: { kind: "event", event: { type: "mcp" }, catchUp: false, overlap: "skip" },
      pipeline: [{ id: "a", runner: "builtin", command: "echo a", timeoutSec: 5 }],
      guard: { maxConsecutiveFailures: 3 },
      delivery: { silentOnNoop: true, channels: ["session_only"] },
      retention: { history: "30d", artifacts: "7d" },
    });
    expect(result.ok).toBe(true);
    expect(result.job?.trigger.event?.type).toBe("mcp");
  });
});
