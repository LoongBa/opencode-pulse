import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export interface ServiceSpec {
  platform: NodeJS.Platform;
  entryPath: string;
  bunPath: string;
  home: string;
  logPath: string;
}

export interface InstallResult {
  platform: string;
  applied: boolean;
  files: string[];
  content: string;
  instructions: string;
}

function shellQuote(value: string): string {
  return `"${value.replace(/"/g, '\\"')}"`;
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function buildLaunchdPlist(spec: ServiceSpec): string {
  const args = [spec.bunPath, spec.entryPath]
    .map((item) => `    <string>${xmlEscape(item)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.loongba.opencode-pulse</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${spec.logPath}</string>
  <key>StandardErrorPath</key>
  <string>${spec.logPath}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PULSE_HOME</key>
    <string>${xmlEscape(spec.home)}</string>
  </dict>
</dict>
</plist>
`;
}

export function buildSystemdUnit(spec: ServiceSpec): string {
  return `[Unit]
Description=OpenCode Pulse daemon (pulsed)
After=network.target

[Service]
Type=simple
ExecStart=${shellQuote(spec.bunPath)} ${shellQuote(spec.entryPath)}
Environment="PULSE_HOME=${spec.home}"
Restart=always
RestartSec=5
StandardOutput=append:${spec.logPath}
StandardError=append:${spec.logPath}

[Install]
WantedBy=default.target
`;
}

export function buildWindowsCommand(spec: ServiceSpec): string {
  const cmdPath = `${spec.home}\\pulsed.cmd`;
  return [
    `# 1) 将下面 3 行保存为 ${cmdPath}`,
    "@echo off",
    `set PULSE_HOME=${spec.home}`,
    `${shellQuote(spec.bunPath)} ${shellQuote(spec.entryPath)}`,
    "# 2) 管理员 PowerShell 执行：",
    `schtasks /Create /SC ONLOGON /TN "OpenCodePulse" /TR "${cmdPath}" /F`,
  ].join("\n");
}

export function installService(spec: ServiceSpec, apply: boolean): InstallResult {
  if (spec.platform === "darwin") {
    const content = buildLaunchdPlist(spec);
    const target = join(spec.home, "com.loongba.opencode-pulse.plist");
    if (apply) {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, { encoding: "utf8" });
    }
    return {
      platform: "darwin",
      applied: apply,
      files: [target],
      content,
      instructions: apply
        ? `cp "${target}" ~/Library/LaunchAgents/ && launchctl load ~/Library/LaunchAgents/com.loongba.opencode-pulse.plist`
        : `写入 ${target} 后执行：cp "${target}" ~/Library/LaunchAgents/ && launchctl load ~/Library/LaunchAgents/com.loongba.opencode-pulse.plist`,
    };
  }
  if (spec.platform === "linux") {
    const content = buildSystemdUnit(spec);
    const target = join(spec.home, "opencode-pulse.service");
    if (apply) {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, { encoding: "utf8" });
    }
    return {
      platform: "linux",
      applied: apply,
      files: [target],
      content,
      instructions: `cp "${target}" ~/.config/systemd/user/ && systemctl --user daemon-reload && systemctl --user enable --now opencode-pulse`,
    };
  }
  const content = buildWindowsCommand(spec);
  return {
    platform: spec.platform,
    applied: false,
    files: [],
    content,
    instructions: "Windows 需要在「管理员 PowerShell」中执行上面的 schtasks 命令（或在「任务计划程序」中手动创建登录时启动任务）",
  };
}

export function serviceSpecFor(entryPath: string, home: string): ServiceSpec {
  const bunPath = Bun.which("bun") ?? process.execPath;
  const logPath = join(home, "pulsed.log");
  return { platform: process.platform, entryPath, bunPath, home, logPath };
}

export function daemonEntryPath(): string {
  const candidate = fileURLToPath(new URL("../../daemon/src/main.ts", import.meta.url));
  return existsSync(candidate) ? candidate : candidate;
}
