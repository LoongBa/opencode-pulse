export interface OcCommandContext {
  sessionId?: string;
  cwd?: string;
  model?: string;
}

export interface OcCommandDefinition {
  name: string;
  description: string;
  handler: (input: string, context: OcCommandContext) => Promise<string>;
}

export interface OcToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (input: Record<string, unknown>, context: OcCommandContext) => Promise<unknown>;
}

export interface OcPluginApi {
  command(definition: OcCommandDefinition): void;
  tool(definition: OcToolDefinition): void;
}

export interface LoopInvocation {
  intervalSec: number;
  prompt: string;
  verifyCommand?: string;
  preGateCommand?: string;
  preGateTriggerOn?: "non_zero" | "zero" | "output_changed";
  maxIterations: number;
  sessionId?: string;
  model?: string;
  idleAware: boolean;
}

const DURATION = /^(\d+)([smh])$/;

export function parseLoopInvocation(input: string): LoopInvocation {
  const tokens = tokenize(input.replace(/^\/loop\s*/, "").trim());
  let verifyCommand: string | undefined;
  let preGateCommand: string | undefined;
  let preGateTriggerOn: "non_zero" | "zero" | "output_changed" = "non_zero";
  let maxIterations = 8;
  let sessionId: string | undefined;
  let model: string | undefined;
  let idleAware = false;
  const rest: string[] = [];
  let intervalRaw = "";
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    if (intervalRaw === "" && DURATION.test(token)) {
      intervalRaw = token;
      continue;
    }
    if (token === "--verify") {
      verifyCommand = tokens[i + 1];
      i += 1;
      continue;
    }
    if (token === "--pregate") {
      preGateCommand = tokens[i + 1];
      i += 1;
      continue;
    }
    if (token === "--pregate-on") {
      const value = tokens[i + 1];
      if (value === "zero" || value === "output_changed" || value === "non_zero") preGateTriggerOn = value;
      i += 1;
      continue;
    }
    if (token === "--max") {
      const value = Number(tokens[i + 1]);
      if (Number.isFinite(value) && value > 0) maxIterations = Math.trunc(value);
      i += 1;
      continue;
    }
    if (token === "--session") {
      sessionId = tokens[i + 1];
      i += 1;
      continue;
    }
    if (token === "--model") {
      model = tokens[i + 1];
      i += 1;
      continue;
    }
    if (token === "--idle") {
      idleAware = true;
      continue;
    }
    rest.push(token);
  }
  if (intervalRaw === "") throw new Error("缺少间隔，例如 /loop 3m --verify \"pnpm test\" 修复报错");
  const match = DURATION.exec(intervalRaw);
  if (!match) throw new Error(`间隔非法：${intervalRaw}`);
  const amount = Number(match[1]);
  const unit = match[2];
  const factor = unit === "s" ? 1 : unit === "m" ? 60 : 3600;
  const prompt = rest.join(" ").trim();
  if (prompt === "") throw new Error("缺少任务描述");
  const invocation: LoopInvocation = { intervalSec: amount * factor, prompt, maxIterations, idleAware };
  if (verifyCommand) invocation.verifyCommand = verifyCommand;
  if (preGateCommand) {
    invocation.preGateCommand = preGateCommand;
    invocation.preGateTriggerOn = preGateTriggerOn;
  }
  if (sessionId) invocation.sessionId = sessionId;
  if (model) invocation.model = model;
  return invocation;
}

function tokenize(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (const char of input) {
    if (quote) {
      if (char === quote) {
        quote = null;
        continue;
      }
      current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current !== "") {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (current !== "") tokens.push(current);
  return tokens;
}
