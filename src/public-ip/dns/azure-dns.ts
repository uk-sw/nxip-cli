// Reads the A, AAAA and CNAME record sets of every public Azure DNS zone in
// every subscription the identity can see (docs/specs/public-address-
// inventory.md, section 3.1). Read-only: list calls on Microsoft.Network/
// dnszones, which the built-in Reader role covers. @azure/arm-dns is the
// official SDK for the only API that lists these; the credential and the
// subscription listing are the ones the VNet and public IP scans use.
//
// Each zone is asked for those three types by name (listByType), so the
// values of every other record set, TXT verification tokens and MX routing
// included, are never even read.
//
// Private DNS zones are a different resource type (Microsoft.Network/
// privateDnsZones) that this client never lists; a legacy zone still
// marked Private is skipped too. Neither can be taken over from outside.
//
// Like Route 53, nothing here throws: a subscription or zone that cannot be
// read is a `problem` on that scope, so the upload refuses it whole.

import type { RecordSet, Zone } from '@azure/arm-dns';
import { describeAzureFailure, isAzureCredentialsFailure, listSubscriptions } from '../../azure.js';
import { mapWithConcurrency } from '../../concurrency.js';
import { canonicalAddress } from './address.js';
import { DNS_RECORD_TYPES, dedupeDnsRecords, mergeDnsDiscoveries, normalizeHostname, type DnsDiscovery, type DnsRecord, type DnsRecordType } from './types.js';

/** Named in access-denied messages, so the fix is in the sentence. */
export const AZURE_DNS_RESOURCES = 'Microsoft.Network/dnszones (pass --no-dns to skip DNS)';

const SUBSCRIPTION_CONCURRENCY = 5;

/** What one subscription's reads look like. The defaults call Azure; tests pass stubs. */
export interface AzureDnsReader {
  zones(): AsyncIterable<Zone>;
  recordSets(resourceGroup: string, zoneName: string, type: DnsRecordType): AsyncIterable<RecordSet>;
}

export interface AzureDnsOptions {
  subscriptions?: string[];
  /** For tests: replaces the SDK and the credential. */
  deps?: {
    listSubscriptions(): Promise<string[]>;
    reader(subscriptionId: string): AzureDnsReader;
  };
}

export async function discoverAzureDnsRecords(options: AzureDnsOptions = {}): Promise<DnsDiscovery> {
  let deps: NonNullable<AzureDnsOptions['deps']>;
  try {
    deps = options.deps ?? (await defaultDeps(options.subscriptions ?? []));
  } catch (error) {
    const problem = error instanceof Error ? error.message : String(error);
    return { records: [], scopes: (options.subscriptions ?? []).map((scope) => ({ provider: 'azure_dns', scope, problem })), warnings: [`azure dns: ${problem}`] };
  }

  let subscriptionIds = options.subscriptions ?? [];
  if (subscriptionIds.length === 0) subscriptionIds = await deps.listSubscriptions();
  if (subscriptionIds.length === 0) {
    // The public IP discovery has already failed the run with the same
    // finding; this only keeps the DNS side from pretending it read anything.
    return { records: [], scopes: [], warnings: ['azure dns: no subscriptions found'] };
  }

  const perSubscription = await mapWithConcurrency(subscriptionIds, SUBSCRIPTION_CONCURRENCY, (subscriptionId) =>
    readSubscription(subscriptionId, deps.reader(subscriptionId))
  );
  return mergeDnsDiscoveries(perSubscription);
}

async function defaultDeps(fallback: string[]): Promise<NonNullable<AzureDnsOptions['deps']>> {
  let DnsManagementClient: typeof import('@azure/arm-dns').DnsManagementClient;
  let DefaultAzureCredential: typeof import('@azure/identity').DefaultAzureCredential;
  try {
    ({ DnsManagementClient } = await import('@azure/arm-dns'));
    ({ DefaultAzureCredential } = await import('@azure/identity'));
  } catch {
    throw new Error('The Azure DNS SDK is not installed. Run `npm install @azure/arm-dns @azure/identity` alongside nxip-cli, or use `npx nxip-cli` which bundles it.');
  }
  const credential = new DefaultAzureCredential();
  return {
    listSubscriptions: () => listSubscriptions(credential, fallback),
    reader(subscriptionId) {
      const client = new DnsManagementClient(credential, subscriptionId);
      return {
        zones: () => client.zones.list(),
        recordSets: (resourceGroup, zoneName, type) => client.recordSets.listByType(resourceGroup, zoneName, type),
      };
    },
  };
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

async function readSubscription(subscriptionId: string, reader: AzureDnsReader): Promise<DnsDiscovery> {
  let zones: Zone[];
  try {
    zones = (await collect(reader.zones())).filter((zone) => zone.zoneType !== 'Private');
  } catch (error) {
    const reason = describeAzureFailure(error, AZURE_DNS_RESOURCES);
    return { records: [], scopes: [{ provider: 'azure_dns', scope: subscriptionId, problem: `could not list DNS zones: ${reason}` }], warnings: [`azure dns subscription ${subscriptionId}: ${reason}`] };
  }

  const records: DnsRecord[] = [];
  const warnings: string[] = [];
  let failedZones = 0;
  let aliasSetsSkipped = 0;
  for (const zone of zones) {
    const zoneName = normalizeHostname(zone.name ?? '');
    const resourceGroup = /\/resourceGroups\/([^/]+)\//i.exec(zone.id ?? '')?.[1];
    if (!zone.id || !zoneName || !resourceGroup) {
      failedZones++;
      warnings.push(`azure dns subscription ${subscriptionId}: a zone without a readable id or name (${zone.id ?? zone.name ?? 'unknown'}) was skipped`);
      continue;
    }
    try {
      for (const type of DNS_RECORD_TYPES) {
        for (const set of await collect(reader.recordSets(resourceGroup, zone.name as string, type))) {
          const fromSet = recordsFromAzureSet(set, type, { scope: subscriptionId, zoneId: zone.id, zoneName });
          if (fromSet.length === 0 && set.targetResource?.id) aliasSetsSkipped++;
          records.push(...fromSet);
        }
      }
    } catch (error) {
      failedZones++;
      warnings.push(`azure dns subscription ${subscriptionId} zone ${zoneName}: ${describeAzureFailure(error, AZURE_DNS_RESOURCES)}`);
      // A credential that stopped working will not work for the next zone.
      if (isAzureCredentialsFailure(error)) {
        failedZones += zones.length - zones.indexOf(zone) - 1;
        break;
      }
    }
  }

  return {
    records: dedupeDnsRecords(records),
    scopes: [{ provider: 'azure_dns', scope: subscriptionId, problem: failedZones > 0 ? `${failedZones} DNS zone${failedZones === 1 ? '' : 's'} could not be read` : null, aliasSetsSkipped }],
    warnings,
  };
}

/**
 * One record per value. An alias record set (one whose `targetResource`
 * points at an Azure public IP, Traffic Manager profile or CDN endpoint)
 * carries no address or hostname of its own and is skipped: Azure keeps
 * its answer in step with the resource and removes it with the resource,
 * which is the protection against dangling DNS that Azure recommends, and
 * the API has no field for a resource id target.
 */
export function recordsFromAzureSet(set: RecordSet, type: DnsRecordType, zone: { scope: string; zoneId: string; zoneName: string }): DnsRecord[] {
  // `fqdn` ends with a dot; `name` is relative to the zone, `@` at the apex.
  const name = normalizeHostname(set.fqdn ?? (set.name === '@' || !set.name ? zone.zoneName : `${set.name}.${zone.zoneName}`));
  const base = { provider: 'azure_dns' as const, scope: zone.scope, zoneId: zone.zoneId, zoneName: zone.zoneName, name, type, aliasTarget: null, ttl: set.ttl ?? null };
  const values =
    type === 'A'
      ? (set.aRecords ?? []).map((r) => r.ipv4Address)
      : type === 'AAAA'
        ? (set.aaaaRecords ?? []).map((r) => r.ipv6Address)
        : [set.cnameRecord?.cname];
  return values
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .map((value) => ({ ...base, target: type === 'CNAME' ? normalizeHostname(value) : canonicalAddress(value) }));
}
