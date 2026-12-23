import { createDshDriver } from "./dsh.ts";
import { createGenericCliDriver } from "./generic.ts";
import { createOpenCodeDriver } from "./opencode.ts";
import type { DriverExec, RunnerDriver } from "./types.ts";

export interface JobDriverSpec {
  driver?: string;
  driverCommand?: string[];
}

export interface DriverSelection {
  driver?: RunnerDriver;
  error?: string;
}

export type BinaryResolver = (bin: string) => string | null;

const defaultResolve: BinaryResolver = (bin) => Bun.which(bin);

export function buildDriverForJob(
  job: JobDriverSpec,
  exec: DriverExec,
  resolve: BinaryResolver = defaultResolve,
): DriverSelection {
  const kind = job.driver ?? "opencode";
  if (kind === "generic-cli") {
    const command = job.driverCommand ?? [];
    const bin = command[0]?.trim();
    if (!bin) return { error: 'driver="generic-cli" 缺少 driverCommand' };
    if (!resolve(bin)) return { error: `driver 可执行文件未找到：${bin}` };
    return { driver: createGenericCliDriver({ exec, template: command }) };
  }
  const bin = kind === "dsh" ? "dsh" : "opencode";
  if (!resolve(bin)) return { error: `driver 可执行文件未找到：${bin}` };
  return {
    driver: kind === "dsh" ? createDshDriver({ exec, bin }) : createOpenCodeDriver({ exec, bin }),
  };
}
