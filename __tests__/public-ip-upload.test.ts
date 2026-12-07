import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PublicIpRun } from '../src/public-ip/cli.js';
import { ownTagKey } from '../src/public-ip/cli.js';
import { DEFAULT_OWNER_TAGS } from '../src/public-ip/findings/index.js';
import { MAX_ITEMS_PER_UPLOAD, MAX_TAGS_PER_ITEM, capTags, executeUpload, planUpload } from '../src/public-ip/upload.js';
import type { PublicIpPrefixRecord, PublicIpRecord, PublicIpSection } from '../src/public-ip/types.js';
import type { DnsRecord } from '../src/public-ip/dns/types.js';

// What --upload sends, checked against the API's strict schemas
// (routes/observations.ts in net-saas-monorepo): an unknown field is
// refused there, not dropped, so the exact key sets matter. The HTTP side
// goes through the real client with fetch stubbed; nothing reaches nxip.dev.

const AWS = '111122223333';
const SUB = '00000000-0000-0000-0000-000000000001';

const ADDRESS_KEYS = ['attachedTo', 'byoip', 'kind', 'monthlyCostUsd', 'owner', 'publicIp', 'region', 'resourceId', 'status', 'tags'];
const PREFIX_KEYS = ['allocatedIps', 'cidr', 'monthlyCostUsd', 'owner', 'region', 'resourceId', 'tags', 'totalIps', 'utilisationPct'];
const DNS_KEYS = ['aliasTarget', 'name', 'target', 'ttl', 'type', 'zoneId', 'zoneName'];

function address(overrides: Partial<PublicIpRecord>): PublicIpRecord {
  return {
    cloud: 'aws', scope: AWS, region: 'eu-west-2', publicIp: '18.130.0.1', kind: 'eip', resourceId: 'eipalloc-1',
    attachedTo: { type: 'EC2 instance', id: 'i-1' }, vpcOrVnet: 'vpc-1', subnet: 'subnet-1', status: 'in_use', byoip: false,
    tags: { owner: 'web' }, owner: 'web', monthlyCostUsd: 3.65, ...overrides,
  };
}

const PREFIX: PublicIpPrefixRecord = {
  cloud: 'azure', scope: SUB, region: 'uksouth', resourceId: '/sub/prefixes/egress', cidr: '20.1.0.0/30',
  totalIps: 4, allocatedIps: 2, utilisationPct: 50, monthlyCostUsd: 17.52, tags: {}, owner: null,
};

function dns(overrides: Partial<DnsRecord>): DnsRecord {
  return { provider: 'route53', scope: AWS, zoneName: 'example.com', zoneId: 'Z1', name: 'example.com', type: 'A', target: '18.130.0.1', aliasTarget: null, ttl: 300, ...overrides };
}

function run(parts: Partial<PublicIpRun> & { records?: PublicIpRecord[]; prefixes?: PublicIpPrefixRecord[] } = {}): PublicIpRun {
  const ownerTags = parts.ownerTags ?? DEFAULT_OWNER_TAGS;
  const ownTagKeys = parts.ownTagKeys ?? new Map<string, string[]>();
  const section = {
    records: parts.records ?? [
      address({}),
      // An Azure dynamic address not given one yet: nothing to observe.
      address({ cloud: 'azure', scope: SUB, region: 'uksouth', publicIp: null, kind: 'azure_public_ip', resourceId: '/sub/pip/dyn', sku: 'Basic', allocation: 'Dynamic', prefixId: null }),
      address({ cloud: 'azure', scope: SUB, region: 'uksouth', publicIp: '20.1.0.1', kind: 'azure_public_ip', resourceId: '/sub/pip/egress-0', sku: 'Standard', allocation: 'Static', prefixId: '/sub/prefixes/egress' }),
    ],
    prefixes: parts.prefixes ?? [PREFIX, { ...PREFIX, resourceId: '/sub/prefixes/pending', cidr: '(not yet allocated)/28' }],
    findings: [],
    summary: { totalAddresses: 0, totalMonthlyUsd: 0, idleAddresses: 0, idleMonthlyUsd: 0, byCloud: {}, byOwner: {} },
    pricing: { source: 'bundled', generatedAt: '2026-01-01', awsUsdPerIpHour: 0.005, awsCheckedAt: '2026-01-01' },
    warnings: [],
  } satisfies PublicIpSection;
  return {
    section,
    addressScopes: parts.addressScopes ?? [{ cloud: 'aws', scope: AWS, problem: null }, { cloud: 'azure', scope: SUB, problem: null }],
    ownerTags,
    ownTagKeys,
    dns: parts.dns === undefined
      ? {
          records: [dns({}), dns({ name: 'app.example.com', target: 'lb.elb.amazonaws.com', aliasTarget: 'lb.elb.amazonaws.com', ttl: null }), dns({ provider: 'azure_dns', scope: SUB, zoneId: '/sub/dnszones/example.org', zoneName: 'example.org', name: 'example.org', target: '20.1.0.1' })],
          scopes: [{ provider: 'route53', scope: AWS, problem: null }, { provider: 'azure_dns', scope: SUB, problem: null }],
          warnings: [],
        }
      : parts.dns,
  };
}

describe('planUpload', () => {
  it('sends one payload per scope, addresses and DNS, each holding only that scope', () => {
    const plan = planUpload(run(), { dns: true });
    expect(plan.refused).toEqual([]);
    expect(plan.uploads.map((u) => u.label)).toEqual([`aws ${AWS}`, `azure ${SUB}`, `route53 ${AWS}`, `azure_dns ${SUB}`]);
    const [aws, azure, route53, azureDns] = plan.uploads;
    expect(aws?.kind === 'addresses' && aws.body.addresses.map((a) => a.publicIp)).toEqual(['18.130.0.1']);
    expect(azure?.kind === 'addresses' && azure.body.addresses.map((a) => a.publicIp)).toEqual(['20.1.0.1']);
    expect(route53?.kind === 'dns' && route53.body.records.map((r) => r.name)).toEqual(['example.com', 'app.example.com']);
    expect(azureDns?.kind === 'dns' && azureDns.body.records.map((r) => r.name)).toEqual(['example.org']);
  });

  it('sends exactly the fields the strict schemas take, and nothing they would refuse', () => {
    const plan = planUpload(run(), { dns: true });
    for (const upload of plan.uploads) {
      if (upload.kind === 'addresses') {
        expect(Object.keys(upload.body).sort()).toEqual(['addresses', 'cloud', 'prefixes', 'scope']);
        for (const a of upload.body.addresses) expect(Object.keys(a).sort()).toEqual(ADDRESS_KEYS);
        for (const p of upload.body.prefixes) expect(Object.keys(p).sort()).toEqual(PREFIX_KEYS);
      } else {
        expect(Object.keys(upload.body).sort()).toEqual(['provider', 'records', 'scope']);
        for (const r of upload.body.records) expect(Object.keys(r).sort()).toEqual(DNS_KEYS);
      }
    }
  });

  it('sends prefixes: [] for a scope with none, and a scope read whole and empty as empty', () => {
    const plan = planUpload(run({ records: [], prefixes: [] }), { dns: false });
    expect(plan.uploads.map((u) => u.body)).toEqual([
      { cloud: 'aws', scope: AWS, addresses: [], prefixes: [] },
      { cloud: 'azure', scope: SUB, addresses: [], prefixes: [] },
    ]);
  });

  it('leaves out an address not assigned yet and a prefix with no block, and says so', () => {
    const plan = planUpload(run(), { dns: false });
    const azure = plan.uploads[1];
    expect(azure?.kind === 'addresses' && azure.body.prefixes.map((p) => p.cidr)).toEqual(['20.1.0.0/30']);
    expect(plan.notes).toEqual([
      `azure ${SUB}: 1 public IP resource with no address assigned yet was not sent.`,
      `azure ${SUB}: 1 prefix with no block allocated yet was not sent.`,
    ]);
  });

  it('refuses a scope that was not read whole, and never sends any of it', () => {
    const plan = planUpload(run({ addressScopes: [{ cloud: 'aws', scope: AWS, problem: '1 region could not be read (ap-east-1)' }, { cloud: 'azure', scope: SUB, problem: null }] }), { dns: false });
    expect(plan.uploads.map((u) => u.label)).toEqual([`azure ${SUB}`]);
    expect(plan.refused).toEqual([{ label: `aws ${AWS}`, reason: '1 region could not be read (ap-east-1)' }]);
  });

  it(`refuses a scope of more than ${MAX_ITEMS_PER_UPLOAD} addresses rather than splitting it`, () => {
    const many = Array.from({ length: MAX_ITEMS_PER_UPLOAD + 1 }, (_, i) => address({ publicIp: `18.130.${Math.floor(i / 256)}.${i % 256}`, resourceId: `eipalloc-${i}` }));
    const plan = planUpload(run({ records: many, prefixes: [] }), { dns: false });
    expect(plan.uploads.map((u) => u.label)).toEqual([`azure ${SUB}`]);
    expect(plan.refused[0]?.reason).toMatch(/^5001 addresses, more than the 5000 one upload takes\. It is not split/);
  });

  it('refuses a DNS scope that was not read whole, and one that was not read at all', () => {
    const plan = planUpload(run({ dns: { records: [], scopes: [{ provider: 'route53', scope: AWS, problem: '1 hosted zone could not be read' }], warnings: [] } }), { dns: true });
    expect(plan.uploads.some((u) => u.kind === 'dns')).toBe(false);
    expect(plan.refused).toEqual([
      { label: `route53 ${AWS}`, reason: '1 hosted zone could not be read' },
      { label: `azure_dns ${SUB}`, reason: 'its DNS was not read (see "Not read" above)' },
    ]);
  });

  it('says how many Azure alias record sets were not sent', () => {
    const plan = planUpload(run({ dns: { records: [], scopes: [{ provider: 'route53', scope: AWS, problem: null }, { provider: 'azure_dns', scope: SUB, problem: null, aliasSetsSkipped: 2 }], warnings: [] } }), { dns: true });
    expect(plan.notes).toContain(`azure_dns ${SUB}: 2 alias record sets were not sent: they point at an Azure resource, not an address or hostname.`);
  });

  it(`trims an address with more than ${MAX_TAGS_PER_ITEM} tags (its own plus its instance's), and says so`, () => {
    const tags: Record<string, string> = { owner: 'web' };
    for (let i = 0; i < 60; i++) tags[`k${String(i).padStart(2, '0')}`] = 'v';
    const record = address({ tags });
    const plan = planUpload(
      run({ records: [record], prefixes: [], addressScopes: [{ cloud: 'aws', scope: AWS, problem: null }], ownTagKeys: new Map([[ownTagKey(record), ['k59']]]) }),
      { dns: false }
    );
    const upload = plan.uploads[0];
    const sent = upload?.kind === 'addresses' ? upload.body.addresses[0]?.tags ?? {} : {};
    expect(Object.keys(sent)).toHaveLength(MAX_TAGS_PER_ITEM);
    expect(sent.owner).toBe('web');
    // The address's own tag is kept ahead of the instance's.
    expect(sent.k59).toBe('v');
    expect(plan.notes).toEqual([`aws ${AWS}: 1 address had more than 50 tags with its instance's included; 11 tags were left out of the upload (aws: system tags first, owner tags kept).`]);
  });

  it('sends no DNS under --no-dns', () => {
    const plan = planUpload(run(), { dns: false });
    expect(plan.uploads.every((u) => u.kind === 'addresses')).toBe(true);
    expect(plan.refused).toEqual([]);
  });
});

describe('capTags', () => {
  const many = (prefix: string, n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${String(i).padStart(2, '0')}`, 'v']));

  it('leaves 50 tags or fewer untouched', () => {
    const tags = many('k', 50);
    expect(capTags(tags, DEFAULT_OWNER_TAGS)).toEqual({ tags, dropped: 0 });
  });

  it('drops aws: system tags first, even the address\'s own, and keeps the owner tag', () => {
    const tags = { ...many('aws:cloudformation:', 5), ...many('k', 46), Team: 'data' };
    const { tags: kept, dropped } = capTags(tags, DEFAULT_OWNER_TAGS, ['aws:cloudformation:00']);
    expect(dropped).toBe(2);
    expect(kept.Team).toBe('data');
    expect(Object.keys(kept).filter((k) => k.startsWith('aws:'))).toEqual(['aws:cloudformation:00', 'aws:cloudformation:01', 'aws:cloudformation:02']);
  });

  it('keeps the address\'s own tags ahead of its instance\'s, then by key', () => {
    const tags = { ...many('instance-', 50), 'z-own': 'v' };
    const { tags: kept } = capTags(tags, DEFAULT_OWNER_TAGS, ['z-own']);
    expect(kept['z-own']).toBe('v');
    expect(kept['instance-49']).toBeUndefined();
    expect(kept['instance-48']).toBe('v');
  });
});

describe('executeUpload', () => {
  afterEach(() => vi.unstubAllGlobals());

  const client = { apiKey: 'test-key', baseUrl: 'http://localhost:1' };
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  const counts = (received: number) => ({ received, added: received, stillPresent: 0, reappeared: 0, markedGone: 0 });

  it('posts each scope to its route with the API key, and reports the counts', async () => {
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      return url.endsWith('/v1/public/dns')
        ? ok({ provider: body.provider, scope: body.scope, ...counts(body.records.length), uploadedAt: 'now' })
        : ok({ cloud: body.cloud, scope: body.scope, addresses: { ...counts(body.addresses.length), markedGone: 2 }, prefixes: counts(body.prefixes.length), uploadedAt: 'now' });
    });
    vi.stubGlobal('fetch', fetchMock);
    const outcome = await executeUpload(planUpload(run(), { dns: true }), client);
    expect(fetchMock.mock.calls.map(([url, init]) => `${init.method} ${url} ${(init.headers as Record<string, string>)['x-api-key']}`)).toEqual([
      'POST http://localhost:1/v1/public/addresses test-key',
      'POST http://localhost:1/v1/public/addresses test-key',
      'POST http://localhost:1/v1/public/dns test-key',
      'POST http://localhost:1/v1/public/dns test-key',
    ]);
    expect(outcome).toMatchObject({ uploaded: 4, failed: false });
    expect(outcome.lines[0]).toBe(`  aws ${AWS}: 1 address (1 added, 2 marked gone), 0 prefixes`);
    expect(outcome.lines[2]).toBe(`  route53 ${AWS}: 2 DNS records (2 added)`);
  });

  it('prints a 402 tier limit verbatim, fails the run, and still sends the other scopes', async () => {
    const message = 'Free tier allows 50 observed public addresses; this upload would hold 51. Upgrade at https://nx-ip.com/pricing.';
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (body.cloud === 'aws') return new Response(JSON.stringify({ statusCode: 402, error: 'Payment Required', message }), { status: 402 });
      return ok({ cloud: body.cloud, scope: body.scope, addresses: counts(0), prefixes: counts(0), uploadedAt: 'now' });
    });
    vi.stubGlobal('fetch', fetchMock);
    const outcome = await executeUpload(planUpload(run(), { dns: false }), client);
    expect(outcome.lines[0]).toBe(`  aws ${AWS}: refused by nxip (HTTP 402): ${message}`);
    expect(outcome).toMatchObject({ uploaded: 1, failed: true });
  });

  it('stops at a 401: a refused key is refused for every scope', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ statusCode: 401, error: 'Unauthorized', message: 'Invalid API key' }), { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    const outcome = await executeUpload(planUpload(run(), { dns: true }), client);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(outcome.lines).toEqual([
      `  aws ${AWS}: refused by nxip (HTTP 401): Invalid API key`,
      `  azure ${SUB}: not uploaded: the API key was refused above`,
      `  route53 ${AWS}: not uploaded: the API key was refused above`,
      `  azure_dns ${SUB}: not uploaded: the API key was refused above`,
    ]);
    expect(outcome.failed).toBe(true);
  });

  it('stops at a 403 as at a 401', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ statusCode: 403, error: 'Forbidden', message: 'This key is read-only' }), { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);
    const outcome = await executeUpload(planUpload(run(), { dns: false }), client);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(outcome.lines).toEqual([
      `  aws ${AWS}: refused by nxip (HTTP 403): This key is read-only`,
      `  azure ${SUB}: not uploaded: the API key was refused above`,
    ]);
  });

  it('says a request that never answered did not complete, and that re-running is safe', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    vi.stubGlobal('fetch', fetchMock);
    const outcome = await executeUpload(planUpload(run(), { dns: false }), client);
    expect(outcome.lines[0]).toBe(`  aws ${AWS}: the request did not complete (fetch failed). Re-running the upload is safe: it replaces the scope whole.`);
    expect(outcome.lines.join('\n')).not.toContain('refused by nxip');
    expect(outcome.failed).toBe(true);
  });

  it('fails the run for a scope refused before sending, without sending it', async () => {
    const fetchMock = vi.fn(async () => ok({ cloud: 'azure', scope: SUB, addresses: counts(1), prefixes: counts(1), uploadedAt: 'now' }));
    vi.stubGlobal('fetch', fetchMock);
    const plan = planUpload(run({ addressScopes: [{ cloud: 'aws', scope: AWS, problem: 'only the regions passed with --region were read' }, { cloud: 'azure', scope: SUB, problem: null }] }), { dns: false });
    const outcome = await executeUpload(plan, client);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(outcome.lines[0]).toBe(`  aws ${AWS}: not uploaded: only the regions passed with --region were read`);
    expect(outcome.failed).toBe(true);
  });
});
