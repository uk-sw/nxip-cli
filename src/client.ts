import type {
  AddressStatus,
  AddressFamily,
  ApiPage,
  NxipAddress,
  NxipAddressBody,
  NxipCreatedSubnet,
  NxipDnsUpload,
  NxipDnsUploadResult,
  NxipKeySelf,
  NxipLookupResult,
  NxipPool,
  NxipPoolBody,
  NxipPoolDetail,
  NxipPoolForecast,
  NxipProposal,
  NxipProposalOperation,
  NxipProposalStatus,
  NxipPublicAddressUpload,
  NxipPublicAddressUploadResult,
  NxipSearchResult,
  NxipSubnet,
  NxipSubnetBody,
  NxipUsage,
  PreviewResult,
} from './types.js';

export interface NxipClientOptions {
  apiKey: string;
  baseUrl: string;
  /**
   * The customer organization this run acts on, sent as x-nxip-organization
   * on every request (docs/specs/msp-tenancy-phase2.md Part C, mirroring
   * phase 1's ACTING_ON_BEHALF_HEADER in the API). Unset means the key's own
   * organization, exactly as before this option existed - request() below
   * only ever sends the header when this is set, never as an empty value.
   */
  organizationId?: string;
  /**
   * Abort a request that has not answered within this many milliseconds.
   * Unset means no limit, which is what plan and apply have always had. The
   * MCP server sets one: an agent waiting on a hung request has no Ctrl+C,
   * so a stalled network should come back as an error it can report.
   */
  timeoutMs?: number;
}

// x-api-key, not Authorization: Bearer. client.go in terraform-provider-nxip
// documents that this API was once authenticated with the wrong header
// until its own HTTP client got centralized - worth not repeating here.
const API_KEY_HEADER = 'x-api-key';

// Names the customer organization a request acts on behalf of. See
// ACTING_ON_BEHALF_HEADER in net-saas-monorepo apps/api/src/middleware/
// auth.ts: the API resolves and enforces it, this client only ever names
// a target.
const ORGANIZATION_HEADER = 'x-nxip-organization';

/**
 * Resolves API key/URL/organization the same way terraform-provider-nxip's
 * provider.go and nxip-terraform-plan-action resolve key/URL: an explicit
 * flag wins, falling back to NXIP_API_KEY/NXIP_URL/NXIP_ORGANIZATION env
 * vars, then https://nxip.dev for the URL - so a NXIP_API_KEY already set
 * for the Terraform provider works here too.
 *
 * The key is trimmed once, here. A key read with `$(cat key.txt)` or pasted
 * into a config file often carries a trailing newline; fetch strips that
 * from the header anyway, so trimming changes nothing on the wire. What it
 * does change is that the value sent and the value the MCP server scrubs
 * from its output are the same string, rather than differing by whitespace.
 * The organization id is trimmed for the same reason, though unlike the key
 * it is never a secret and is never scrubbed.
 *
 * organizationId is left off the returned object entirely when it resolves
 * to nothing (rather than set to undefined), so a plain object-equality
 * check on the result still sees just apiKey and baseUrl when no
 * organization was given, and so request() below can tell "set" from
 * "unset" with a single truthiness check.
 */
/** The production API, used when neither --url nor NXIP_URL is given. */
export const DEFAULT_BASE_URL = 'https://nxip.dev';

export function resolveClientOptions(flagApiKey?: string, flagUrl?: string, flagOrganization?: string): NxipClientOptions {
  const apiKey = (flagApiKey || process.env.NXIP_API_KEY || '').trim();
  const baseUrl = (flagUrl || process.env.NXIP_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const organizationId = (flagOrganization || process.env.NXIP_ORGANIZATION || '').trim();
  return { apiKey, baseUrl, ...(organizationId ? { organizationId } : {}) };
}

export class NxipApiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'NxipApiError';
  }
}

/**
 * The API's schema-validation 400 says only "Payload validation failed." and
 * puts what actually failed in issues[] (see setErrorHandler in the API's
 * app.ts). Dropping issues[] leaves the caller, often an agent deciding what
 * to change, with nothing to act on, so they are folded into the message.
 */
function withIssues(message: string, issues: unknown): string {
  if (!Array.isArray(issues) || issues.length === 0) return message;
  const details = issues
    .map((issue) => {
      const { field, message: issueMessage } = (issue ?? {}) as { field?: unknown; message?: unknown };
      // instancePath-style fields arrive as "/prefixLength"; the slash is noise.
      const name = typeof field === 'string' ? field.replace(/^\//, '') : '';
      const text = typeof issueMessage === 'string' ? issueMessage : 'invalid';
      return name && name !== 'unknown' ? `${name}: ${text}` : text;
    })
    .join('; ');
  return `${message.replace(/\.$/, '')}: ${details}`;
}

/**
 * POST /v1/proposals answers 422 with one outcome per operation, and only
 * those outcomes say what to change: the top-level message just counts
 * failures. Folded into the message for the same reason as withIssues, so
 * an agent sees "operation 2 (create_subnet): no-pool: ..." and can fix it.
 */
function withOperationOutcomes(message: string, operations: unknown): string {
  if (!Array.isArray(operations)) return message;
  const failed = operations
    .map((outcome) => (outcome ?? {}) as { index?: unknown; type?: unknown; wouldSucceed?: unknown; reason?: unknown; message?: unknown })
    .filter((outcome) => outcome.wouldSucceed === false)
    .map((outcome) => {
      const position = typeof outcome.index === 'number' ? `operation ${outcome.index + 1}` : 'an operation';
      return `${position} (${String(outcome.type)}): ${String(outcome.reason)}: ${String(outcome.message)}`;
    });
  return failed.length > 0 ? `${message} ${failed.join(' ')}` : message;
}

// How many times a 429 is retried before its own message is surfaced, and
// the longest single wait. The API's limits are per minute (a per-IP layer
// and a per-organization, tier-aware one, both in its app.ts), so a minute
// always reaches a fresh window and a longer Retry-After is not believed.
// Three retries means a run that keeps hitting the limit still ends, with
// the API's own words, within about three minutes.
export const MAX_RATE_LIMIT_RETRIES = 3;
export const MAX_RATE_LIMIT_WAIT_MS = 60_000;

/**
 * How long a 429's Retry-After asks for, in milliseconds, capped at
 * MAX_RATE_LIMIT_WAIT_MS. The header may be whole seconds or an HTTP date
 * (RFC 9110 section 10.2.3); the API sends seconds, but a proxy in front of
 * it may not. A missing or unreadable header waits the full cap: the windows
 * are a minute long, so a shorter guess would most likely spend an attempt
 * on another 429.
 */
export function retryAfterMs(header: string | null, now: number = Date.now()): number {
  const value = header?.trim() ?? '';
  if (/^\d+$/.test(value)) return Math.min(Number(value) * 1000, MAX_RATE_LIMIT_WAIT_MS);
  const at = Date.parse(value);
  if (value !== '' && !Number.isNaN(at)) return Math.min(Math.max(at - now, 0), MAX_RATE_LIMIT_WAIT_MS);
  return MAX_RATE_LIMIT_WAIT_MS;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Every API call goes through here, and a 429 is the one thing retried.
 *
 * Retrying a create is safe on a 429 and on nothing else. Both of the API's
 * rate-limit layers reject before any route handler runs (onRequest and
 * preHandler hooks, confirmed in the weft triage, item 1), so a 429 means
 * nothing was allocated and the same POST can be sent again. A timeout or a
 * 5xx on a create gives no such guarantee: the block may have been committed
 * after the client stopped listening, and a blind retry would allocate a
 * second one. Those stay errors until the API accepts an idempotency key.
 *
 * Each wait is announced on stderr, never stdout: `tree --json` and the MCP
 * server use stdout for a document or a protocol, and a pause with no
 * explanation looks like a hang.
 */
async function request<T>(
  options: NxipClientOptions,
  path: string,
  body: unknown,
  method: 'GET' | 'POST' = 'POST'
): Promise<T> {
  for (let retry = 0; ; retry++) {
    const response = await fetch(`${options.baseUrl}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        [API_KEY_HEADER]: options.apiKey,
        // Sent only when a customer organization was actually resolved, never
        // as an empty string: an empty header would ask the API to act on
        // behalf of "" rather than leaving the caller's own organization alone.
        ...(options.organizationId ? { [ORGANIZATION_HEADER]: options.organizationId } : {}),
      },
      body: method === 'GET' ? undefined : JSON.stringify(body),
      signal: options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined,
    });

    if (response.status === 429 && retry < MAX_RATE_LIMIT_RETRIES) {
      // Read and discarded so the connection is released before the wait.
      await response.text().catch(() => undefined);
      const waitMs = retryAfterMs(response.headers.get('retry-after'));
      console.error(
        `nxip: rate limited by the API (HTTP 429). Waiting ${Math.ceil(waitMs / 1000)}s before retrying ${method} ${path} (retry ${retry + 1} of ${MAX_RATE_LIMIT_RETRIES}).`
      );
      await sleep(waitMs);
      continue;
    }

    return parseResponse<T>(response);
  }
}

/**
 * The body of a final response. A 429 that has used up its retries lands
 * here like any other error status, so the caller sees the API's own
 * message ("Rate limit exceeded, retry in 57 seconds"), not one of ours.
 */
async function parseResponse<T>(response: Response): Promise<T> {
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = text.length > 0 ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }

  if (!response.ok) {
    const message =
      parsed && typeof parsed === 'object' && 'message' in parsed
        ? withOperationOutcomes(
            withIssues(String((parsed as { message: unknown }).message), (parsed as { issues?: unknown }).issues),
            (parsed as { operations?: unknown }).operations
          )
        : text || `nxip API returned unexpected status ${response.status}`;
    throw new NxipApiError(response.status, message);
  }

  return parsed as T;
}

/**
 * Calls POST /v1/subnets/preview. A non-200 here means the request itself
 * couldn't be evaluated (bad key, malformed body) - a genuine failure,
 * distinct from a 200 with wouldSucceed: false, which is a successfully
 * computed "no" (pool full, tier limit, etc).
 */
export function previewSubnet(options: NxipClientOptions, body: NxipSubnetBody): Promise<PreviewResult> {
  return request<PreviewResult>(options, '/v1/subnets/preview', body);
}

/** Calls the real POST /v1/subnets - only ever invoked after a preview came back wouldSucceed: true. */
export function createSubnet(options: NxipClientOptions, body: NxipSubnetBody): Promise<NxipCreatedSubnet> {
  return request(options, '/v1/subnets', body);
}

/** Calls POST /v1/pools. Pools have no preview endpoint, unlike subnets. */
export function createPool(options: NxipClientOptions, body: NxipPoolBody): Promise<NxipPool> {
  return request(options, '/v1/pools', body);
}

/**
 * POST /v1/public/addresses: one cloud scope's public addresses and
 * prefixes, replacing what nxip held for that scope. Sent only by
 * `--upload` (docs/specs/public-address-inventory.md, section 3.1).
 */
export function uploadPublicAddresses(options: NxipClientOptions, body: NxipPublicAddressUpload): Promise<NxipPublicAddressUploadResult> {
  return request(options, '/v1/public/addresses', body);
}

/** POST /v1/public/dns: one DNS scope's records, replacing that scope the same way. */
export function uploadDnsRecords(options: NxipClientOptions, body: NxipDnsUpload): Promise<NxipDnsUploadResult> {
  return request(options, '/v1/public/dns', body);
}

// A ceiling that exists only so a paging bug cannot loop forever. It is far
// above any real estate; being told the limit was hit beats a truncated read.
const MAX_POOL_PAGES = 100;

/**
 * Reads every page of a paginated list route, 100 at a time.
 *
 * Deliberately not the GUI's fetchAllPages, which stops silently at a
 * maxPages ceiling. A dashboard showing 1,000 of 1,200 pools is merely
 * incomplete; plan and apply reading 1,000 of 1,200 would report "will
 * create" for a pool that exists and skip overlap checks against the rest,
 * and a tree missing subnets would draw their space as free. So the ceiling
 * throws rather than truncates: wrong loudly beats wrong quietly.
 */
async function readAllPages<T>(options: NxipClientOptions, path: string, tooMany: string): Promise<T[]> {
  const items: T[] = [];
  let page = 1;

  while (page <= MAX_POOL_PAGES) {
    const response = await request<{ data: T[]; meta?: { totalPages?: number } }>(
      options,
      `${path}?limit=100&page=${page}`,
      undefined,
      'GET'
    );
    items.push(...(response.data ?? []));

    const totalPages = response.meta?.totalPages;
    // An API that stops reporting totalPages must not silently become a
    // single-page read again, which is the bug this replaces.
    if (typeof totalPages !== 'number') break;
    if (page >= totalPages) return items;
    page += 1;
  }

  throw new NxipApiError(0, tooMany);
}

/**
 * Lists existing pools so a plan can distinguish "will be created" from
 * "already there". There is no pool preview endpoint, so this read is the
 * only way to say anything truthful about a pool before applying it.
 */
export function listPools(options: NxipClientOptions): Promise<NxipPool[]> {
  return readAllPages<NxipPool>(
    options,
    '/v1/pools',
    `This organization has more than ${MAX_POOL_PAGES * 100} pools, which nxip cannot read in one plan. ` +
      'Please open an issue: this limit is arbitrary and can be raised.'
  );
}

/**
 * Every pool with its utilization, and every subnet, for `nxip tree`. Both
 * are complete reads: a tree drawn from the first page would show real
 * subnets as free space, which is a wrong answer rather than a short one.
 * GET /v1/subnets has no pool filter, so the tree reads the whole
 * organization once and groups by ipPoolId itself.
 */
export function listAllPoolDetails(options: NxipClientOptions): Promise<NxipPoolDetail[]> {
  return readAllPages<NxipPoolDetail>(
    options,
    '/v1/pools',
    `This organization has more than ${MAX_POOL_PAGES * 100} pools, which nxip cannot read in one tree. ` +
      'Please open an issue: this limit is arbitrary and can be raised.'
  );
}

export function listAllSubnets(options: NxipClientOptions): Promise<NxipSubnet[]> {
  return readAllPages<NxipSubnet>(
    options,
    '/v1/subnets',
    `This organization has more than ${MAX_POOL_PAGES * 100} subnets, which nxip cannot read in one tree. ` +
      'Please open an issue: this limit is arbitrary and can be raised.'
  );
}

/**
 * Encodes a client-supplied id for use as one path segment. Without this an
 * id of `x/../../organizations/usage` would address a different route than
 * the one the caller asked for. The API would still authorise whatever it
 * reached, but a tool must only ever call the endpoint it names.
 *
 * Encoding alone is not enough: "." and ".." survive encodeURIComponent and
 * fetch then collapses them as dot segments. Ids that could do that are
 * refused earlier, by the MCP tool input schemas (see idSchema in mcp.ts),
 * so no request is made at all.
 */
function segment(id: string): string {
  return encodeURIComponent(id);
}

/** Appends only the query parameters actually given, so an absent filter is never sent as `?region=undefined`. */
function withQuery(path: string, query: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  const encoded = params.toString();
  return encoded ? `${path}?${encoded}` : path;
}

// The helpers below each call exactly one endpoint and return its body
// untouched. Unlike listPools above, they read one page at a time: paging is
// left to the caller, who can see meta.totalPages and ask for the next one.

export interface PageQuery {
  page?: number;
  limit?: number;
}

/**
 * GET /v1/pools, one page. `family` is deliberately not offered: the route's
 * query schema accepts it, but the handler never applies it, so passing it
 * would look like a filter while returning every family.
 */
export function listPoolsPage(
  options: NxipClientOptions,
  query: PageQuery & { environment?: string; region?: string } = {}
): Promise<ApiPage<NxipPoolDetail>> {
  return request(options, withQuery('/v1/pools', { ...query }), undefined, 'GET');
}

/** GET /v1/pools/:id */
export function getPool(options: NxipClientOptions, id: string): Promise<NxipPoolDetail> {
  return request(options, `/v1/pools/${segment(id)}`, undefined, 'GET');
}

/** GET /v1/pools/forecast */
export function forecastPools(options: NxipClientOptions): Promise<NxipPoolForecast> {
  return request(options, '/v1/pools/forecast', undefined, 'GET');
}

/** GET /v1/subnets, one page. */
export function listSubnets(
  options: NxipClientOptions,
  query: PageQuery & { environment?: string; region?: string; family?: AddressFamily } = {}
): Promise<ApiPage<NxipSubnet>> {
  return request(options, withQuery('/v1/subnets', { ...query }), undefined, 'GET');
}

/** GET /v1/subnets/:id */
export function getSubnet(options: NxipClientOptions, id: string): Promise<NxipSubnet> {
  return request(options, `/v1/subnets/${segment(id)}`, undefined, 'GET');
}

/** GET /v1/subnets/:id/addresses, one page. */
export function listAddresses(
  options: NxipClientOptions,
  subnetId: string,
  query: PageQuery & { status?: AddressStatus } = {}
): Promise<ApiPage<NxipAddress>> {
  return request(options, withQuery(`/v1/subnets/${segment(subnetId)}/addresses`, { ...query }), undefined, 'GET');
}

/** POST /v1/subnets/:id/addresses. Registers the address given; the API never picks one. */
export function createAddress(options: NxipClientOptions, subnetId: string, body: NxipAddressBody): Promise<NxipAddress> {
  return request(options, `/v1/subnets/${segment(subnetId)}/addresses`, body);
}

/** GET /v1/lookup */
export function lookupIp(options: NxipClientOptions, ip: string): Promise<NxipLookupResult> {
  return request(options, withQuery('/v1/lookup', { ip }), undefined, 'GET');
}

/** GET /v1/search */
export function search(options: NxipClientOptions, q: string, limit?: number): Promise<NxipSearchResult> {
  return request(options, withQuery('/v1/search', { q, limit }), undefined, 'GET');
}

/** GET /v1/organizations/usage */
export function getUsage(options: NxipClientOptions): Promise<NxipUsage> {
  return request(options, '/v1/organizations/usage', undefined, 'GET');
}

/**
 * True if the key's own organization has at least one customer, i.e. it
 * could act on behalf of someone if --organization/NXIP_ORGANIZATION were
 * set. `limit=1` is all this needs: it only ever asks "any at all?", never
 * "how many?" or "which ones?". Never opted in to x-nxip-organization on the
 * API side (docs/specs/msp-tenancy-phase1.md), which is fine here since this
 * is only ever called when organizationId is unset, so options never carries
 * a header for this call to send.
 *
 * Used only to decide whether to print the "Target: your own organization"
 * line (see resolveTargetLine below) - never to gate a request, since acting
 * on behalf is resolved by the API itself, not guessed at here.
 */
export async function hasCustomerOrganizations(options: NxipClientOptions): Promise<boolean> {
  const response = await request<{ data: unknown[] }>(options, '/v1/organizations/children?limit=1', undefined, 'GET');
  return (response.data ?? []).length > 0;
}

/**
 * The line plan, apply and mcp each print to say which organization a run
 * targets (docs/specs/msp-tenancy-phase2.md Part C). Centralized here
 * because all three need the exact same rule, not just the same words:
 *
 * - organizationId set: always names it, with no network call.
 * - organizationId unset: one best-effort call decides whether the key's
 *   own organization has customers. If it does, the line points at
 *   --organization; if it does not, or the call fails for any reason
 *   (wrong role, network error, timeout), undefined is returned and nothing
 *   is printed. This check is advisory only and must never block or fail a
 *   plan, apply or mcp startup - hence the blanket catch.
 */
export async function resolveTargetLine(options: NxipClientOptions): Promise<string | undefined> {
  if (options.organizationId) {
    return `Target: customer organization ${options.organizationId}`;
  }
  try {
    if (await hasCustomerOrganizations(options)) {
      return 'Target: your own organization. Pass --organization to manage a customer.';
    }
  } catch {
    // Advisory only: a failed check prints nothing, same as no customers.
  }
  return undefined;
}

/**
 * GET /v1/api-keys/self: what the calling key is allowed to do.
 *
 * Always sent without x-nxip-organization, even when an organization is
 * set. The route describes the key, which belongs to its own organization
 * whatever it is acting on, and like every API key route it answers 400 to
 * the header (docs/specs/agent-change-proposals.md, amendment 4).
 */
export function describeKey(options: NxipClientOptions): Promise<NxipKeySelf> {
  const { organizationId: _ignored, ...ownOrganization } = options;
  return request(ownOrganization, '/v1/api-keys/self', undefined, 'GET');
}

/** POST /v1/proposals. Creates nothing but the proposal; a person approves it. */
export function proposeChanges(
  options: NxipClientOptions,
  body: { reason?: string; operations: NxipProposalOperation[] }
): Promise<NxipProposal> {
  return request(options, '/v1/proposals', body);
}

/** GET /v1/proposals/:id */
export function getProposal(options: NxipClientOptions, id: string): Promise<NxipProposal> {
  return request(options, `/v1/proposals/${segment(id)}`, undefined, 'GET');
}

/** GET /v1/proposals, one page. */
export function listProposals(
  options: NxipClientOptions,
  query: PageQuery & { status?: NxipProposalStatus } = {}
): Promise<ApiPage<NxipProposal>> {
  return request(options, withQuery('/v1/proposals', { ...query }), undefined, 'GET');
}
