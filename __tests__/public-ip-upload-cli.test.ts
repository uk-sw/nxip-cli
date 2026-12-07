import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PublicIpDiscovery } from '../src/public-ip/discovery/types.js';
import type { DnsDiscovery } from '../src/public-ip/dns/types.js';

// --upload and --no-dns through the real command (index.ts runs main() on
// import, as in public-ip-cli.test.ts). Every cloud read is mocked, the
// provider ranges come from a stub, and fetch is stubbed, so the only
// "network" is a recording of what would have been sent to nxip. No test
// reaches nxip.dev, AWS or Azure.

const ACCOUNT = '111122223333';

const state = vi.hoisted(() => ({
  addresses: null as unknown as PublicIpDiscovery,
  dns: null as unknown as DnsDiscovery,
  addressCalls: 0,
  dnsCalls: 0,
  networks: [{ id: 'vpc-1', name: 'prod', region: 'eu-west-2', cidrs: ['10.0.0.0/16'] }],
}));

vi.mock('../src/public-ip/discovery/aws.js', () => ({
  discoverAwsPublicIps: vi.fn(async () => {
    state.addressCalls++;
    return state.addresses;
  }),
}));
vi.mock('../src/public-ip/dns/route53.js', () => ({
  discoverRoute53Records: vi.fn(async () => {
    state.dnsCalls++;
    return state.dns;
  }),
}));
vi.mock('../src/public-ip/dns/azure-dns.js', () => ({
  discoverAzureDnsRecords: vi.fn(async () => ({ records: [], scopes: [], warnings: [] })),
}));
vi.mock('../src/public-ip/dns/ranges.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/public-ip/dns/ranges.js')>()),
  fetchProviderPrefixes: vi.fn(async () => ['18.130.0.0/16']),
}));
vi.mock('../src/aws.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/aws.js')>()),
  discoverAws: vi.fn(async () => ({ provider: 'aws', account: ACCOUNT, regions: ['eu-west-2'], networks: state.networks, subnets: [] })),
}));

const base = { vpcOrVnet: null, subnet: null, byoip: false, tags: {}, attachedTo: null, scope: ACCOUNT, region: 'eu-west-2', cloud: 'aws' } as const;
const ADDRESSES: PublicIpDiscovery = {
  records: [
    { ...base, publicIp: '18.130.0.1', kind: 'eip', resourceId: 'eipalloc-idle', status: 'idle', priceKey: 'aws:ipv4' },
    { ...base, publicIp: '18.130.0.2', kind: 'auto_assigned', resourceId: 'eni-1', status: 'in_use', priceKey: 'aws:ipv4' },
  ],
  prefixes: [],
  autoAssignSubnets: [],
  warnings: [],
  scopes: [{ cloud: 'aws', scope: ACCOUNT, problem: null }],
};
const DNS: DnsDiscovery = {
  records: [
    { provider: 'route53', scope: ACCOUNT, zoneName: 'example.com', zoneId: 'Z1', name: 'old.example.com', type: 'A', target: '18.130.9.9', aliasTarget: null, ttl: 300 },
  ],
  scopes: [{ provider: 'route53', scope: ACCOUNT, problem: null }],
  warnings: [],
};

interface Sent {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
  signal: AbortSignal | undefined;
}

describe('--upload', () => {
  const originalArgv = process.argv;
  const originalCwd = process.cwd();
  const originalKey = process.env.NXIP_API_KEY;
  const originalUrl = process.env.NXIP_URL;
  let stdout = '';
  let stderr = '';
  let sent: Sent[] = [];
  let answer: (request: Sent) => Response;

  const counts = (received: number) => ({ received, added: received, stillPresent: 0, reappeared: 0, markedGone: 0 });
  const accept = (request: Sent): Response => {
    if (request.method === 'GET') return new Response(JSON.stringify({ data: [], meta: { limit: 1, nextCursor: null } }), { status: 200 });
    const body = request.body as { cloud?: string; provider?: string; scope: string; addresses?: unknown[]; prefixes?: unknown[]; records?: unknown[] };
    return request.url.endsWith('/v1/public/dns')
      ? new Response(JSON.stringify({ provider: body.provider, scope: body.scope, ...counts(body.records?.length ?? 0), uploadedAt: '2026-12-07T00:00:00.000Z' }))
      : new Response(JSON.stringify({ cloud: body.cloud, scope: body.scope, addresses: counts(body.addresses?.length ?? 0), prefixes: counts(body.prefixes?.length ?? 0), uploadedAt: '2026-12-07T00:00:00.000Z' }));
  };

  beforeEach(() => {
    state.addresses = ADDRESSES;
    state.dns = DNS;
    state.addressCalls = 0;
    state.dnsCalls = 0;
    stdout = '';
    stderr = '';
    sent = [];
    answer = accept;
    delete process.env.NXIP_API_KEY;
    process.env.NXIP_URL = 'http://nxip.test';
    process.chdir(mkdtempSync(join(tmpdir(), 'nxip-upload-cli-')));
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      const request = { method: init.method ?? 'GET', url, headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : null, signal: init.signal ?? undefined };
      sent.push(request);
      return answer(request);
    }));
  });

  afterEach(() => {
    process.argv = originalArgv;
    process.chdir(originalCwd);
    process.exitCode = undefined;
    if (originalKey === undefined) delete process.env.NXIP_API_KEY;
    else process.env.NXIP_API_KEY = originalKey;
    if (originalUrl === undefined) delete process.env.NXIP_URL;
    else process.env.NXIP_URL = originalUrl;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function run(args: string[]): Promise<number> {
    process.argv = ['node', 'nxip', ...args];
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void (stdout += `${a.join(' ')}\n`));
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void (stderr += `${a.join(' ')}\n`));
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => ((stdout += String(chunk)), true));
    await import('../src/index.js');
    await new Promise((resolve) => setTimeout(resolve, 100));
    return Number(process.exitCode ?? 0);
  }

  const posts = () => sent.filter((r) => r.method === 'POST');

  it('without --upload, sends nothing to nxip', async () => {
    expect(await run(['public-ips', 'aws'])).toBe(0);
    expect(sent).toEqual([]);
  });

  it('public-ips --upload sends one payload per scope with the key, then the counts and the dashboard link', async () => {
    expect(await run(['public-ips', 'aws', '--upload', '--api-key', 'key-from-flag'])).toBe(0);
    expect(posts().map((r) => r.url)).toEqual(['http://nxip.test/v1/public/addresses', 'http://nxip.test/v1/public/dns']);
    expect(posts().every((r) => r.headers['x-api-key'] === 'key-from-flag')).toBe(true);
    expect(posts()[0]?.body).toMatchObject({ cloud: 'aws', scope: ACCOUNT, prefixes: [] });
    expect((posts()[0]?.body?.addresses as unknown[]).length).toBe(2);
    expect(posts()[1]?.body).toEqual({ provider: 'route53', scope: ACCOUNT, records: [{ zoneName: 'example.com', zoneId: 'Z1', name: 'old.example.com', type: 'A', target: '18.130.9.9', aliasTarget: null, ttl: 300 }] });
    expect(stderr).toContain(`aws ${ACCOUNT}: 2 addresses (2 added), 0 prefixes`);
    expect(stderr).toContain(`route53 ${ACCOUNT}: 1 DNS record (1 added)`);
    expect(stderr).toContain('See it in the dashboard: https://app.nx-ip.com');
  });

  it('gives every call it makes a timeout, the target-line check included', async () => {
    expect(await run(['public-ips', 'aws', '--upload', '--api-key', 'k'])).toBe(0);
    expect(sent.find((r) => r.method === 'GET')?.url).toContain('/v1/organizations/children');
    expect(sent.every((r) => r.signal !== undefined)).toBe(true);
  });

  it('reads the key from NXIP_API_KEY, as plan and apply do', async () => {
    process.env.NXIP_API_KEY = 'key-from-env';
    expect(await run(['public-ips', 'aws', '--upload'])).toBe(0);
    expect(posts().every((r) => r.headers['x-api-key'] === 'key-from-env')).toBe(true);
  });

  it('refuses --upload without a key before reading any cloud', async () => {
    expect(await run(['public-ips', 'aws', '--upload'])).toBe(1);
    expect(stderr).toContain('--upload needs an API key. Set NXIP_API_KEY, or pass --api-key.');
    expect(state.addressCalls).toBe(0);
    expect(sent).toEqual([]);
  });

  it('refuses --upload with --region, which would upload part of an account', async () => {
    expect(await run(['public-ips', 'aws', '--upload', '--api-key', 'k', '--region', 'eu-west-2'])).toBe(1);
    expect(stderr).toContain('cannot be combined with --region');
    expect(state.addressCalls).toBe(0);
  });

  it('prints a 402 verbatim and exits 1', async () => {
    const message = 'Free tier allows 50 observed public addresses. Upgrade at https://nx-ip.com/pricing.';
    answer = (request) =>
      request.method === 'POST' && request.url.endsWith('/v1/public/addresses')
        ? new Response(JSON.stringify({ statusCode: 402, error: 'Payment Required', message }), { status: 402 })
        : accept(request);
    expect(await run(['public-ips', 'aws', '--upload', '--api-key', 'k'])).toBe(1);
    expect(stderr).toContain(`aws ${ACCOUNT}: refused by nxip (HTTP 402): ${message}`);
    expect(stderr).toContain('Upload incomplete');
  });

  it('a failed upload exits 1 even with --fail-on-idle and idle addresses', async () => {
    answer = (request) => (request.method === 'POST' ? new Response(JSON.stringify({ message: 'Invalid API key' }), { status: 401 }) : accept(request));
    expect(await run(['public-ips', 'aws', '--upload', '--api-key', 'k', '--fail-on-idle'])).toBe(1);
  });

  it('refuses a scope not read whole and exits 1, sending nothing for it', async () => {
    state.addresses = { ...ADDRESSES, scopes: [{ cloud: 'aws', scope: ACCOUNT, problem: '1 region could not be read (ap-east-1)' }] };
    expect(await run(['public-ips', 'aws', '--upload', '--api-key', 'k'])).toBe(1);
    expect(posts().map((r) => r.url)).toEqual(['http://nxip.test/v1/public/dns']);
    expect(stderr).toContain(`aws ${ACCOUNT}: not uploaded: 1 region could not be read (ap-east-1)`);
  });

  it('--no-dns reads no DNS and uploads none', async () => {
    expect(await run(['public-ips', 'aws', '--upload', '--api-key', 'k', '--no-dns'])).toBe(0);
    expect(state.dnsCalls).toBe(0);
    expect(posts().map((r) => r.url)).toEqual(['http://nxip.test/v1/public/addresses']);
  });

  it('keeps stdout a clean JSON document under --format json', async () => {
    expect(await run(['public-ips', 'aws', '--upload', '--api-key', 'k', '--format', 'json'])).toBe(0);
    expect(JSON.parse(stdout).dns.possiblyDangling[0]).toMatchObject({ name: 'old.example.com', rangeCloud: 'aws' });
  });

  it('shows the possibly dangling section in a plain scan, uploading nothing', async () => {
    expect(await run(['public-ips', 'aws'])).toBe(0);
    expect(stdout).toContain('Possibly dangling DNS');
    expect(stdout).toContain('old.example.com A');
  });

  it('scan --upload uploads the public IP part', async () => {
    expect(await run(['scan', 'aws', '--upload', '--api-key', 'k'])).toBe(0);
    expect(stdout).toContain('vpc-1');
    expect(posts().map((r) => r.url)).toEqual(['http://nxip.test/v1/public/addresses', 'http://nxip.test/v1/public/dns']);
  });

  it('scan --upload --no-public-ips is refused before scanning: there is nothing to send', async () => {
    expect(await run(['scan', 'aws', '--upload', '--api-key', 'k', '--no-public-ips'])).toBe(1);
    expect(stderr).toContain('--upload sends the public IP inventory, which this scan does not read');
    expect(sent).toEqual([]);
  });
});
