import { createHash } from "node:crypto";

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
const ISO_TS = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g;
const CLOCK = /\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g;
const HEX_ADDR = /\b0x[0-9a-fA-F]+\b/g;
const UUID = /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g;
const LONG_HEX = /\b[0-9a-fA-F]{16,}\b/g;
const LINE_COL = /\b\d+:\d+\b/g;
const DURATION = /\b\d+(?:\.\d+)?\s?(?:ms|µs|us|ns|s)\b/g;
const MEM_SIZE = /\b\d+(?:\.\d+)?\s?(?:B|KB|MB|GB|KiB|MiB|GiB)\b/g;
const SPACES = /[ \t]+/g;
const BLANK_LINES = /\n{2,}/g;

export function normalizeForFingerprint(text: string): string {
  return text
    .replace(ANSI, "")
    .replace(ISO_TS, "<ts>")
    .replace(CLOCK, "<time>")
    .replace(HEX_ADDR, "<addr>")
    .replace(UUID, "<uuid>")
    .replace(LONG_HEX, "<hex>")
    .replace(LINE_COL, "<line>")
    .replace(DURATION, "<dur>")
    .replace(MEM_SIZE, "<size>")
    .replace(SPACES, " ")
    .replace(BLANK_LINES, "\n")
    .trim();
}

export function fingerprint(text: string): string {
  const normalized = normalizeForFingerprint(text);
  return createHash("sha256").update(normalized).digest("hex").slice(0, 32);
}

export function tailText(text: string, lines: number): string {
  if (lines <= 0) return "";
  const all = text.split("\n");
  if (all.length <= lines) return text;
  return all.slice(all.length - lines).join("\n");
}
