import { randomUUID } from "node:crypto";
import { redactKnown } from "./redact.ts";
import type { AppMail, MailTargetKind } from "./types.ts";

export const MAIL_BODY_MAX = 4000;
export const MAIL_SUMMARY_MAX = 160;
export const MAIL_TTL_MS = 7 * 24 * 3600_000;
export const MAIL_UNREAD_MAX = 200;
export const MAIL_FROM_MAX = 32;

const APP_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const SESSION_RE = /^ses_[A-Za-z0-9]+$/;

export interface MailTarget {
  kind: MailTargetKind;
  value: string;
}

export function parseMailTarget(raw: string): MailTarget | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (trimmed.startsWith("oc:")) {
    const sessionId = trimmed.slice(3);
    return SESSION_RE.test(sessionId) ? { kind: "session", value: sessionId } : null;
  }
  return APP_RE.test(trimmed) ? { kind: "app", value: trimmed } : null;
}

export function normalizeMailFrom(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim().toLowerCase();
  if (trimmed === "") return "unknown";
  return APP_RE.test(trimmed) ? trimmed : trimmed.replace(/[^a-z0-9_-]/g, "").slice(0, MAIL_FROM_MAX) || "unknown";
}

export function mailId(): string {
  return `bgm_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export function renderMailBody(raw: string, secrets: string[] = []): string {
  const redacted = redactKnown(raw, secrets).trim();
  if (redacted === "") return "";
  return redacted.length <= MAIL_BODY_MAX ? redacted : `${redacted.slice(0, MAIL_BODY_MAX - 1)}…`;
}

export function mailSummary(body: string): string {
  const flat = body.replace(/\s+/g, " ").trim();
  return flat.length <= MAIL_SUMMARY_MAX ? flat : `${flat.slice(0, MAIL_SUMMARY_MAX - 1)}…`;
}

export function renderMailOneLine(mail: AppMail): string {
  const from = mail.fromApp;
  const to = mail.targetKind === "session" ? `oc:${mail.targetRef}` : mail.toApp;
  return `[mail ${mail.id}] ${from}->${to} @${new Date(mail.createdAt).toISOString()} ${mailSummary(mail.body)}`;
}

export function renderMailPull(mails: AppMail[]): string {
  if (mails.length === 0) return "无新消息";
  const lines = mails.map(renderMailOneLine);
  return [`共 ${mails.length} 条`, ...lines].join("\n");
}

export function renderMailNotice(fromApp: string, body: string): { title: string; message: string } {
  return {
    title: `Pulse · 来自 ${fromApp} 的消息`,
    message: mailSummary(body),
  };
}
