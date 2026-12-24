import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".homegraph",
  ".deveco",
  ".pulse",
  "artifacts",
  "dist",
  "build",
  "coverage",
]);
const SKIP_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico",
  ".ttf", ".otf", ".woff", ".woff2",
  ".zip", ".gz", ".tar", ".tgz",
  ".db", ".sqlite", ".wasm", ".pdf",
]);
const SKIP_FILES = new Set(["bun.lockb"]);

const root = process.cwd();
const failures: string[] = [];
let scanned = 0;

function walk(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(join(dir, entry.name));
      continue;
    }
    if (SKIP_FILES.has(entry.name)) continue;
    if (SKIP_EXT.has(extname(entry.name).toLowerCase())) continue;
    const path = join(dir, entry.name);
    let stat;
    try {
      stat = statSync(path);
    } catch {
      continue;
    }
    if (stat.size > 8 * 1024 * 1024) continue;
    const bytes = readFileSync(path);
    const rel = relative(root, path).replace(/\\/g, "/");
    scanned += 1;
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      failures.push(`${rel}: BOM not allowed`);
    }
    const text = bytes.toString("utf8");
    if (text.includes("\r\n")) {
      const crlf = (text.match(/\r\n/g) ?? []).length;
      const lf = (text.match(/(?<!\r)\n/g) ?? []).length;
      failures.push(`${rel}: ${lf > 0 ? "mixed" : "CRLF"} line endings (crlf=${crlf}, lf=${lf}) - use LF`);
    }
  }
}

walk(root);

if (failures.length > 0) {
  process.stderr.write(`编码门禁失败（${failures.length} 项）：\n${failures.join("\n")}\n`);
  process.exit(1);
}
process.stdout.write(`编码门禁通过（${scanned} 个文件：UTF-8 无 BOM / LF）\n`);
