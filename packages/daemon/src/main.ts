import { startDaemon } from "./server.ts";

function parseArgs(argv: string[]): { port?: number; home?: string; tickMs?: number } {
  const out: { port?: number; home?: string; tickMs?: number } = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--port") {
      const value = Number(argv[++i]);
      if (Number.isFinite(value)) out.port = value;
    } else if (arg === "--home") {
      out.home = argv[++i];
    } else if (arg === "--tick") {
      const value = Number(argv[++i]);
      if (Number.isFinite(value)) out.tickMs = value;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const port = args.port ?? Number(process.env.PULSE_PORT ?? "8787");
const handle = await startDaemon({ port, home: args.home, tickMs: args.tickMs });
const home = args.home ?? process.env.PULSE_HOME;
if (home) {
  const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "pulsed.pid"), String(process.pid), "utf8");
  process.on("exit", () => {
    try {
      rmSync(join(home, "pulsed.pid"), { force: true });
    } catch {
      void 0;
    }
  });
}
process.stderr.write(`pulsed listening on ${handle.baseUrl} (token file: PULSE_HOME/token)\n`);

const shutdown = async (): Promise<void> => {
  process.stderr.write("pulsed shutting down\n");
  await handle.stop();
  process.exit(0);
};

process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});
