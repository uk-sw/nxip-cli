import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ownTagKey, runPublicIpScan, type PublicIpRunDeps } from '../src/public-ip/cli.js';
import { AWS_IP_RANGES_URL, AZURE_SERVICE_TAGS_PAGE_URL, RangeSet, fetchProviderPrefixes } from '../src/public-ip/dns/ranges.js';
import { parseAddress } from '../src/public-ip/dns/address.js';
import type { PublicIpDiscovery } from '../src/public-ip/discovery/types.js';
import type { DnsDiscovery, DnsRecord } from '../src/public-ip/dns/types.js';
import { formatPublicIpMarkdown, formatPublicIpTable } from '../src/public-ip/report/index.js';

// The local "possibly dangling" check (spec section 3.1). The provider
// range files come from fixtures, through an injected fetch or prefix
// source: no test downloads anything.

const FIXTURES = join(__dirname, '..', 'test', 'fixtures', 'public-ip', 'ranges');
const fixture = (name: string) => readFileSync(join(FIXTURES, name), 'utf-8');

describe('provider ranges', () => {
  it('reads AWS ip-ranges.json, IPv4 and IPv6', async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe(AWS_IP_RANGES_URL);
      return new Response(fixture('aws-ip-ranges.json'));
    });
    expect(await fetchProviderPrefixes('aws', fetchImpl as typeof fetch)).toEqual(['18.130.0.0/16', '3.8.0.0/14', 'not-a-prefix', '2600:1f18::/33']);
  });

  it('finds the dated Service Tags link on the Azure page, and takes only AzureCloud', async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      urls.push(String(url));
      return new Response(String(url) === AZURE_SERVICE_TAGS_PAGE_URL ? fixture('azure-download-page.html') : fixture('azure-service-tags.json'));
    });
    expect(await fetchProviderPrefixes('azure', fetchImpl as typeof fetch)).toEqual(['20.0.0.0/11', '2603:1000::/24']);
    expect(urls[1]).toMatch(/ServiceTags_Public_20261130\.json$/);
  });

  it('retries a 5xx once, then gives up rather than returning a partial list', async () => {
    const fetchImpl = vi.fn(async () => new Response('busy', { status: 503 }));
    await expect(fetchProviderPrefixes('aws', fetchImpl as unknown as typeof fetch)).rejects.toThrow('HTTP 503');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('refuses a file with no prefixes', async () => {
    const fetchImpl = vi.fn(async () => new Response('{"prefixes":[]}'));
    await expect(fetchProviderPrefixes('aws', fetchImpl as unknown as typeof fetch)).rejects.toThrow('had no prefixes');
  });

  it('matches addresses inside merged ranges of either family, and skips a malformed entry', () => {
    const set = new RangeSet(['18.130.0.0/16', '18.131.0.0/16', 'not-a-prefix', '2600:1f18::/33']);
    const contains = (ip: string) => set.contains(parseAddress(ip) as NonNullable<ReturnType<typeof parseAddress>>);
    expect(contains('18.130.0.0')).toBe(true);
    expect(contains('18.131.255.255')).toBe(true);
    expect(contains('18.132.0.0')).toBe(false);
    expect(contains('18.129.255.255')).toBe(false);
    expect(contains('2600:1f18:0:1::5')).toBe(true);
    expect(contains('2600:1f19::1')).toBe(false);
  });
});

const ACCOUNT = '111122223333';
const base = { vpcOrVnet: null, subnet: null, byoip: false, tags: {}, attachedTo: null, scope: ACCOUNT, region: 'eu-west-2', cloud: 'aws' } as const;
const ADDRESSES: PublicIpDiscovery = {
  records: [{ ...base, publicIp: '18.130.0.1', kind: 'eip', resourceId: 'eipalloc-1', status: 'in_use', priceKey: 'aws:ipv4' }],
  prefixes: [],
  autoAssignSubnets: [],
  warnings: [],
  scopes: [{ cloud: 'aws', scope: ACCOUNT, problem: null }],
};

function record(name: string, type: DnsRecord['type'], target: string, alias = false): DnsRecord {
  return { provider: 'route53', scope: ACCOUNT, zoneName: 'example.com', zoneId: 'Z1', name, type, target, aliasTarget: alias ? target : null, ttl: alias ? null : 300 };
}

const DNS: DnsDiscovery = {
  records: [
    // Held by this scan: not dangling.
    record('held.example.com', 'A', '18.130.0.1'),
    // In AWS space, not in this scan: possibly dangling.
    record('old.example.com', 'A', '18.130.9.9'),
    // In AWS IPv6 space: not checked, since no IPv6 address is inventoried
    // and it could never match (spec section 0c, item 1).
    record('v6.example.com', 'AAAA', '2600:1f18::9'),
    // Outside every cloud range (someone's own server): not dangling.
    record('own.example.com', 'A', '192.0.2.10'),
    // In Azure space, but this run scanned only AWS: not checked.
    record('azure.example.com', 'A', '20.0.0.5'),
    // An alias and a CNAME are never this check's business.
    record('app.example.com', 'A', 'dualstack.web.elb.amazonaws.com', true),
    record('www.example.com', 'CNAME', 'web.example.net'),
  ],
  scopes: [{ provider: 'route53', scope: ACCOUNT, problem: null }],
  warnings: [],
};

function deps(overrides: Partial<PublicIpRunDeps> = {}, dns: DnsDiscovery = DNS) {
  const prefixes: Record<string, string[]> = { aws: ['18.130.0.0/16', '2600:1f18::/33'], azure: ['20.0.0.0/11'] };
  return {
    discoverAws: vi.fn(async () => ADDRESSES),
    discoverAzure: vi.fn(async () => ({ records: [], prefixes: [], autoAssignSubnets: [], warnings: [] })),
    fetchAzurePrices: vi.fn(async () => {
      throw new Error('not used');
    }),
    discoverRoute53: vi.fn(async () => dns),
    discoverAzureDns: vi.fn(async () => ({ records: [], scopes: [], warnings: [] })),
    fetchProviderPrefixes: vi.fn(async (cloud: 'aws' | 'azure') => prefixes[cloud] as string[]),
    ...overrides,
  } satisfies PublicIpRunDeps;
}

const NO_OVERRIDE = { prices: {}, fxRates: {} };

describe('possibly dangling DNS', () => {
  it('flags A records in the scanned cloud\'s ranges that point at no address this scan found, and not AAAA records', async () => {
    const { section } = await runPublicIpScan({ providers: ['aws'], dns: true }, NO_OVERRIDE, deps());
    expect(section.dns?.recordsRead).toBe(7);
    expect(section.dns?.possiblyDangling?.map((d) => `${d.name} ${d.target} ${d.rangeCloud}`)).toEqual(['old.example.com 18.130.9.9 aws']);
    expect(section.dns?.aaaaRecordsNotChecked).toBe(1);
  });

  it('says AAAA records were not checked, in the table and the Markdown report, only when there were some', async () => {
    const { section } = await runPublicIpScan({ providers: ['aws'], dns: true }, NO_OVERRIDE, deps());
    expect(formatPublicIpTable(section)).toContain('  AAAA records not checked: IPv6 addresses are not inventoried yet (1 read).');
    expect(formatPublicIpMarkdown(section)).toContain('AAAA records not checked: IPv6 addresses are not inventoried yet (1 read).');
    const withoutAaaa = await runPublicIpScan({ providers: ['aws'], dns: true }, NO_OVERRIDE, deps({}, { ...DNS, records: DNS.records.filter((r) => r.type !== 'AAAA') }));
    expect(formatPublicIpTable(withoutAaaa.section)).not.toContain('AAAA records not checked');
  });

  it('still uploads AAAA records: only the local check skips them', async () => {
    const run = await runPublicIpScan({ providers: ['aws'], dns: true }, NO_OVERRIDE, deps());
    expect(run.dns?.records.some((r) => r.type === 'AAAA' && r.name === 'v6.example.com')).toBe(true);
  });

  it('fetches only the scanned clouds\' ranges', async () => {
    const d = deps();
    await runPublicIpScan({ providers: ['aws'], dns: true }, NO_OVERRIDE, d);
    expect(d.fetchProviderPrefixes.mock.calls.map((c) => c[0])).toEqual(['aws']);
  });

  it('fetches nothing when every address record points at an address the scan found', async () => {
    const d = deps({}, { ...DNS, records: [record('held.example.com', 'A', '18.130.0.1'), record('www.example.com', 'CNAME', 'web.example.net')] });
    const { section } = await runPublicIpScan({ providers: ['aws'], dns: true }, NO_OVERRIDE, d);
    expect(d.fetchProviderPrefixes).not.toHaveBeenCalled();
    expect(section.dns?.possiblyDangling).toEqual([]);
  });

  it('fetches nothing when the only unmatched address records are AAAA, which are not checked', async () => {
    const d = deps({}, { ...DNS, records: [record('held.example.com', 'A', '18.130.0.1'), record('v6.example.com', 'AAAA', '2600:1f18::9')] });
    const { section } = await runPublicIpScan({ providers: ['aws'], dns: true }, NO_OVERRIDE, d);
    expect(d.fetchProviderPrefixes).not.toHaveBeenCalled();
    expect(section.dns).toMatchObject({ possiblyDangling: [], aaaaRecordsNotChecked: 1 });
  });

  it('degrades to a warning and no findings when the ranges cannot be fetched', async () => {
    const d = deps({
      fetchProviderPrefixes: vi.fn(async () => {
        throw new Error('HTTP 503');
      }),
    });
    const { section } = await runPublicIpScan({ providers: ['aws'], dns: true }, NO_OVERRIDE, d);
    expect(section.dns?.possiblyDangling).toBeNull();
    expect(section.warnings).toContain('dangling DNS check: could not fetch AWS ip-ranges.json (HTTP 503); records pointing into AWS space were not checked.');
    // No section at all, rather than an empty one that reads as all clear.
    expect(formatPublicIpTable(section)).not.toContain('Possibly dangling DNS');
    expect(formatPublicIpMarkdown(section)).not.toContain('Possibly dangling DNS');
  });

  it('still checks one cloud when only the other cloud\'s ranges failed, and says which went unchecked', async () => {
    const d = deps({
      fetchProviderPrefixes: vi.fn(async (cloud: 'aws' | 'azure') => {
        if (cloud === 'azure') throw new Error('HTTP 503');
        return ['18.130.0.0/16', '2600:1f18::/33'];
      }),
    });
    const { section } = await runPublicIpScan({ providers: ['aws', 'azure'], dns: true }, NO_OVERRIDE, d);
    expect(section.dns?.rangesUnavailable).toEqual(['azure']);
    expect(section.dns?.possiblyDangling?.map((f) => f.name)).toEqual(['old.example.com']);
    const table = formatPublicIpTable(section);
    expect(table).toContain('Possibly dangling DNS');
    expect(table).toContain('Not checked: records pointing into Azure space (its ranges could not be fetched).');
  });

  it('carries each address\'s own tag keys and the owner tag keys to the upload', async () => {
    const withOwn: PublicIpDiscovery = { ...ADDRESSES, records: [{ ...ADDRESSES.records[0] as PublicIpDiscovery['records'][number], ownTagKeys: ['owner'] }] };
    const run = await runPublicIpScan({ providers: ['aws'], ownerTags: ['squad'] }, NO_OVERRIDE, deps({ discoverAws: vi.fn(async () => withOwn) }));
    expect(run.ownTagKeys.get(ownTagKey({ cloud: 'aws', scope: ACCOUNT, publicIp: '18.130.0.1' }))).toEqual(['owner']);
    expect(run.ownerTags).toEqual(['squad']);
  });

  it('reads no DNS without the option, so --no-dns reads none', async () => {
    const d = deps();
    const run = await runPublicIpScan({ providers: ['aws'] }, NO_OVERRIDE, d);
    expect(d.discoverRoute53).not.toHaveBeenCalled();
    expect(run.dns).toBeNull();
    expect(run.section.dns).toBeUndefined();
  });

  it('carries a DNS scope\'s read problems into the report\'s Not read list', async () => {
    const d = deps({}, { ...DNS, warnings: ['route53 111122223333: Access denied.'] });
    const { section } = await runPublicIpScan({ providers: ['aws'], dns: true }, NO_OVERRIDE, d);
    expect(section.warnings).toContain('route53 111122223333: Access denied.');
  });

  it('shows the findings, with the caveat, in the table and the Markdown report', async () => {
    const { section } = await runPublicIpScan({ providers: ['aws'], dns: true }, NO_OVERRIDE, deps());
    const table = formatPublicIpTable(section);
    expect(table).toContain('Possibly dangling DNS');
    expect(table).toMatch(/old\.example\.com A\s+-> 18\.130\.9\.9\s+in AWS space, not in this scan/);
    expect(table).toContain('may belong to an account or subscription this scan did not read');
    expect(formatPublicIpMarkdown(section)).toContain('| old.example.com | A | 18.130.9.9 | AWS | example.com |');
  });

  it('says none were found when nothing is dangling', async () => {
    const { section } = await runPublicIpScan(
      { providers: ['aws'], dns: true },
      NO_OVERRIDE,
      deps({}, { ...DNS, records: [record('own.example.com', 'A', '192.0.2.10')] })
    );
    expect(formatPublicIpTable(section)).toContain('Possibly dangling DNS\n  None.');
  });
});
