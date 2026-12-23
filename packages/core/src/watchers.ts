import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface FsWatcherHandle {
  close: () => void;
  degraded: boolean;
}

export function globToRegExp(pattern: string): RegExp {
  let source = "";
  let i = 0;
  while (i < pattern.length) {
    if (pattern.startsWith("**/", i)) {
      source += "(?:.*/)?";
      i += 3;
      continue;
    }
    if (pattern.startsWith("**", i)) {
      source += ".*";
      i += 2;
      continue;
    }
    const char = pattern[i] ?? "";
    if (char === "*") {
      source += "[^/]*";
      i += 1;
      continue;
    }
    if (char === "?") {
      source += ".";
      i += 1;
      continue;
    }
    source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    i += 1;
  }
  return new RegExp(`^${source}$`);
}

export function startFsWatcher(
  root: string,
  pattern: string,
  onChange: (path: string) => void,
  debounceMs = 2000,
  onWarn?: (message: string) => void,
): FsWatcherHandle {
  const matcher = globToRegExp(pattern);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastPath = "";
  const ignored = (normalized: string): boolean =>
    normalized.includes("node_modules") ||
    normalized.startsWith(".git/") ||
    normalized === ".pulse" ||
    normalized.startsWith(".pulse/") ||
    normalized.includes("/.pulse/");
  const handler = (_event: string, filename: string | null): void => {
    if (!filename) return;
    const normalized = filename.replace(/\\/g, "/");
    if (ignored(normalized)) return;
    if (pattern !== "*" && !matcher.test(normalized)) return;
    lastPath = normalized;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      onChange(lastPath);
    }, debounceMs);
  };
  let watcher: ReturnType<typeof watch>;
  let degraded = false;
  try {
    watcher = watch(root, { recursive: true }, handler);
  } catch (error) {
    degraded = true;
    onWarn?.(`当前平台不支持递归监听（${(error as Error).message}），降级为仅监听根目录，子目录变更可能漏触发`);
    watcher = watch(root, { recursive: false }, handler);
  }
  return {
    degraded,
    close: () => {
      if (timer) clearTimeout(timer);
      watcher.close();
    },
  };
}

export function webhookAuthorized(provided: string | null, expected: string | null): boolean {
  if (!expected) return false;
  if (!provided) return false;
  return provided === expected;
}

const HOOK_BEGIN = "# >>> opencode-pulse";
const HOOK_END = "# <<< opencode-pulse";

function stripHookBlock(content: string): string {
  const pattern = new RegExp(`^${HOOK_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?^${HOOK_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n?`, "m");
  return content.replace(pattern, "");
}

export function installGitHook(repoRoot: string, hook: "pre-push" | "post-commit", command: string): string {
  const hooksDir = join(repoRoot, ".git", "hooks");
  mkdirSync(hooksDir, { recursive: true });
  const target = join(hooksDir, hook);
  const original = existsSync(target) ? readFileSync(target, "utf8") : "#!/bin/sh\n";
  const withoutBlock = stripHookBlock(original);
  const block = `${HOOK_BEGIN}\n${command}\n${HOOK_END}\n`;
  const lines = withoutBlock.split("\n");
  const exitIndex = lines.findIndex((line) => /^\s*exit\b/.test(line));
  let body: string;
  if (exitIndex >= 0) {
    body = [...lines.slice(0, exitIndex), ...block.trimEnd().split("\n"), ...lines.slice(exitIndex)].join("\n");
  } else {
    body = `${withoutBlock.trimEnd()}\n${block}`;
  }
  if (!body.startsWith("#!")) body = `#!/bin/sh\n${body}`;
  writeFileSync(target, body, { encoding: "utf8" });
  try {
    chmodSync(target, 0o755);
  } catch {
    void 0;
  }
  return target;
}

export function removeGitHook(repoRoot: string, hook: string): boolean {
  const target = join(repoRoot, ".git", "hooks", hook);
  if (!existsSync(target)) return false;
  const existing = readFileSync(target, "utf8");
  if (!existing.includes(HOOK_BEGIN)) return false;
  const cleaned = stripHookBlock(existing).trim();
  if (cleaned === "" || cleaned === "#!/bin/sh" || cleaned === "#!/usr/bin/env bash") {
    rmSync(target, { force: true });
    return true;
  }
  writeFileSync(target, `${stripHookBlock(existing).trimEnd()}\n`, { encoding: "utf8" });
  return true;
}
export interface FsPollerOptions {
  root: string;
  pattern: string;
  intervalMs?: number;
  maxEntries?: number;
  scan?: (root: string, maxEntries: number) => Map<string, string>;
  onWarn?: (message: string, detail?: Record<string, unknown>) => void;
  onBatch?: (paths: string[]) => void;
}

export interface FsPollerHandle {
  close: () => void;
  degraded: boolean;
  scanOnce: () => string[];
}

const POLL_SKIP = new Set(["node_modules", ".git", ".pulse"]);

export function snapshotTree(root: string, maxEntries: number): Map<string, string> {
  const result = new Map<string, string>();
  const walk = (dir: string, rel: string): boolean => {
    let entries: Array<{ name: string; isDirectory: () => boolean }>;
    try {
      entries = require("node:fs").readdirSync(dir, { withFileTypes: true });
    } catch {
      return true;
    }
    for (const entry of entries) {
      if (POLL_SKIP.has(entry.name)) continue;
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!walk(full, childRel)) return false;
        continue;
      }
      if (result.size >= maxEntries) return false;
      try {
        const stat = require("node:fs").statSync(full);
        result.set(childRel, `${stat.mtimeMs}:${stat.size}`);
      } catch {
        void 0;
      }
    }
    return true;
  };
  walk(root, "");
  return result;
}

export function startFsPoller(options: FsPollerOptions): FsPollerHandle {
  const intervalMs = options.intervalMs ?? 5000;
  const maxEntries = options.maxEntries ?? 5000;
  const scan = options.scan ?? snapshotTree;
  const matcher = globToRegExp(options.pattern);
  const ignored = (normalized: string): boolean =>
    normalized.split("/").some((segment) => POLL_SKIP.has(segment));
  let baseline = scan(options.root, maxEntries);
  let degraded = baseline.size >= maxEntries;
  if (degraded) {
    options.onWarn?.("目录条目达到上限，变更监听可能不完整", { root: options.root, maxEntries });
  }
  const diff = (current: Map<string, string>): string[] => {
    const changed: string[] = [];
    for (const [path, signature] of current) {
      if (baseline.get(path) === signature) continue;
      if (ignored(path)) continue;
      if (options.pattern !== "*" && !matcher.test(path)) continue;
      changed.push(path);
    }
    return changed;
  };
  const timer = setInterval(() => {
    const current = scan(options.root, maxEntries);
    const changed = diff(current);
    baseline = current;
    if (current.size >= maxEntries && !degraded) {
      degraded = true;
      options.onWarn?.("目录条目达到上限，变更监听可能不完整", { root: options.root, maxEntries });
    }
    if (changed.length > 0) onBatch(changed);
  }, intervalMs);
  const onBatch = (changed: string[]): void => {
    if (options.onBatch) options.onBatch(changed);
  };
  return {
    degraded,
    close: () => clearInterval(timer),
    scanOnce: () => {
      const current = scan(options.root, maxEntries);
      const changed = diff(current);
      baseline = current;
      return changed;
    },
  };
}
