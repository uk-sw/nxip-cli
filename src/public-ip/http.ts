// One GET with a timeout and a bounded retry, for the plain HTTP calls the
// public IP scan makes: the public Azure Retail Prices API, the Azure
// Resource Manager list of VM power states, and the provider range files
// the dangling DNS check reads (AWS ip-ranges.json, Azure Service Tags).
// Every outbound call carries both (AGENTS.md, Security).

export class HttpJsonError extends Error {
  constructor(message: string, readonly status: number | null) {
    super(message);
  }
}

export interface GetJsonOptions {
  fetchImpl?: typeof fetch;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Extra attempts after the first, for a 429, a 5xx or a network failure. */
  retries?: number;
}

export function getJsonWithRetry(url: string, options: GetJsonOptions = {}): Promise<unknown> {
  return getWithRetry(url, options, (response) => response.json());
}

/** The same, for a body that is not JSON (the Azure download page is HTML). */
export function getTextWithRetry(url: string, options: GetJsonOptions = {}): Promise<string> {
  return getWithRetry(url, options, (response) => response.text());
}

async function getWithRetry<T>(url: string, options: GetJsonOptions, read: (response: Response) => Promise<T>): Promise<T> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const retries = options.retries ?? 2;
  let lastError = '';
  let lastStatus: number | null = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetchImpl(url, { headers: options.headers, signal: AbortSignal.timeout(timeoutMs) });
      if (response.ok) return await read(response);
      lastStatus = response.status;
      lastError = `HTTP ${response.status}`;
      // A 4xx other than 429 will not improve on a retry: a 403 is a
      // missing role, not a busy server.
      if (response.status !== 429 && response.status < 500) break;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (attempt < retries) await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
  }
  throw new HttpJsonError(lastError, lastStatus);
}
