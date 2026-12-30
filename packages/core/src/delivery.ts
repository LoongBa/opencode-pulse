import { redactKnown } from "./redact.ts";
import type { DeliverySpec, LogFn, NotifyPayload } from "./types.ts";

export interface DeliveryDeps {
  log: LogFn;
  secrets: string[];
  exec?: typeof spawnPlatformNotify;
}

const MASK_TITLE = "OpenCode Pulse";

function quoteForShell(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, " ");
}

export async function spawnPlatformNotify(title: string, message: string): Promise<boolean> {
  try {
    if (process.platform === "darwin") {
      const script = `display notification "${quoteForShell(message)}" with title "${quoteForShell(title)}"`;
      const proc = Bun.spawn({ cmd: ["osascript", "-e", script], stdout: "ignore", stderr: "ignore" });
      await proc.exited;
      return proc.exitCode === 0;
    }
    if (process.platform === "win32") {
      const script = [
        "Add-Type -AssemblyName System.Windows.Forms",
        "$n = New-Object System.Windows.Forms.NotifyIcon",
        "$n.Icon = [System.Drawing.SystemIcons]::Information",
        "$n.Visible = $true",
        `$n.ShowBalloonTip(5000, '${title.replace(/'/g, "''")}', '${message.replace(/'/g, "''")}', 0)`,
        "Start-Sleep -Seconds 6",
        "$n.Dispose()",
      ].join("; ");
      const proc = Bun.spawn({
        cmd: ["powershell.exe", "-NoProfile", "-WindowStyle", "Hidden", "-Command", script],
        stdout: "ignore",
        stderr: "ignore",
      });
      proc.unref();
      await proc.exited;
      return true;
    }
    const proc = Bun.spawn({ cmd: ["notify-send", title, message], stdout: "ignore", stderr: "ignore" });
    await proc.exited;
    return proc.exitCode === 0;
  } catch {
    return false;
  }
}

export function formatNotification(payload: NotifyPayload): { title: string; message: string } {
  const seconds = Math.round(payload.durationMs / 100) / 10;
  return {
    title: `${MASK_TITLE} · ${payload.jobName}`,
    message: `${payload.status} | ${seconds}s | ${payload.tokens} tokens\n${payload.summary}`,
  };
}

export async function deliver(
  spec: DeliverySpec,
  payload: NotifyPayload,
  deps: DeliveryDeps,
): Promise<void> {
  const { title, message } = formatNotification(payload);
  const safeTitle = redactKnown(title, deps.secrets);
  const safeMessage = redactKnown(message, deps.secrets);
  for (const channel of spec.channels) {
    if (channel === "session_only") {
      deps.log("info", "delivery.session", { jobId: payload.jobId, message: safeMessage });
      continue;
    }
    if (channel === "desktop") {
      if (spec.silentOnNoop && (payload.status === "noop" || payload.status === "skipped")) {
        deps.log("debug", "delivery.desktop_skipped", { jobId: payload.jobId, reason: "info_and_silent" });
        continue;
      }
      const exec = deps.exec ?? spawnPlatformNotify;
      const ok = await exec(safeTitle, safeMessage);
      deps.log(ok ? "info" : "warn", "delivery.desktop", { jobId: payload.jobId, ok });
      continue;
    }
    if (channel === "webhook") {
      const webhook = spec.webhook;
      if (!webhook) {
        deps.log("warn", "delivery.webhook_missing", { jobId: payload.jobId });
        continue;
      }
      try {
        const response = await fetch(webhook.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            kind: webhook.kind,
            title: safeTitle,
            text: safeMessage,
            jobId: payload.jobId,
            runId: payload.runId,
            status: payload.status,
            severity: payload.severity,
            tokens: payload.tokens,
            durationMs: payload.durationMs,
          }),
        });
        deps.log(response.ok ? "info" : "warn", "delivery.webhook", {
          jobId: payload.jobId,
          status: response.status,
        });
      } catch (error) {
        deps.log("warn", "delivery.webhook_error", { jobId: payload.jobId, error: (error as Error).message });
      }
    }
  }
}
