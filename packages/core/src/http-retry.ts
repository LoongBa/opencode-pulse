export interface RetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  retryStatuses?: number[];
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_RETRY_STATUSES = [502, 503, 504];

function isRetryable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|fetch failed|socket hang up|Unable to connect/i.test(message);
}

/**
 * 对「幂等」的本地 daemon 请求做有限重试：仅网络层错误与 502/503/504，
 * 不重试 4xx（鉴权/参数错误重试无意义），也不重试 500（可能已产生副作用）。
 * 调用方必须保证幂等（spawn 走幂等键、inbox 可重复、tasks/receipts 只读）。
 */
export async function fetchWithRetry(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit = {},
  options: RetryOptions = {},
): Promise<Response> {
  const attempts = Math.max(1, options.attempts ?? 3);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 200);
  const retryStatuses = options.retryStatuses ?? DEFAULT_RETRY_STATUSES;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let lastError: unknown = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetchImpl(url, init);
      if (!retryStatuses.includes(response.status) || attempt === attempts) return response;
      lastError = new Error(`daemon ${response.status}`);
    } catch (error) {
      lastError = error;
      if (!isRetryable(error) || attempt === attempts) throw error;
    }
    await sleep(baseDelayMs * attempt);
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
