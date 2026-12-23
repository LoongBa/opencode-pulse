import type { PulseJob } from "./types.ts";

export type DriverKind = "opencode" | "dsh" | "generic-cli";

export function driverKindOf(job: PulseJob): DriverKind {
  return job.driver ?? "opencode";
}

export function collectDriverBinaries(job: PulseJob): string[] {
  const kind = driverKindOf(job);
  if (kind === "generic-cli") {
    const bin = job.driverCommand?.[0]?.trim();
    return bin ? [bin] : [];
  }
  return [kind === "dsh" ? "dsh" : "opencode"];
}
