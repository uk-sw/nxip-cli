// Reads the A, AAAA and CNAME records of every public Route 53 hosted zone
// in one AWS account (docs/specs/public-address-inventory.md, section 3.1).
// Read-only: ListHostedZones and ListResourceRecordSets only. Same
// credential chain and lazy SDK import as the public IP discovery beside it.
//
// Private hosted zones are skipped: a name that resolves only inside a VPC
// cannot be taken over from outside, which is the only thing the dangling
// check is about.
//
// Nothing here throws. A failure is recorded against the account's scope
// (`problem`), so the local report still checks whatever was read, and an
// upload refuses the scope rather than marking an unread zone's records gone.

import type {
  HostedZone,
  ListHostedZonesCommandOutput,
  ListResourceRecordSetsCommandOutput,
  ResourceRecordSet,
  RRType,
} from '@aws-sdk/client-route-53';
import { describeAwsFailure, isCredentialsFailure, resolveAccountId } from '../../aws.js';
import { mapWithConcurrency } from '../../concurrency.js';
import { canonicalAddress } from './address.js';
import { DNS_RECORD_TYPES, dedupeDnsRecords, normalizeHostname, type DnsDiscovery, type DnsRecord, type DnsRecordType } from './types.js';

/** Named in every access-denied message, so the fix is in the sentence. */
export const ROUTE53_PERMISSIONS = 'read-only route53:ListHostedZones and route53:ListResourceRecordSets (pass --no-dns to skip DNS)';

/**
 * Zones read at once. Route 53 allows five requests a second per account,
 * and the SDK backs off and retries a throttled call; two in flight stays
 * under the limit without making a hundred-zone account slow.
 */
const ZONE_CONCURRENCY = 2;

/**
 * Attempts per call, the SDK's default of 3 raised: a throttled read here
 * would leave the account's DNS unreadable for this run, and with it the
 * upload of that scope.
 */
const MAX_ATTEMPTS = 6;

/** Pages read before stopping: a guard against a marker that never ends, far above any real zone. */
export const ROUTE53_PAGE_LIMIT = 10_000;

// Route 53 is a global service, answered from us-east-1 whatever region the
// rest of the scan reads.
const ROUTE53_REGION = 'us-east-1';

export interface Route53Options {
  profile?: string;
}

export async function discoverRoute53Records(options: Route53Options = {}): Promise<DnsDiscovery> {
  let sdk: typeof import('@aws-sdk/client-route-53');
  try {
    sdk = await import('@aws-sdk/client-route-53');
  } catch {
    const problem = 'The Route 53 SDK is not installed. Run `npm install @aws-sdk/client-route-53` alongside nxip-cli, or use `npx nxip-cli` which bundles it.';
    return { records: [], scopes: [{ provider: 'route53', scope: 'unknown', problem }], warnings: [`route53: ${problem}`] };
  }

  if (options.profile) process.env.AWS_PROFILE = options.profile;

  const account = await resolveAccountId(ROUTE53_REGION);
  // Without the account id there is no scope to file the records under, so
  // they can still be checked locally but never uploaded.
  const scope = account ?? 'unknown';
  const accountProblem = account ? null : 'the AWS account id could not be read (sts:GetCallerIdentity), so its DNS cannot be uploaded';
  const client = new sdk.Route53Client({ region: ROUTE53_REGION, maxAttempts: MAX_ATTEMPTS });

  let zones: HostedZone[];
  try {
    zones = await listPublicZones(client, sdk);
  } catch (error) {
    const reason = describeAwsFailure(error, ROUTE53_PERMISSIONS);
    return { records: [], scopes: [{ provider: 'route53', scope, problem: `could not list hosted zones: ${reason}` }], warnings: [`route53 ${scope}: ${reason}`] };
  }

  const warnings: string[] = [];
  const failedZones: string[] = [];
  let credentialsGone = false;
  const perZone = await mapWithConcurrency(zones, ZONE_CONCURRENCY, async (zone) => {
    // An identity that stopped working will not work for the next zone
    // either: say it once.
    if (credentialsGone) {
      failedZones.push(zone.Name ?? zone.Id ?? 'unknown');
      return [];
    }
    try {
      return await readZone(client, sdk, zone, scope);
    } catch (error) {
      if (isCredentialsFailure(error)) credentialsGone = true;
      const name = normalizeHostname(zone.Name ?? zone.Id ?? 'unknown');
      failedZones.push(name);
      warnings.push(`route53 ${scope} zone ${name}: ${describeAwsFailure(error, ROUTE53_PERMISSIONS)}`);
      return [];
    }
  });

  const problems = [accountProblem, failedZones.length > 0 ? `${failedZones.length} hosted zone${failedZones.length === 1 ? '' : 's'} could not be read` : null].filter(Boolean);
  return {
    records: dedupeDnsRecords(perZone.flat()),
    scopes: [{ provider: 'route53', scope, problem: problems.length > 0 ? problems.join('; ') : null }],
    warnings,
  };
}

type Route53Sdk = typeof import('@aws-sdk/client-route-53');
type Route53Client = InstanceType<Route53Sdk['Route53Client']>;

async function listPublicZones(client: Route53Client, sdk: Route53Sdk): Promise<HostedZone[]> {
  const zones: HostedZone[] = [];
  let marker: string | undefined;
  for (let page = 0; page < ROUTE53_PAGE_LIMIT; page++) {
    const response: ListHostedZonesCommandOutput = await client.send(new sdk.ListHostedZonesCommand({ Marker: marker }));
    for (const zone of response.HostedZones ?? []) {
      if (!zone.Config?.PrivateZone && zone.Id) zones.push(zone);
    }
    if (!response.IsTruncated || !response.NextMarker) return zones;
    marker = response.NextMarker;
  }
  // A short list would be uploaded as the whole account and mark the rest
  // gone, so the guard fails the read rather than truncating it.
  throw new Error(`ListHostedZones did not finish within ${ROUTE53_PAGE_LIMIT} pages`);
}

async function readZone(client: Route53Client, sdk: Route53Sdk, zone: HostedZone, scope: string): Promise<DnsRecord[]> {
  const zoneId = (zone.Id as string).replace(/^\/hostedzone\//, '');
  const zoneName = normalizeHostname(unescapeRoute53Name(zone.Name ?? ''));
  const records: DnsRecord[] = [];
  let start: { name?: string; type?: RRType; identifier?: string } = {};
  for (let page = 0; page < ROUTE53_PAGE_LIMIT; page++) {
    const response: ListResourceRecordSetsCommandOutput = await client.send(
      new sdk.ListResourceRecordSetsCommand({
        HostedZoneId: zoneId,
        StartRecordName: start.name,
        StartRecordType: start.type,
        StartRecordIdentifier: start.identifier,
      })
    );
    for (const set of response.ResourceRecordSets ?? []) records.push(...recordsFromSet(set, { scope, zoneId, zoneName }));
    if (!response.IsTruncated) return records;
    start = { name: response.NextRecordName, type: response.NextRecordType, identifier: response.NextRecordIdentifier };
  }
  throw new Error(`ListResourceRecordSets did not finish within ${ROUTE53_PAGE_LIMIT} pages`);
}

/**
 * One record per value. An alias record (whose target is an AWS resource:
 * a load balancer, a CloudFront distribution, an S3 website) has no values
 * and no TTL of its own; it is sent the way the API documents, with the
 * alias's DNS name as both target and aliasTarget, and the API never
 * considers it for dangling detection.
 */
export function recordsFromSet(set: ResourceRecordSet, zone: { scope: string; zoneId: string; zoneName: string }): DnsRecord[] {
  const type = set.Type as string | undefined;
  if (!type || !(DNS_RECORD_TYPES as readonly string[]).includes(type) || !set.Name) return [];
  const base = { provider: 'route53' as const, scope: zone.scope, zoneId: zone.zoneId, zoneName: zone.zoneName, name: normalizeHostname(unescapeRoute53Name(set.Name)), type: type as DnsRecordType };

  if (set.AliasTarget?.DNSName) {
    const alias = normalizeHostname(set.AliasTarget.DNSName);
    return [{ ...base, target: alias, aliasTarget: alias, ttl: null }];
  }
  return (set.ResourceRecords ?? [])
    .map((value) => value.Value)
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .map((value) => ({
      ...base,
      target: type === 'CNAME' ? normalizeHostname(value) : canonicalAddress(value),
      aliasTarget: null,
      ttl: set.TTL ?? null,
    }));
}

/**
 * Route 53 returns some characters in names as three-digit octal escapes,
 * most often a wildcard as `\052`. Turned back into the character, so the
 * report and the dashboard show `*.example.com`, which is what was typed.
 */
export function unescapeRoute53Name(name: string): string {
  return name.replace(/\\(\d{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}
