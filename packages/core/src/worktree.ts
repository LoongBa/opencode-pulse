import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface WorktreeInfo {
  repoRoot: string;
  path: string;
  branch: string;
}

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const proc = Bun.spawnSync({ cmd: ["git", ...args], cwd, stdout: "pipe", stderr: "pipe" });
  return {
    ok: proc.exitCode === 0,
    stdout: proc.stdout.toString().trim(),
    stderr: proc.stderr.toString().trim(),
  };
}

export function resolveRepoRoot(workdir: string): string | null {
  const result = runGit(workdir, ["rev-parse", "--show-toplevel"]);
  return result.ok ? result.stdout : null;
}

export function createWorktree(workdir: string, jobId: string, now: number, stampOverride?: string): WorktreeInfo {
  const repoRoot = resolveRepoRoot(workdir);
  if (!repoRoot) throw new Error("当前目录不是 git 仓库，无法创建 worktree");
  const stamp = stampOverride ?? new Date(now).toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const branch = `pulse/${jobId}-${stamp}`;
  const path = join(repoRoot, ".pulse", "worktrees", `${jobId}-${stamp}`);
  mkdirSync(join(repoRoot, ".pulse", "worktrees"), { recursive: true });
  if (existsSync(path)) return { repoRoot, path, branch };
  const exists = runGit(repoRoot, ["rev-parse", "--verify", `refs/heads/${branch}`]);
  const added = exists.ok
    ? runGit(repoRoot, ["worktree", "add", path, branch])
    : runGit(repoRoot, ["worktree", "add", "-b", branch, path, "HEAD"]);
  if (!added.ok) throw new Error(`创建 worktree 失败：${added.stderr || added.stdout}`);
  return { repoRoot, path, branch };
}

export interface WorktreeExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export type WorktreeExec = (argv: string[], cwd: string) => WorktreeExecResult;

const defaultWorktreeExec: WorktreeExec = (argv, cwd) => {
  const proc = Bun.spawnSync({ cmd: argv, cwd, stdout: "pipe", stderr: "pipe" });
  return { ok: proc.exitCode === 0, stdout: proc.stdout.toString().trim(), stderr: proc.stderr.toString().trim() };
};

export interface FinalizeResult {
  action: "keep" | "discard" | "pr" | "merge";
  branch: string;
  path: string;
  prUrl?: string;
  note?: string;
}

export function finalizeWorktree(
  info: WorktreeInfo,
  action: "keep" | "discard" | "pr" | "merge",
  options: { message: string; exec?: WorktreeExec; warn?: (message: string, detail?: Record<string, unknown>) => void },
): FinalizeResult {
  const exec = options.exec ?? defaultWorktreeExec;
  if (action === "discard") {
    if (options.exec) {
      exec(["git", "worktree", "remove", "--force", info.path], info.repoRoot);
      exec(["git", "branch", "-D", info.branch], info.repoRoot);
    } else {
      removeWorktree(info, true);
    }
    return { action, branch: info.branch, path: info.path };
  }
  if (action === "keep") {
    return { action, branch: info.branch, path: info.path };
  }
  const status = exec(["git", "status", "--porcelain"], info.path);
  if (!status.ok) throw new Error(`git status 失败：${status.stderr}`);
  if (status.stdout !== "") {
    const add = exec(["git", "add", "-A"], info.path);
    if (!add.ok) throw new Error(`git add 失败：${add.stderr}`);
    const commit = exec(["git", "commit", "-m", options.message], info.path);
    if (!commit.ok) throw new Error(`git commit 失败：${commit.stderr}`);
  }
  const push = exec(["git", "push", "-u", "origin", info.branch], info.path);
  if (!push.ok) throw new Error(`git push 失败：${push.stderr}`);
  const listing = exec(["gh", "pr", "list", "--head", info.branch, "--json", "number,state"], info.path);
  if (!listing.ok) throw new Error(`gh pr list 失败（是否缺少 gh？）：${listing.stderr}`);
  let prUrl: string | undefined;
  const existing = JSON.parse(listing.stdout || "[]") as Array<{ number: number; state: string }>;
  if (existing.length === 0) {
    const created = exec(["gh", "pr", "create", "--fill", "--head", info.branch], info.path);
    if (!created.ok) throw new Error(`gh pr create 失败：${created.stderr}`);
    const match = /https:\/\/\S+\/pull\/\d+/.exec(created.stdout);
    prUrl = match ? match[0] : undefined;
  } else {
    prUrl = `existing-pr#${existing[0]?.number ?? ""}`;
  }
  if (action === "merge") {
    const merged = exec(["gh", "pr", "merge", info.branch, "--squash", "--delete-branch"], info.path);
    if (!merged.ok && !/already merged|no pull requests/i.test(merged.stderr + merged.stdout)) {
      throw new Error(`gh pr merge 失败：${merged.stderr}`);
    }
  }
  return { action, branch: info.branch, path: info.path, prUrl };
}

export function removeWorktree(info: WorktreeInfo, deleteBranch: boolean): void {
  runGit(info.repoRoot, ["worktree", "remove", "--force", info.path]);
  if (existsSync(info.path)) rmSync(info.path, { recursive: true, force: true });
  if (deleteBranch) runGit(info.repoRoot, ["branch", "-D", info.branch]);
}

export function writeWorktreeKeepNote(info: WorktreeInfo, note: string): string {
  const target = join(info.path, ".pulse-keep.md");
  writeFileSync(target, note, { encoding: "utf8" });
  return target;
}

export function writeKeepNote(repoRoot: string, name: string, note: string): string {
  const dir = join(repoRoot, ".pulse", "keep");
  mkdirSync(dir, { recursive: true });
  const target = join(dir, `${name}.md`);
  writeFileSync(target, note, { encoding: "utf8" });
  return target;
}
export interface KeepNote {
  name: string;
  path: string;
  branch: string;
  createdAt: number;
  runId?: string;
  status?: string;
}

export function writeKeepNoteJson(repoRoot: string, note: KeepNote): string {
  const dir = join(repoRoot, ".pulse", "keep");
  mkdirSync(dir, { recursive: true });
  const target = join(dir, `${note.name}.json`);
  writeFileSync(target, JSON.stringify(note, null, 2), { encoding: "utf8" });
  return target;
}

export interface PruneKeptResult {
  removed: number;
  failed: number;
}

export function pruneKept(
  repoRoot: string,
  now: number,
  retentionMs: number,
  warn?: (message: string, detail?: Record<string, unknown>) => void,
): PruneKeptResult {
  const dir = join(repoRoot, ".pulse", "keep");
  if (!existsSync(dir)) return { removed: 0, failed: 0 };
  let removed = 0;
  let failed = 0;
  let entries: string[];
  try {
    entries = require("node:fs").readdirSync(dir) as string[];
  } catch {
    return { removed: 0, failed: 0 };
  }
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const notePath = join(dir, entry);
    let note: KeepNote;
    try {
      note = JSON.parse(readFileSync(notePath, "utf8")) as KeepNote;
    } catch (error) {
      failed += 1;
      warn?.("keep note 解析失败", { notePath, error: (error as Error).message });
      continue;
    }
    if (!Number.isFinite(note.createdAt) || now - note.createdAt <= retentionMs) continue;
    const prune = runGit(repoRoot, ["worktree", "prune"]);
    if (!prune.ok) warn?.("git worktree prune 失败", { error: prune.stderr || prune.stdout });
    const removal = runGit(repoRoot, ["worktree", "remove", "--force", note.path]);
    const stillExists = existsSync(note.path);
    if (!removal.ok && stillExists) {
      failed += 1;
      runGit(repoRoot, ["worktree", "prune"]);
      warn?.("keep worktree 回收失败，已保留 note 待重试", {
        path: note.path,
        branch: note.branch,
        error: removal.stderr || removal.stdout,
      });
      continue;
    }
    if (stillExists) rmSync(note.path, { recursive: true, force: true });
    const branchRemoval = runGit(repoRoot, ["branch", "-D", note.branch]);
    if (!branchRemoval.ok) {
      warn?.("keep worktree 分支删除失败", { branch: note.branch, error: branchRemoval.stderr || branchRemoval.stdout });
    }
    rmSync(notePath, { force: true });
    removed += 1;
  }
  return { removed, failed };
}
