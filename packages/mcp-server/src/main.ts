import { createDaemonMcp } from "./index.ts";

const baseUrl = process.env.PULSE_DAEMON_URL ?? "http://127.0.0.1:8787";
const token =
  process.env.PULSE_TOKEN ??
  (await Bun.file(`${process.env.PULSE_HOME ?? ""}/token`).text().catch(() => "")).trim();

if (!token) {
  process.stderr.write("pulse-mcp 需要 PULSE_TOKEN 或 PULSE_HOME/token\n");
  process.exit(2);
}

const { handler } = createDaemonMcp({ baseUrl, token });
let buffer = "";

const write = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const decoder = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  for (;;) {
    const index = buffer.indexOf("\n");
    if (index < 0) break;
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    const response = await handler.handleLine(line);
    if (response) write(response);
  }
}
