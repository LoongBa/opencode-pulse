// @ts-nocheck
/**
 * Pulse TUI 向导 — /pulse 打开本地对话框，零 LLM 填表。
 *
 * 流程：任务形态 → id/名称 → 触发参数 → 前置条件 → 执行内容
 *       → 本地校验 → 可选 LLM 预审 → 创建 → 可选立即首跑。
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const HOME = process.env.PULSE_HOME ?? join(homedir(), ".config", "opencode", "pulse");
const BASE = process.env.PULSE_DAEMON_URL ?? "http://127.0.0.1:8787";

type Draft = {
  mode: "interval-skip" | "interval-now" | "cron" | "manual";
  id: string;
  name: string;
  intervalRaw: string;
  cron: string;
  timezone: string;
  precondition: "none" | "command" | "llm";
  preCommand: string;
  prePrompt: string;
  modelPrimary: string;
  action: "command" | "llm";
  command: string;
  prompt: string;
  verifyCommand: string;
};

function token(): string {
  try {
    return readFileSync(join(HOME, "token"), "utf8").trim();
  } catch {
    return "";
  }
}

async function call(path: string, init: RequestInit = {}): Promise<any> {
  const response = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      "x-pulse-token": token(),
      ...(init.headers ?? {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, ...body };
}

function parseDuration(raw: string): number | null {
  const text = String(raw ?? "").trim().toLowerCase();
  if (/^\d+$/.test(text)) return Number(text);
  const match = /^(\d+)\s*([smh])$/.exec(text);
  if (!match) return null;
  const value = Number(match[1]);
  return match[2] === "s" ? value : match[2] === "m" ? value * 60 : value * 3600;
}

function buildJob(draft: Draft): Record<string, unknown> {
  const trigger: Record<string, unknown> =
    draft.mode === "cron"
      ? { kind: "cron", cron: draft.cron.trim(), timezone: draft.timezone.trim(), catchUp: false, overlap: "skip" }
      : draft.mode === "manual"
        ? { kind: "manual", catchUp: false, overlap: "skip" }
        : { kind: "interval", intervalSec: parseDuration(draft.intervalRaw) ?? 300, catchUp: false, overlap: "skip" };
  const step: Record<string, unknown> =
    draft.action === "llm"
      ? { id: "run", runner: "llm", prompt: draft.prompt, timeoutSec: 1800 }
      : { id: "run", runner: "shell", command: draft.command, timeoutSec: 1800 };
  if (draft.action === "llm" && draft.verifyCommand.trim()) {
    step.verifyCommand = draft.verifyCommand.trim();
  }
  const job: Record<string, unknown> = {
    specVersion: 1,
    id: draft.id.trim(),
    name: (draft.name || draft.id).trim(),
    enabled: true,
    trigger,
    pipeline: [step],
    guard: { maxConsecutiveFailures: 3 },
    delivery: { silentOnNoop: true, channels: ["session_only"] },
    grants: {},
    retention: { history: "30d", artifacts: "7d" },
  };
  if (draft.precondition === "command") {
    job.preGate = { kind: "command", command: draft.preCommand.trim(), triggerOn: "non_zero", timeoutSec: 60 };
  } else if (draft.precondition === "llm") {
    job.preGate = { kind: "llm", prompt: draft.prePrompt.trim(), timeoutSec: 120 };
  }
  if (draft.action === "llm" && draft.modelPrimary) {
    step.model = { primary: draft.modelPrimary };
  }
  return job;
}

function currentModel(api: any): { providerID: string; modelID: string } | undefined {
  try {
    const current = api.route?.current;
    if (current?.name !== "session") return undefined;
    const messages = api.state?.session?.messages(current.params?.sessionID) ?? [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (message?.role === "assistant" && message.modelID && message.providerID) {
        return { providerID: message.providerID, modelID: message.modelID };
      }
    }
  } catch {
    // ignore
  }
  return undefined;
}

async function llmReview(api: any, job: Record<string, unknown>): Promise<{ ok: boolean; issues: string[] }> {
  try {
    const created = await api.client.session.create({ body: { title: "Pulse 预审" } });
    const sessionID = created?.id ?? created?.data?.id;
    if (!sessionID) return { ok: true, issues: ["预审会话创建失败，已跳过"] };
    const model = currentModel(api);
    const prompt = [
      "你是定时任务配置审查器。只输出 JSON，不要解释。",
      "审查下面的 Pulse 任务草稿：cron/interval 是否有效、shell 命令是否清晰可执行、LLM 指令是否明确可验证。",
      '输出格式：{"ok":boolean,"issues":[{"field":string,"severity":"error|warn","message":string}]}',
      "```json",
      JSON.stringify(job, null, 2),
      "```",
    ].join("\n");
    const result = await api.client.session.prompt({
      path: { id: sessionID },
      body: {
        ...(model ? { model } : {}),
        parts: [{ type: "text", text: prompt }],
      },
    });
    const parts = result?.parts ?? result?.data?.parts ?? [];
    const text = parts
      .filter((part: any) => part?.type === "text")
      .map((part: any) => part.text)
      .join("\n");
    const match = /\{[\s\S]*\}/.exec(text);
    if (!match) return { ok: true, issues: ["预审未返回可解析 JSON，已跳过"] };
    const parsed = JSON.parse(match[0]);
    const issues = Array.isArray(parsed.issues)
      ? parsed.issues.map((item: any) => `${item.severity ?? "warn"}: ${item.field ?? "-"} ${item.message ?? ""}`)
      : [];
    return { ok: parsed.ok !== false, issues };
  } catch (error) {
    return { ok: true, issues: [`预审不可用：${(error as Error).message}`] };
  }
}

function startWizard(api: any): void {
  const draft: Draft = {
    mode: "interval-skip",
    id: "",
    name: "",
    intervalRaw: "5m",
    cron: "",
    timezone: "",
    precondition: "none",
    preCommand: "",
    prePrompt: "",
    modelPrimary: "",
    action: "command",
    command: "",
    prompt: "",
    verifyCommand: "",
  };
  const clear = () => api.ui.dialog?.clear?.();
  const select = (title: string, options: any[], onSelect: (value: string) => void) => {
    api.ui.dialog?.replace?.(() =>
      api.ui.DialogSelect({
        title,
        options: options.map((item) => (typeof item === "string" ? { title: item, value: item } : item)),
        onSelect,
        onCancel: clear,
      }),
    );
  };
  const ask = (title: string, placeholder: string, value: string, onConfirm: (value: string) => void) => {
    api.ui.dialog?.replace?.(() =>
      api.ui.DialogPrompt({
        title,
        placeholder,
        value,
        onConfirm,
        onCancel: clear,
      }),
    );
  };

  const finish = async (withReview: boolean, dryRun: boolean) => {
    const job = buildJob(draft);
    const validated = await call("/jobs/validate", { method: "POST", body: JSON.stringify(job) });
    if (!validated.ok) {
      const errors = (validated.errors ?? [validated.error ?? "校验失败"]).join("\n");
      api.ui.dialog?.replace?.(() =>
        api.ui.DialogAlert({
          title: "本地校验失败",
          message: errors,
          onConfirm: () => {
            clear();
            startWizard(api);
          },
        }),
      );
      return;
    }
    const proceed = async () => {
      const created = await call("/jobs", { method: "POST", body: JSON.stringify(job) });
      if (!created.ok) {
        api.ui.dialog?.replace?.(() =>
          api.ui.DialogAlert({
            title: "创建失败",
            message: (created.errors ?? [created.error ?? "未知错误"]).join("\n"),
            onConfirm: clear,
          }),
        );
        return;
      }
      let text = `已创建 ${draft.id}`;
      if (draft.mode === "interval-now") {
        const ran = await call(`/jobs/${encodeURIComponent(draft.id)}/control`, {
          method: "POST",
          body: JSON.stringify({ action: "run" }),
        });
        text += ran.ok ? "，已触发首跑" : `，首跑失败：${ran.error ?? "未知"}`;
      }
      if (dryRun) {
        const dry = await call(`/jobs/${encodeURIComponent(draft.id)}/control`, {
          method: "POST",
          body: JSON.stringify({ action: "dry-run" }),
        });
        text += dry.ok ? "，dry-run 通过" : `，dry-run 失败：${dry.error ?? "未知"}`;
      }
      api.ui.dialog?.replace?.(() =>
        api.ui.DialogAlert({
          title: "Pulse",
          message: text,
          onConfirm: clear,
        }),
      );
    };

    if (!withReview) {
      await proceed();
      return;
    }
    const review = await llmReview(api, job);
    const message = review.issues.length ? review.issues.join("\n") : "预审未发现问题";
    select(`LLM 预审：${review.ok ? "通过" : "有问题"}\n${message}`, [
      { title: "继续创建", value: "go" },
      { title: "重新填写", value: "redo" },
      { title: "取消", value: "cancel" },
    ], (value: string) => {
      if (value === "go") void proceed();
      else if (value === "redo") {
        clear();
        startWizard(api);
      } else clear();
    });
  };

  const askCreateMode = () => {
    select("创建方式", [
      { title: "仅本地校验后创建（推荐先走通）", value: "plain" },
      { title: "本地校验 + LLM 预审后创建（默认）", value: "review" },
      { title: "LLM 预审 + dry-run 后创建", value: "dry" },
    ], (choice: string) => void finish(choice !== "plain", choice === "dry"));
  };

  const modelOptions = (): any[] => {
    const options = [{ title: "跟随默认模型", value: "", description: "不写入 model，由驱动默认策略决定" }];
    try {
      for (const provider of api.state?.provider ?? []) {
        const models = provider?.models ?? {};
        for (const modelID of Object.keys(models)) {
          const info = models[modelID] ?? {};
          options.push({
            title: `${provider.id}/${modelID}`,
            value: `${provider.id}/${modelID}`,
            description: info.name ?? "",
          });
        }
      }
    } catch {
      // ignore
    }
    return options;
  };

  const askModel = (next: () => void) => {
    const options = modelOptions();
    if (options.length <= 1) {
      next();
      return;
    }
    select("选择模型（LLM 执行）", options, (value: string) => {
      draft.modelPrimary = value;
      next();
    });
  };

  const askAction = () => {
    select("执行内容", [
      { title: "具体命令（shell/builtin）", value: "command" },
      { title: "给 LLM 的指令", value: "llm" },
    ], (value: string) => {
      draft.action = value as Draft["action"];
      if (value === "llm") {
        ask("给 LLM 的指令", "例如：修复剩余类型错误，直到 bun test 通过", draft.prompt, (input) => {
          draft.prompt = input;
          ask("验收命令（可空）", "例如：bun test", draft.verifyCommand, (verify) => {
            draft.verifyCommand = verify;
            askModel(askCreateMode);
          });
        });
      } else {
        ask("要执行的命令", "例如：bun test", draft.command, (input) => {
          draft.command = input;
          askCreateMode();
        });
      }
    });
  };

  const askPrecondition = () => {
    select("前置条件", [
      { title: "无", value: "none" },
      { title: "本地判断（命令退出码）", value: "command" },
      { title: "LLM 判断（只输出 PASS/FAIL）", value: "llm" },
    ], (value: string) => {
      if (value === "command") {
        draft.precondition = "command";
        ask("前置命令（非 0 才继续）", "例如：git diff --quiet", draft.preCommand, (input) => {
          draft.preCommand = input;
          askAction();
        });
      } else if (value === "llm") {
        draft.precondition = "llm";
        ask("LLM 前置判断提示词", "要求只输出 PASS 或 FAIL，例如：当前分支有未提交改动吗？有则 PASS", draft.prePrompt, (input) => {
          draft.prePrompt = input;
          askAction();
        });
      } else {
        draft.precondition = "none";
        askAction();
      }
    });
  };

  const askTrigger = () => {
    if (draft.mode === "cron") {
      ask("cron 表达式", "例如：*/10 * * * *", draft.cron, (cron) => {
        draft.cron = cron;
        ask("时区（可空=本机）", "例如：Asia/Shanghai", draft.timezone, (zone) => {
          draft.timezone = zone;
          askPrecondition();
        });
      });
    } else if (draft.mode === "manual") {
      askPrecondition();
    } else {
      ask("间隔", "例如：30s / 5m / 1h", draft.intervalRaw, (raw) => {
        draft.intervalRaw = raw;
        askPrecondition();
      });
    }
  };

  select("Pulse：选择任务形态", [
    { title: "间隔 · 首轮不运行", value: "interval-skip", description: "创建后按间隔到点再跑" },
    { title: "间隔 · 首轮立即运行", value: "interval-now", description: "创建成功后立即触发一次" },
    { title: "定时（cron）", value: "cron" },
    { title: "手动", value: "manual" },
  ], (mode: string) => {
    draft.mode = mode as Draft["mode"];
    ask("任务 id", "小写字母/数字/-，例如：nightly-test", draft.id, (id) => {
      draft.id = id;
      ask("任务名称", "默认同 id", draft.name, (name) => {
        draft.name = name;
        askTrigger();
      });
    });
  });
}

const tui = async (api: any) => {
  if (!api?.keymap?.registerLayer) return;
  api.keymap.registerLayer({
    commands: [
      {
        name: "pulse",
        title: "Pulse 任务向导（对话框）",
        category: "Pulse",
        namespace: "palette",
        run() {
          startWizard(api);
        },
      },
    ],
  });
  try {
    api.command?.register?.(() => [
      {
        title: "Pulse 任务向导（对话框）",
        value: "pulse",
        slash: { name: "pulse" },
        onSelect() {
          startWizard(api);
        },
      },
    ]);
  } catch {
    // legacy API optional
  }
};

export default { id: "pulse-tui", tui };
