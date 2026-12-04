// The one outbound call the public IP scan is allowed beyond the cloud APIs
// (spec section 0.4): the public Azure Retail Prices API, which needs no
// credentials and is sent nothing about the caller's estate, only a fixed
// filter. Used by `--refresh-prices` and by scripts/generate-azure-prices.ts.
//
// Kept out of the package's `nxip-cli/public-ip` subpath on purpose: that
// subpath promises no network dependencies (spec section 7), so the PR
// Action can import it without pulling in a fetch.

import { AZURE_RETAIL_FILTER, AZURE_RETAIL_PRICES_URL, buildAzurePriceTable, type AzurePriceTable, type AzureRetailItem } from './azure-table.js';

export class PriceRefreshError extends Error {}

export interface FetchAzurePricesOptions {
  fetchImpl?: typeof fetch;
  /** Per request. The API normally answers in well under a second. */
  timeoutMs?: number;
  /** Bounded, per page, for a 429 or a 5xx. */
  retries?: number;
  now?: () => Date;
}

/**
 * Fetches every public IP meter and builds the table. Follows NextPageLink
 * (the API pages at 100 rows and this filter returns several hundred), up
 * to a ceiling, so a misbehaving response cannot loop for ever.
 */
export async function fetchAzurePriceTable(options: FetchAzurePricesOptions = {}): Promise<AzurePriceTable> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const retries = options.retries ?? 2;
  const now = options.now ?? (() => new Date());

  let url: string | undefined = `${AZURE_RETAIL_PRICES_URL}?${new URLSearchParams({ $filter: AZURE_RETAIL_FILTER }).toString()}`;
  const items: AzureRetailItem[] = [];

  for (let page = 0; url; page++) {
    if (page >= 50) throw new PriceRefreshError('Azure Retail Prices API returned more pages than expected; stopped.');
    const body = await getJson(fetchImpl, url, timeoutMs, retries);
    items.push(...(Array.isArray(body.Items) ? (body.Items as AzureRetailItem[]) : []));
    url = typeof body.NextPageLink === 'string' && body.NextPageLink ? body.NextPageLink : undefined;
  }

  const table = buildAzurePriceTable(items, now().toISOString().slice(0, 10));
  // An empty table would cost every Azure address at the fallback with no
  // warning. Better to fail the refresh, which falls back to the bundled
  // table out loud.
  if (Object.keys(table.regions).length === 0) {
    throw new PriceRefreshError('Azure Retail Prices API returned no public IP meters.');
  }
  return table;
}

async function getJson(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
  retries: number
): Promise<{ Items?: unknown; NextPageLink?: unknown }> {
  let lastError = '';
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (response.ok) return (await response.json()) as { Items?: unknown; NextPageLink?: unknown };
      lastError = `HTTP ${response.status}`;
      // A 4xx other than 429 will not improve on a retry.
      if (response.status !== 429 && response.status < 500) break;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (attempt < retries) await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
  }
  throw new PriceRefreshError(`Could not fetch Azure prices (${lastError}).`);
}
