import { describe, expect, it } from 'vitest';
import type { RecordSet, Zone } from '@azure/arm-dns';
import { discoverAzureDnsRecords, type AzureDnsReader } from '../src/public-ip/dns/azure-dns.js';
import type { DnsRecordType } from '../src/public-ip/dns/types.js';

// A stub reader in place of @azure/arm-dns, the way the Azure public IP
// discovery tests stub @azure/arm-network. No test reaches Azure.
const SUB = '00000000-0000-0000-0000-000000000001';
const ZONE_ID = `/subscriptions/${SUB}/resourceGroups/dns-rg/providers/Microsoft.Network/dnszones/example.com`;

function iterate<T>(items: T[]): AsyncIterable<T> {
  return { async *[Symbol.asyncIterator]() { yield* items; } };
}
function failing<T>(error: Error): AsyncIterable<T> {
  return { [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(error) }) };
}

const ZONES: Zone[] = [
  { id: ZONE_ID, name: 'example.com', location: 'global', zoneType: 'Public' },
  // A legacy zone still marked Private: never read.
  { id: `/subscriptions/${SUB}/resourceGroups/dns-rg/providers/Microsoft.Network/dnszones/legacy.internal`, name: 'legacy.internal', location: 'global', zoneType: 'Private' },
];

const SETS: Record<DnsRecordType, RecordSet[]> = {
  A: [
    { name: '@', fqdn: 'example.com.', ttl: 3600, aRecords: [{ ipv4Address: '20.0.0.1' }, { ipv4Address: '20.0.0.2' }] },
    // An alias record set: it points at a resource, with no address of its own.
    { name: 'alias', fqdn: 'alias.example.com.', ttl: 3600, targetResource: { id: '/subscriptions/x/publicIPAddresses/pip' }, aRecords: [] },
  ],
  AAAA: [{ name: 'v6', fqdn: 'v6.example.com.', ttl: 60, aaaaRecords: [{ ipv6Address: '2603:1030:0:0::5' }] }],
  CNAME: [{ name: 'www', fqdn: 'www.example.com.', ttl: 300, cnameRecord: { cname: 'Web.AzureWebsites.NET' } }],
};

function reader(overrides: Partial<AzureDnsReader> = {}, asked: string[] = []): AzureDnsReader {
  return {
    zones: () => iterate(ZONES),
    recordSets: (resourceGroup, zoneName, type) => {
      asked.push(`${resourceGroup}/${zoneName}/${type}`);
      return iterate(SETS[type]);
    },
    ...overrides,
  };
}

const discover = (r: AzureDnsReader, subscriptions = [SUB]) => discoverAzureDnsRecords({ deps: { listSubscriptions: async () => subscriptions, reader: () => r } });

describe('Azure DNS discovery', () => {
  it('reads A, AAAA and CNAME record sets of public zones, one record per value', async () => {
    const { records, scopes, warnings } = await discover(reader());
    expect(warnings).toEqual([]);
    // The alias record set is not a record, and is counted so the upload can say so.
    expect(scopes).toEqual([{ provider: 'azure_dns', scope: SUB, problem: null, aliasSetsSkipped: 1 }]);
    expect(records).toEqual([
      { provider: 'azure_dns', scope: SUB, zoneId: ZONE_ID, zoneName: 'example.com', name: 'example.com', type: 'A', target: '20.0.0.1', aliasTarget: null, ttl: 3600 },
      { provider: 'azure_dns', scope: SUB, zoneId: ZONE_ID, zoneName: 'example.com', name: 'example.com', type: 'A', target: '20.0.0.2', aliasTarget: null, ttl: 3600 },
      { provider: 'azure_dns', scope: SUB, zoneId: ZONE_ID, zoneName: 'example.com', name: 'v6.example.com', type: 'AAAA', target: '2603:1030::5', aliasTarget: null, ttl: 60 },
      { provider: 'azure_dns', scope: SUB, zoneId: ZONE_ID, zoneName: 'example.com', name: 'www.example.com', type: 'CNAME', target: 'web.azurewebsites.net', aliasTarget: null, ttl: 300 },
    ]);
  });

  it('asks only for A, AAAA and CNAME, and never reads a private zone', async () => {
    const asked: string[] = [];
    await discover(reader({}, asked));
    expect(asked).toEqual(['dns-rg/example.com/A', 'dns-rg/example.com/AAAA', 'dns-rg/example.com/CNAME']);
  });

  it('marks a subscription not whole when its zones cannot be listed, and names the role', async () => {
    const denied = Object.assign(new Error('does not have authorization'), { name: 'AuthorizationFailed' });
    const { scopes, warnings } = await discover(reader({ zones: () => failing(denied) }));
    expect(scopes[0]?.problem).toMatch(/^could not list DNS zones: Access denied\. .*dnszones.*Reader role/);
    expect(warnings[0]).toMatch(/--no-dns/);
  });

  it('marks a subscription not whole when one zone cannot be read', async () => {
    const { scopes } = await discover(reader({ recordSets: (_rg, _zone, type) => (type === 'CNAME' ? failing(new Error('throttled')) : iterate(SETS[type])) }));
    expect(scopes[0]?.problem).toBe('1 DNS zone could not be read');
  });

  it('reads each subscription as its own scope', async () => {
    const { scopes } = await discover(reader(), [SUB, 'other']);
    expect(scopes.map((s) => s.scope)).toEqual([SUB, 'other']);
  });
});
