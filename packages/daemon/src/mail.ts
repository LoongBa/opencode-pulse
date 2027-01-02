import {
  MAIL_TTL_MS,
  mailId,
  normalizeMailFrom,
  parseMailTarget,
  renderMailBody,
  renderMailNotice,
  spawnPlatformNotify,
} from "@pulse/core";
import type { AppMail, LogFn, Store } from "@pulse/core";

export interface AppMailOptions {
  store: Store;
  log?: LogFn;
  now?: () => number;
  secrets?: string[];
  notifyDesktop?: (title: string, message: string) => Promise<boolean>;
  notifySession?: (input: {
    toSessionId: string;
    message: string;
    fromSessionId: string | null;
  }) => Promise<{ ok: boolean; error?: string }>;
  tickMs?: number;
  maxPerTick?: number;
}

export interface AppMailSendInput {
  to: string;
  body: string;
  from?: string | null;
}

export interface AppMailPullInput {
  app: string;
  limit?: number;
  peek?: boolean;
}

export interface AppMailHandle {
  send: (input: AppMailSendInput) => { ok: true; mail: AppMail } | { ok: false; error: string };
  pull: (input: AppMailPullInput) => AppMail[];
  counts: () => Array<{ app: string; unread: number }>;
  dispatchOnce: () => Promise<number>;
  start: () => void;
  stop: () => void;
}

const DEFAULT_TICK_MS = 15_000;
const DEFAULT_MAX_PER_TICK = 5;

export function createAppMail(options: AppMailOptions): AppMailHandle {
  const store = options.store;
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? (() => {});
  const secrets = options.secrets ?? [];
  const notifyDesktop = options.notifyDesktop ?? spawnPlatformNotify;
  const tickMs = options.tickMs ?? DEFAULT_TICK_MS;
  const maxPerTick = options.maxPerTick ?? DEFAULT_MAX_PER_TICK;
  const notifiedThisRun = new Set<string>();
  let timer: ReturnType<typeof setInterval> | null = null;

  const dispatchOnce = async (): Promise<number> => {
    const pending = store.listPendingAppMail(maxPerTick).filter((mail) => !notifiedThisRun.has(mail.id));
    if (pending.length === 0) {
      store.pruneAppMail(now());
      return 0;
    }
    const delivered: string[] = [];
    for (const mail of pending) {
      notifiedThisRun.add(mail.id);
      const { title, message } = renderMailNotice(mail.fromApp, mail.body);
      let ok = false;
      try {
        ok = await notifyDesktop(title, message);
      } catch (error) {
        log("warn", "mail.notify_error", { mailId: mail.id, error: (error as Error).message });
      }
      delivered.push(mail.id);
      log(ok ? "info" : "warn", "mail.notified", { mailId: mail.id, app: mail.toApp, ok });
    }
    store.markAppMailNotified(delivered, now());
    store.pruneAppMail(now());
    return delivered.length;
  };

  const send = (input: AppMailSendInput): { ok: true; mail: AppMail } | { ok: false; error: string } => {
    const target = parseMailTarget(input.to);
    if (!target) return { ok: false, error: "目标格式非法（app 名或 oc:ses_*）" };
    const body = renderMailBody(input.body, secrets);
    if (body === "") return { ok: false, error: "正文为空或脱敏后为空" };
    const at = now();
    const mail: AppMail = {
      id: mailId(),
      fromApp: normalizeMailFrom(input.from),
      toApp: target.kind === "session" ? "oc" : target.value,
      targetKind: target.kind,
      targetRef: target.value,
      body,
      createdAt: at,
      notifiedAt: null,
      readAt: null,
      expiresAt: at + MAIL_TTL_MS,
    };
    store.insertAppMail(mail);
    log("info", "mail.sent", { mailId: mail.id, from: mail.fromApp, to: input.to, kind: target.kind });
    if (target.kind === "session" && options.notifySession) {
      void options
        .notifySession({ toSessionId: target.value, message: body, fromSessionId: null })
        .then((result) => {
          if (!result.ok) log("warn", "mail.session_failed", { mailId: mail.id, error: result.error ?? "unknown" });
        })
        .catch((error: unknown) => {
          log("warn", "mail.session_error", { mailId: mail.id, error: (error as Error).message });
        });
    }
    return { ok: true, mail };
  };

  const pull = (input: AppMailPullInput): AppMail[] => {
    const app = input.app.trim().toLowerCase();
    const mails = store.listAppMail(app, { unreadOnly: true, limit: input.limit ?? 20 });
    if (!input.peek && mails.length > 0) {
      const at = now();
      store.markAppMailRead(
        mails.map((mail) => mail.id),
        at,
      );
      store.markAppMailNotified(
        mails.map((mail) => mail.id),
        at,
      );
    }
    return mails;
  };

  const counts = (): Array<{ app: string; unread: number }> =>
    store.listAppMailApps().map((app) => ({ app, unread: store.countAppMail(app, true) }));

  return {
    send,
    pull,
    counts,
    dispatchOnce,
    start: () => {
      if (timer) return;
      timer = setInterval(() => void dispatchOnce(), tickMs);
      timer.unref?.();
    },
    stop: () => {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    },
  };
}
