import type { PulseToolService } from "@pulse/core";

export interface HttpServiceOptions {
  baseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
}

export function createHttpToolService(options: HttpServiceOptions): PulseToolService {
  const doFetch = options.fetchImpl ?? fetch;
  const request = async (path: string, init: RequestInit = {}): Promise<unknown> => {
    const response = await doFetch(`${options.baseUrl}${path}`, {
      ...init,
      headers: {
        "content-type": "application/json",
        "x-pulse-token": options.token,
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`daemon ${response.status}: ${text.slice(0, 300)}`);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  };

  return {
    listJobs: () => request("/jobs"),
    createJob: (input) => request("/jobs", { method: "POST", body: JSON.stringify(input) }),
    control: async (input) => {
      if (input.action === "retry") {
        const runId = input.runId ?? "";
        return request(`/runs/${encodeURIComponent(runId)}/retry`, {
          method: "POST",
          body: JSON.stringify({ from: input.from, rerun: input.rerun }),
        });
      }
      if (input.action === "trigger-event") {
        const jobId = input.jobId ?? input.id ?? "";
        return request(`/events/${encodeURIComponent(jobId)}`, {
          method: "POST",
          headers: { "x-pulse-event-source": "mcp" },
        });
      }
      const id = input.id ?? "";
      return request(`/jobs/${encodeURIComponent(id)}/control`, {
        method: "POST",
        body: JSON.stringify({ action: input.action }),
      });
    },
    logs: (id, limit) => request(`/jobs/${encodeURIComponent(id)}/runs?limit=${limit}`),
    doctor: () => request("/doctor"),
  };
}
