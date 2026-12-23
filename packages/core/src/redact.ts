const MASK = "***";

const KEY_VALUE = /((?:access_)?token|secret|password|passwd|api[_-]?key|authorization)(["']?\s*[:=]\s*["']?)([^\s"',;}]{4,})/gi;
const BEARER = /(bearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi;
const GITHUB_TOKEN = /gh[pousr]_[A-Za-z0-9]{10,}/g;
const OPENAI_KEY = /sk-[A-Za-z0-9]{10,}/g;
const SLACK_TOKEN = /xox[baprs]-[A-Za-z0-9-]{10,}/g;
const URL_CREDENTIALS = /(https?:\/\/[^\s:@/]+):([^\s@/]+)@/g;

export function redact(text: string): string {
  return text
    .replace(KEY_VALUE, (_match, key: string, separator: string) => `${key}${separator}${MASK}`)
    .replace(BEARER, (_match, prefix: string) => `${prefix}${MASK}`)
    .replace(GITHUB_TOKEN, MASK)
    .replace(OPENAI_KEY, MASK)
    .replace(SLACK_TOKEN, MASK)
    .replace(URL_CREDENTIALS, (_match, prefix: string) => `${prefix}:${MASK}@`);
}

export function registerSecret(value: string, sink: string[]): void {
  const trimmed = value.trim();
  if (trimmed.length >= 4) sink.push(trimmed);
}

export function redactKnown(text: string, secrets: string[]): string {
  let result = redact(text);
  for (const secret of secrets) {
    if (secret.length < 4) continue;
    result = result.split(secret).join(MASK);
  }
  return result;
}

export function redactDeep(value: unknown, secrets: string[]): unknown {
  if (typeof value === "string") return redactKnown(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, secrets));
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(source)) out[key] = redactDeep(item, secrets);
    return out;
  }
  return value;
}
export const DISPLAY_MASK = "{{PULSE_MASKED}}";

export function maskWebhookUrl(raw: string): string {
  try {
    const url = new URL(raw);
    const segments = url.pathname.split("/").filter((item) => item.length > 0);
    if (segments.length > 0) segments[segments.length - 1] = DISPLAY_MASK;
    url.pathname = `/${segments.join("/")}`;
    if (url.search) {
      const keys = [...url.searchParams.keys()];
      for (const key of keys) url.searchParams.set(key, DISPLAY_MASK);
    }
    return url.toString();
  } catch {
    return DISPLAY_MASK;
  }
}
export function maskSpecForDisplay<T>(spec: T): T {
  const clone = JSON.parse(JSON.stringify(spec)) as Record<string, unknown>;
  const delivery = clone.delivery;
  if (delivery && typeof delivery === "object") {
    const webhook = (delivery as Record<string, unknown>).webhook;
    if (webhook && typeof webhook === "object") {
      const url = (webhook as Record<string, unknown>).url;
      if (typeof url === "string") (webhook as Record<string, unknown>).url = maskWebhookUrl(url);
    }
  }
  const pipeline = clone.pipeline;
  if (Array.isArray(pipeline)) {
    for (const step of pipeline) {
      if (!step || typeof step !== "object") continue;
      const http = (step as Record<string, unknown>).http;
      if (!http || typeof http !== "object") continue;
      const headers = (http as Record<string, unknown>).headers;
      if (headers && typeof headers === "object") {
        const masked: Record<string, string> = {};
        for (const key of Object.keys(headers as Record<string, unknown>)) masked[key] = DISPLAY_MASK;
        (http as Record<string, unknown>).headers = masked;
      }
    }
  }
  return clone as T;
}
