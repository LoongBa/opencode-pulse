import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYamlText, stringify as stringifyYaml } from "yaml";
import { CronError, cronStaticallyFeasible, nextCronRun, parseCron, parseDelayOrAt, parseDurationMs } from "./cron.ts";
import { assertValidExpression } from "./expr.ts";
import { isValidZone } from "./zoned.ts";
import type {
  DeliveryChannel,
  PulseJob,
  RetrySpec,
  RunnerKind,
  SessionMode,
  StepSpec,
  TriggerKind,
} from "./types.ts";
import { SPEC_VERSION } from "./types.ts";

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  job?: PulseJob;
}

export interface LoadError {
  path: string;
  errors: string[];
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}$/;
const TRIGGER_KINDS: TriggerKind[] = ["cron", "at", "interval", "adaptive", "event", "manual", "a2a"];
const RUNNER_KINDS: RunnerKind[] = ["shell", "http", "llm", "builtin", "code"];
const SESSION_MODES: SessionMode[] = ["new", "inherit", "named", "reuse", "worktree"];
const CHANNELS: DeliveryChannel[] = ["session_only", "desktop", "webhook"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return undefined;
    items.push(item);
  }
  return items;
}

function normalizeRetry(input: unknown, errors: string[], stepId: string): RetrySpec {
  if (!isRecord(input)) return { max: 0, backoff: "fixed", onFail: "abort" };
  const max = asNumber(input.max) ?? 0;
  if (max < 0 || max > 10) errors.push(`步骤 ${stepId}：retry.max 必须在 0-10`);
  const backoff = input.backoff === "exponential" ? "exponential" : "fixed";
  const onFail = input.onFail === "continue" ? "continue" : "abort";
  return { max: Math.trunc(max), backoff, onFail };
}

function normalizeStep(input: unknown, index: number, errors: string[]): StepSpec | null {
  if (!isRecord(input)) {
    errors.push(`pipeline[${index}] 必须是对象`);
    return null;
  }
  const id = asString(input.id);
  if (!id) {
    errors.push(`pipeline[${index}] 缺少 id`);
    return null;
  }
  if (!/^[A-Za-z0-9_-]+$/.test(id)) {
    errors.push(`步骤 id 非法："${id}"（仅允许字母数字-_）`);
    return null;
  }
  const runner = asString(input.runner) as RunnerKind | undefined;
  if (!runner || !RUNNER_KINDS.includes(runner)) {
    errors.push(`步骤 ${id}：runner 必须是 ${RUNNER_KINDS.join(" / ")}`);
    return null;
  }
  const timeoutSec = asNumber(input.timeoutSec) ?? 300;
  if (timeoutSec <= 0) errors.push(`步骤 ${id}：timeoutSec 必须 > 0`);
  const step: StepSpec = {
    id,
    runner,
    timeoutSec: Math.trunc(timeoutSec),
    retry: normalizeRetry(input.retry, errors, id),
  };
  const dependsOn = asStringArray(input.dependsOn);
  if (dependsOn) step.dependsOn = dependsOn;
  const when = asString(input.when);
  if (when) {
    try {
      assertValidExpression(when);
      step.when = when;
    } catch (error) {
      errors.push(`步骤 ${id}：when 表达式非法（${(error as Error).message}）`);
    }
  }
  const gate = asBoolean(input.gate);
  if (gate !== undefined) step.gate = gate;
  const sideEffect = asBoolean(input.sideEffect);
  if (sideEffect !== undefined) step.sideEffect = sideEffect;
  const command = asString(input.command);
  if (command) step.command = command;
  if (runner === "shell" && !command) errors.push(`步骤 ${id}：shell runner 必须提供 command`);
  if (runner === "builtin" && !command) errors.push(`步骤 ${id}：builtin runner 必须提供 command`);
  if (runner === "llm" && !asString(input.prompt)) errors.push(`步骤 ${id}：llm runner 必须提供 prompt`);
  if (runner === "llm") {
    const prompt = asString(input.prompt);
    if (prompt) step.prompt = prompt;
    const model = input.model;
    if (isRecord(model)) {
      const primary = asString(model.primary);
      if (!primary) errors.push(`步骤 ${id}：model.primary 不能为空`);
      else step.model = { primary, fallback: asStringArray(model.fallback) };
    }
    const session = asString(input.session) as SessionMode | undefined;
    if (session) {
      if (!SESSION_MODES.includes(session)) errors.push(`步骤 ${id}：session 非法："${session}"`);
      else if (session === "worktree") errors.push(`步骤 ${id}：session="worktree" 尚未接线（v2.1 排期），请改用 new/reuse`);
      else step.session = session;
    }
    const sessionId = asString(input.sessionId);
    if (sessionId) step.sessionId = sessionId;
    if ((session === "named" || session === "reuse") && !sessionId) {
      errors.push(`步骤 ${id}：session="${session}" 必须提供 sessionId`);
    }
    const allowedTools = asStringArray(input.allowedTools);
    if (allowedTools) step.allowedTools = allowedTools;
  }
  if (runner === "http") {
    const http = isRecord(input.http) ? input.http : null;
    const url = http ? asString(http.url) : undefined;
    if (!url || !/^https?:\/\//.test(url)) {
      errors.push(`步骤 ${id}：http.url 必须是 http(s) 地址`);
    } else {
      const expectStatusRaw = http?.expectStatus;
      const expectStatus = Array.isArray(expectStatusRaw)
        ? expectStatusRaw.filter((item): item is number => typeof item === "number")
        : undefined;
      step.http = {
        url,
        method: asString(http?.method) ?? "GET",
        headers: isRecord(http?.headers)
          ? Object.fromEntries(
              Object.entries(http.headers).map(([key, value]) => [key, String(value)]),
            )
          : undefined,
        body: asString(http?.body),
        expectStatus,
        jsonPath: asString(http?.jsonPath),
      };
    }
  }
  return step;
}

function normalizePipeline(input: unknown, errors: string[]): StepSpec[] {
  if (!Array.isArray(input) || input.length === 0) {
    errors.push("pipeline 必须是非空数组");
    return [];
  }
  const steps: StepSpec[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < input.length; i++) {
    const step = normalizeStep(input[i], i, errors);
    if (!step) continue;
    if (seen.has(step.id)) {
      errors.push(`步骤 id 重复："${step.id}"`);
      continue;
    }
    seen.add(step.id);
    steps.push(step);
  }
  for (const step of steps) {
    for (const dep of step.dependsOn ?? []) {
      if (dep === step.id) {
        errors.push(`步骤 ${step.id} 不能依赖自身`);
        continue;
      }
      if (!seen.has(dep)) errors.push(`步骤 ${step.id} 依赖不存在的步骤："${dep}"`);
    }
  }
  return steps;
}

function normalizeGrants(input: unknown, errors: string[]): PulseJob["grants"] {
  if (!isRecord(input)) return {};
  const grants: PulseJob["grants"] = {};
  if (Array.isArray(input.shell)) {
    const shell: Array<{ command: string; cwd?: string }> = [];
    for (const entry of input.shell) {
      if (!isRecord(entry)) {
        errors.push("grants.shell 条目必须是对象");
        continue;
      }
      const command = asString(entry.command);
      if (!command) {
        errors.push("grants.shell 条目缺少 command");
        continue;
      }
      if (command.trim() === "*") {
        errors.push('grants.shell 禁止裸通配 "*"（必须是明确的 glob 白名单）');
        continue;
      }
      const item: { command: string; cwd?: string } = { command };
      const cwd = asString(entry.cwd);
      if (cwd) item.cwd = cwd;
      shell.push(item);
    }
    if (shell.length > 0) grants.shell = shell;
  }
  if (Array.isArray(input.network)) {
    const network: Array<{ host: string }> = [];
    for (const entry of input.network) {
      if (!isRecord(entry)) continue;
      const host = asString(entry.host);
      if (host) network.push({ host });
    }
    if (network.length > 0) grants.network = network;
  }
  return grants;
}

export function validateJob(input: unknown, now: number = Date.now()): ValidationResult {
  const errors: string[] = [];
  if (!isRecord(input)) return { ok: false, errors: ["job 必须是对象"] };

  const specVersionRaw = input.specVersion ?? SPEC_VERSION;
  if (specVersionRaw !== SPEC_VERSION) {
    return { ok: false, errors: [`specVersion 不支持："${String(specVersionRaw)}"（当前仅支持 ${SPEC_VERSION}）`] };
  }

  const id = asString(input.id) ?? "";
  if (!ID_PATTERN.test(id)) errors.push(`id 非法："${id}"（小写字母数字与 -，2-64 位）`);
  const name = asString(input.name) ?? "";
  if (name.trim() === "") errors.push("name 不能为空");

  const triggerRaw = isRecord(input.trigger) ? input.trigger : null;
  if (!triggerRaw) errors.push("缺少 trigger");
  const kind = asString(triggerRaw?.kind) as TriggerKind | undefined;
  if (!kind || !TRIGGER_KINDS.includes(kind)) {
    errors.push(`trigger.kind 必须是 ${TRIGGER_KINDS.join(" / ")}`);
  }

  let cronExpr: string | undefined;
  let intervalSec: number | undefined;
  if (kind === "cron") {
    cronExpr = asString(triggerRaw?.cron);
    if (!cronExpr) errors.push("trigger.cron 必填（mode=cron）");
    else {
      try {
        const spec = parseCron(cronExpr);
        if (!cronStaticallyFeasible(spec)) errors.push(`trigger.cron 非法：${cronExpr} 在日历上不可能触发`);
      } catch (error) {
        errors.push(`trigger.cron 非法：${(error as CronError).message}`);
      }
    }
  }
  if (kind === "at") {
    const runAt = asString(triggerRaw?.runAt);
    const delay = asString(triggerRaw?.delay);
    if (!runAt && !delay) errors.push("trigger.runAt 或 delay 必填（mode=at）");
    else {
      try {
        parseDelayOrAt(runAt ?? delay ?? "", now);
      } catch (error) {
        errors.push(`trigger 时间非法：${(error as Error).message}`);
      }
    }
  }
  if (kind === "event") {
    const event = isRecord(triggerRaw?.event) ? triggerRaw?.event : null;
    const type = event ? asString(event.type) : undefined;
    if (!type || !["fs", "hook", "webhook", "mcp"].includes(type)) {
      errors.push(`trigger.event.type 必填且必须是 fs / hook / webhook / mcp（mode=event）`);
    }

  }
  if (kind === "interval" || kind === "adaptive") {
    intervalSec = asNumber(triggerRaw?.intervalSec);
    if (intervalSec === undefined) errors.push("trigger.intervalSec 必填（mode=interval/adaptive）");
    else if (intervalSec < 5) errors.push("trigger.intervalSec 必须 ≥ 5 秒");
  }
  const onlyIf = asString(triggerRaw?.onlyIf);
  if (onlyIf) {
    try {
      assertValidExpression(onlyIf);
    } catch (error) {
      errors.push(`trigger.onlyIf 表达式非法（${(error as Error).message}）`);
    }
  }
  const skipIf = asString(triggerRaw?.skipIf);
  if (skipIf) {
    try {
      assertValidExpression(skipIf);
    } catch (error) {
      errors.push(`trigger.skipIf 表达式非法（${(error as Error).message}）`);
    }
  }
  const maintenanceWindow = asString(triggerRaw?.maintenanceWindow);
  if (maintenanceWindow && !/^\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2}$/.test(maintenanceWindow.trim())) {
    errors.push(`trigger.maintenanceWindow 非法："${maintenanceWindow}"（应形如 07:00-08:30）`);
  }
  const timezone = asString(triggerRaw?.timezone);
  if (timezone && !isValidZone(timezone)) {
    errors.push(`trigger.timezone 非法："${timezone}"（需要 IANA 时区名）`);
  }
  let normalizedEvent: { type: "fs" | "hook" | "webhook" | "mcp"; pattern?: string; path?: string } | undefined;
  if (kind === "event" && isRecord(triggerRaw?.event)) {
    const event = triggerRaw.event;
    const type = asString(event.type);
    if (type === "fs" || type === "hook" || type === "webhook" || type === "mcp") {
      normalizedEvent = { type };
      const pattern = asString(event.pattern);
      if (pattern) normalizedEvent.pattern = pattern;
      const eventPath = asString(event.path);
      if (eventPath) normalizedEvent.path = eventPath;
    }
  }
  const overlap = asString(triggerRaw?.overlap) ?? "skip";
  const workspaceRaw = asString(input.workspace) ?? "repo";
  const a2aEnabled = asBoolean(input.a2a) ?? false;
  let normalizedSkill: PulseJob["a2aSkill"];
  if (input.a2aSkill !== undefined) {
    if (!isRecord(input.a2aSkill)) {
      errors.push("a2aSkill 必须是对象");
    } else {
      const skill: NonNullable<PulseJob["a2aSkill"]> = {};
      const description = asString(input.a2aSkill.description);
      if (description) skill.description = description;
      if (input.a2aSkill.inputSchema !== undefined) {
        if (!isRecord(input.a2aSkill.inputSchema)) errors.push("a2aSkill.inputSchema 必须是对象");
        else skill.inputSchema = input.a2aSkill.inputSchema as Record<string, unknown>;
      }
      if (input.a2aSkill.outputSchema !== undefined) {
        if (!isRecord(input.a2aSkill.outputSchema)) errors.push("a2aSkill.outputSchema 必须是对象");
        else skill.outputSchema = input.a2aSkill.outputSchema as Record<string, unknown>;
      }
      normalizedSkill = skill;
    }
  }
  if (normalizedSkill && !a2aEnabled) {
    errors.push("a2aSkill 仅在 a2a=true 时有意义");
  }
  let a2aCallers = asStringArray(input.a2aCallers);
  if (input.a2aCallers !== undefined && a2aCallers === undefined) {
    errors.push("a2aCallers 必须是字符串数组");
  }
  if (a2aCallers) {
    if (a2aCallers.some((caller) => caller.trim() === "")) errors.push("a2aCallers 不能包含空字符串");
    if (!a2aEnabled) errors.push("a2aCallers 仅在 a2a=true 时有意义");
  }
  const a2aLimitPerHour = asNumber(input.a2aLimitPerHour);
  if (a2aLimitPerHour !== undefined && (!Number.isInteger(a2aLimitPerHour) || a2aLimitPerHour < 1 || a2aLimitPerHour > 600)) {
    errors.push("a2aLimitPerHour 必须是 1-600 的整数");
  }
  if (a2aEnabled) {
    const shellRules = isRecord(input.grants) && Array.isArray(input.grants.shell) ? input.grants.shell.length : 0;
    const networkRules = isRecord(input.grants) && Array.isArray(input.grants.network) ? input.grants.network.length : 0;
    if (shellRules === 0 && networkRules === 0) {
      errors.push('a2a=true 必须提供显式 grants.shell 或 grants.network 白名单（禁止 fail-open 暴露）');
    }
  }
  const driverRaw = asString(input.driver) ?? "opencode";
  if (!["opencode", "dsh", "generic-cli"].includes(driverRaw)) {
    errors.push(`driver 非法："${driverRaw}"（opencode / dsh / generic-cli）`);
  }
  const driverCommand = asStringArray(input.driverCommand);
  if (driverRaw === "generic-cli") {
    if (!driverCommand || driverCommand.length === 0 || driverCommand[0]?.trim() === "") {
      errors.push('driver="generic-cli" 必须提供 driverCommand（首项为可执行文件）');
    }
  }
  if (workspaceRaw !== "repo" && workspaceRaw !== "worktree") {
    errors.push(`workspace 非法："${workspaceRaw}"（repo / worktree）`);
  }
  if (!["skip", "queue_one", "parallel"].includes(overlap)) {
    errors.push(`trigger.overlap 非法："${overlap}"`);
  } else if (overlap === "parallel" && workspaceRaw !== "worktree") {
    errors.push('trigger.overlap="parallel" 必须配合 workspace="worktree"（避免同目录并发写）');
  }

  const preGateRaw = input.preGate;
  let preGate: PulseJob["preGate"];
  if (preGateRaw !== undefined) {
    if (!isRecord(preGateRaw)) errors.push("preGate 必须是对象");
    else {
      const kind = asString(preGateRaw.kind) ?? "command";
      const timeoutSec = asNumber(preGateRaw.timeoutSec) ?? 30;
      if (timeoutSec <= 0 || timeoutSec > 600) errors.push("preGate.timeoutSec 必须在 1-600");
      if (kind === "llm") {
        const prompt = asString(preGateRaw.prompt);
        if (!prompt) errors.push("preGate.prompt 不能为空");
        let model: PulseJob["pipeline"][number]["model"];
        if (isRecord(preGateRaw.model)) {
          const primary = asString(preGateRaw.model.primary);
          if (!primary) errors.push("preGate.model.primary 不能为空");
          else model = { primary, fallback: asStringArray(preGateRaw.model.fallback) };
        }
        if (prompt) {
          preGate = { kind: "llm", prompt, model, timeoutSec: Math.trunc(timeoutSec) };
        }
      } else if (kind === "command") {
        const command = asString(preGateRaw.command);
        if (!command) errors.push("preGate.command 不能为空");
        const triggerOn = asString(preGateRaw.triggerOn) ?? "non_zero";
        if (!["non_zero", "zero", "output_changed"].includes(triggerOn)) {
          errors.push(`preGate.triggerOn 非法："${triggerOn}"`);
        }
        if (command) {
          preGate = {
            kind: "command",
            command,
            triggerOn: triggerOn as "non_zero" | "zero" | "output_changed",
            timeoutSec: Math.trunc(timeoutSec),
          };
        }
      } else {
        errors.push(`preGate.kind 非法："${kind}"`);
      }
    }
  }

  const pipeline = normalizePipeline(input.pipeline, errors);

  const guardRaw = isRecord(input.guard) ? input.guard : {};
  const maxConsecutiveFailures = asNumber(guardRaw.maxConsecutiveFailures) ?? 3;
  if (maxConsecutiveFailures < 1) errors.push("guard.maxConsecutiveFailures 必须 ≥ 1");
  const maxIterations = asNumber(guardRaw.maxIterations);
  if (maxIterations !== undefined && maxIterations < 1) errors.push("guard.maxIterations 必须 ≥ 1");
  const maxRunRetries = asNumber(guardRaw.maxRunRetries) ?? 0;
  if (maxRunRetries < 0 || maxRunRetries > 5) errors.push("guard.maxRunRetries 必须在 0-5");
  const maxDailyTokens = asNumber(guardRaw.maxDailyTokens);
  if (maxDailyTokens !== undefined && maxDailyTokens < 1) errors.push("guard.maxDailyTokens 必须 ≥ 1");
  const expiresAt = asString(guardRaw.expiresAt);
  if (expiresAt && Number.isNaN(Date.parse(expiresAt))) errors.push(`guard.expiresAt 非法："${expiresAt}"`);
  const expectRunWithin = asString(guardRaw.expectRunWithin);
  if (expectRunWithin) {
    try {
      const ms = parseDurationMs(expectRunWithin);
      if (ms < 300_000) errors.push("guard.expectRunWithin 必须 ≥ 5m");
    } catch (error) {
      errors.push(`guard.expectRunWithin 非法：${(error as Error).message}`);
    }
  }
  const compactEveryN = asNumber(guardRaw.compactEveryN);
  if (compactEveryN !== undefined && compactEveryN < 1) errors.push("guard.compactEveryN 必须 ≥ 1");
  const lockRaw = guardRaw.lock;
  let lock: PulseJob["guard"]["lock"];
  if (isRecord(lockRaw)) {
    const scope = asString(lockRaw.scope) ?? "repo";
    if (!["repo", "workdir", "global"].includes(scope)) errors.push(`guard.lock.scope 非法："${scope}"`);
    const waitSec = asNumber(lockRaw.waitSec) ?? 0;
    if (waitSec < 0) errors.push("guard.lock.waitSec 必须 ≥ 0");
    lock = { scope: scope as "repo" | "workdir" | "global", waitSec };
  }

  const deliveryRaw = isRecord(input.delivery) ? input.delivery : {};
  const channelsRaw = asStringArray(deliveryRaw.channels) ?? ["session_only"];
  const channels: DeliveryChannel[] = [];
  for (const channel of channelsRaw) {
    if (!CHANNELS.includes(channel as DeliveryChannel)) {
      errors.push(`delivery.channels 非法："${channel}"`);
      continue;
    }
    channels.push(channel as DeliveryChannel);
  }
  if (channels.length === 0) errors.push("delivery.channels 不能为空");
  let webhook: { url: string; kind: "feishu" | "telegram" | "slack" | "generic" } | undefined;
  const webhookRaw = deliveryRaw.webhook;
  if (webhookRaw !== undefined) {
    if (!isRecord(webhookRaw)) errors.push("delivery.webhook 必须是对象");
    else {
      const url = asString(webhookRaw.url);
      if (!url || !/^https?:\/\//.test(url)) errors.push("delivery.webhook.url 必须是 http(s) 地址");
      const webhookKind = asString(webhookRaw.kind) ?? "generic";
      if (!["feishu", "telegram", "slack", "generic"].includes(webhookKind)) {
        errors.push(`delivery.webhook.kind 非法："${webhookKind}"`);
      }
      if (url) webhook = { url, kind: webhookKind as "feishu" | "telegram" | "slack" | "generic" };
    }
  }
  if (channels.includes("webhook") && !webhook) errors.push("delivery.channels 含 webhook 时必须提供 delivery.webhook");

  const quietHours = asString(deliveryRaw.quietHours);
  if (quietHours && !/^\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2}$/.test(quietHours.trim())) {
    errors.push(`delivery.quietHours 非法："${quietHours}"（应形如 23:00-08:00）`);
  }
  const dedupeWindowMin = asNumber(deliveryRaw.dedupeWindowMin);
  if (dedupeWindowMin !== undefined && (dedupeWindowMin < 1 || dedupeWindowMin > 1440)) {
    errors.push("delivery.dedupeWindowMin 必须在 1-1440");
  }
  const ackReminderMin = asNumber(deliveryRaw.ackReminderMin);
  if (ackReminderMin !== undefined && (ackReminderMin < 1 || ackReminderMin > 1440)) {
    errors.push("delivery.ackReminderMin 必须在 1-1440");
  }
  const digestEveryMin = asNumber(deliveryRaw.digestEveryMin);
  if (digestEveryMin !== undefined && (digestEveryMin < 1 || digestEveryMin > 1440)) {
    errors.push("delivery.digestEveryMin 必须在 1-1440");
  }

  const retentionRaw = isRecord(input.retention) ? input.retention : {};
  const history = asString(retentionRaw.history) ?? "30d";
  const artifacts = asString(retentionRaw.artifacts) ?? "7d";
  const keepWorktree = asString(retentionRaw.keepWorktree);
  try {
    parseDurationMs(history);
  } catch (error) {
    errors.push(`retention.history 非法：${(error as Error).message}`);
  }
  try {
    parseDurationMs(artifacts);
  } catch (error) {
    errors.push(`retention.artifacts 非法：${(error as Error).message}`);
  }
  if (keepWorktree) {
    try {
      parseDurationMs(keepWorktree);
    } catch (error) {
      errors.push(`retention.keepWorktree 非法：${(error as Error).message}`);
    }
  }

  for (const step of pipeline) {
    if (step.runner === "llm" && step.session === "inherit" && driverRaw !== "opencode") {
      errors.push(`步骤 ${step.id}：session="inherit" 仅适用于 driver="opencode"（当前 ${driverRaw}）`);
    }
  }
  const hasGateStep = pipeline.some((step) => step.gate);
  const stopOnPass = asBoolean(guardRaw.stopOnPass) ?? true;
  const onPassRaw = asString(guardRaw.onPass);
  if (onPassRaw && !["keep", "discard", "pr", "merge"].includes(onPassRaw)) {
    errors.push(`guard.onPass 非法："${onPassRaw}"（keep/discard/pr/merge）`);
  }
  if ((onPassRaw === "pr" || onPassRaw === "merge") && workspaceRaw !== "worktree") {
    errors.push(`guard.onPass="${onPassRaw}" 需要 workspace="worktree"`);
  }

  if (hasGateStep && stopOnPass === false && maxIterations === undefined && !expiresAt) {
    errors.push("guard.stopOnPass=false 时必须提供 maxIterations 或 expiresAt（否则循环永不停止）");
  }

  if (errors.length > 0) return { ok: false, errors };

  const statusRaw = asString(input.status);
  const job: PulseJob = {
    specVersion: SPEC_VERSION,
    id,
    name,
    enabled: asBoolean(input.enabled) ?? true,
    status: (statusRaw as PulseJob["status"]) ?? "active",
    rulesVersion: asNumber(input.rulesVersion) ?? 1,
    requires: asStringArray(input.requires),
    workspace: workspaceRaw as "repo" | "worktree",
    driver: driverRaw as "opencode" | "dsh" | "generic-cli",
    driverCommand,
    a2a: a2aEnabled,
    a2aLimitPerHour,
    a2aCallers,
    a2aSkill: normalizedSkill,
    trigger: {
      kind: kind as TriggerKind,
      cron: cronExpr,
      timezone,
      runAt: asString(triggerRaw?.runAt),
      delay: asString(triggerRaw?.delay),
      intervalSec,
      idleAware: asBoolean(triggerRaw?.idleAware),
      event: normalizedEvent,
      onlyIf: asString(triggerRaw?.onlyIf),
      skipIf: asString(triggerRaw?.skipIf),
      maintenanceWindow: asString(triggerRaw?.maintenanceWindow),
      catchUp: asBoolean(triggerRaw?.catchUp) ?? false,
      overlap: overlap as PulseJob["trigger"]["overlap"],
    },
    preGate,
    pipeline,
    guard: {
      maxIterations,
      expiresAt,
      stopOnPass,
      maxConsecutiveFailures: Math.trunc(maxConsecutiveFailures),
      maxRunRetries: Math.trunc(maxRunRetries),
      maxDailyTokens,
      compactEveryN,
      expectRunWithin,
      lock,
      onPass: (onPassRaw as PulseJob["guard"]["onPass"]) ?? undefined,
    },
    delivery: {
      silentOnNoop: asBoolean(deliveryRaw.silentOnNoop) ?? true,
      quietHours,
      dedupeWindowMin,
      ackReminderMin,
      digestEveryMin,
      channels,
      webhook,
    },
    grants: normalizeGrants(input.grants, errors),
    retention: { history, artifacts, keepWorktree },
    dependsOnJobs: asStringArray(input.dependsOnJobs),
    sourcePath: asString(input.sourcePath),
  };
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, errors: [], job };
}

export function parseJobYaml(text: string, sourcePath?: string): ValidationResult {
  let raw: unknown;
  try {
    raw = parseYamlText(text);
  } catch (error) {
    return { ok: false, errors: [`YAML 解析失败：${(error as Error).message}`] };
  }
  if (sourcePath && isRecord(raw)) raw.sourcePath = sourcePath;
  return validateJob(raw);
}

export function jobToYaml(job: PulseJob): string {
  const { sourcePath: _sourcePath, ...rest } = job;
  return stringifyYaml(rest, { lineWidth: 0 });
}

export function saveJobFile(dir: string, job: PulseJob): string {
  mkdirSync(dir, { recursive: true });
  const target = join(dir, `${job.id}.yaml`);
  const temp = `${target}.tmp-${process.pid}`;
  writeFileSync(temp, jobToYaml(job), { encoding: "utf8" });
  renameSync(temp, target);
  return target;
}

export function loadJobFile(path: string): ValidationResult {
  const text = readFileSync(path, "utf8");
  return parseJobYaml(text, path);
}

export function loadJobsFromDirs(dirs: string[]): { jobs: PulseJob[]; errors: LoadError[] } {
  const jobs: PulseJob[] = [];
  const errors: LoadError[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries.sort()) {
      if (!entry.endsWith(".yaml") && !entry.endsWith(".yml")) continue;
      const path = join(dir, entry);
      let result: ValidationResult;
      try {
        result = loadJobFile(path);
      } catch (error) {
        errors.push({ path, errors: [(error as Error).message] });
        continue;
      }
      if (!result.ok || !result.job) {
        errors.push({ path, errors: result.errors });
        continue;
      }
      if (seen.has(result.job.id)) continue;
      seen.add(result.job.id);
      jobs.push(result.job);
    }
  }
  return { jobs, errors };
}

export function computeNextDue(job: PulseJob, now: number): number | null {
  switch (job.trigger.kind) {
    case "cron":
      return job.trigger.cron ? nextCronRun(job.trigger.cron, now, job.trigger.timezone) : null;
    case "at": {
      const raw = job.trigger.runAt ?? job.trigger.delay;
      return raw ? parseDelayOrAt(raw, now) : null;
    }
    case "interval":
    case "adaptive": {
      const seconds = job.trigger.intervalSec ?? 0;
      return seconds > 0 ? now + seconds * 1000 : null;
    }
    default:
      return null;
  }
}

export function createLoopJob(input: {
  id: string;
  name?: string;
  intervalSec: number;
  prompt: string;
  verifyCommand?: string;
  maxIterations?: number;
  session?: SessionMode;
  sessionId?: string;
  workdir: string;
  expiresAt?: string;
}): PulseJob {
  const steps: StepSpec[] = [
    {
      id: "fix",
      runner: "llm",
      prompt: input.prompt,
      timeoutSec: 900,
      session: input.session ?? (input.sessionId ? "reuse" : "new"),
      sessionId: input.sessionId,
    },
  ];
  if (input.verifyCommand) {
    steps.push({
      id: "verify",
      runner: "shell",
      command: input.verifyCommand,
      dependsOn: ["fix"],
      gate: true,
      timeoutSec: 600,
      retry: { max: 0, backoff: "fixed", onFail: "abort" },
    });
  }
  const raw: unknown = {
    specVersion: SPEC_VERSION,
    id: input.id,
    name: input.name ?? input.id,
    enabled: true,
    trigger: { kind: "interval", intervalSec: input.intervalSec, catchUp: false, overlap: "skip" },
    pipeline: steps,
    guard: {
      maxIterations: input.maxIterations ?? 8,
      expiresAt: input.expiresAt,
      maxConsecutiveFailures: 3,
      maxRunRetries: 0,
    },
    delivery: { silentOnNoop: true, channels: ["session_only", "desktop"] },
    grants: {},
    retention: { history: "30d", artifacts: "7d" },
  };
  const result = validateJob(raw);
  if (!result.ok || !result.job) {
    throw new Error(`内部生成的 loop 任务不合法：${result.errors.join("; ")}`);
  }
  return result.job;
}
