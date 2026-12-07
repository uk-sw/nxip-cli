// Reads every public IPv4 address in one AWS account, across every enabled
// region. Read-only throughout: Describe* calls only, the same credential
// chain and lazy SDK import as the VPC scan in src/aws.ts, whose region
// enumeration and error wording this reuses.
//
// Two listings see the addresses: DescribeAddresses (Elastic IPs, whether
// attached or not) and DescribeNetworkInterfaces (every address actually
// associated, including the auto-assigned and service-managed ones that
// never appear as an Elastic IP). An attached Elastic IP appears in both,
// so records are keyed by public IP and merged, keeping the EIP's identity
// and tags and the interface's view of what it is attached to.

import type {
  Address,
  DescribeInstancesCommandOutput,
  DescribeNetworkInterfacesCommandOutput,
  DescribeSubnetsCommandOutput,
  DescribeVpcsCommandOutput,
  Instance,
  NetworkInterface,
  NetworkInterfaceAssociation,
  Subnet,
} from '@aws-sdk/client-ec2';
import { AwsScanError, describeAwsFailure, isCredentialsFailure, isScpExplicitDeny, resolveAccountId, resolveAwsRegions } from '../../aws.js';
import { mapWithConcurrency } from '../../concurrency.js';
import { PRICE_KEYS } from '../pricing/index.js';
import type { PublicIpStatus } from '../types.js';
import { tagsFromList, type AutoAssignSubnet, type DiscoveredPublicIp, type PublicIpDiscovery } from './types.js';

/** Named in every access-denied message, so the fix is in the sentence. */
export const AWS_PUBLIC_IP_PERMISSIONS =
  'read-only ec2:DescribeAddresses, ec2:DescribeNetworkInterfaces, ec2:DescribeSubnets, ec2:DescribeVpcs and ec2:DescribeInstances (pass --no-public-ips to skip public IPs)';

/** Regions read at once. Five keeps a 17-region account well inside a minute without leaning on EC2's rate limits. */
const REGION_CONCURRENCY = 5;

/** DescribeInstances takes at most this many ids per call when filtering by id. */
const INSTANCE_BATCH = 100;

export interface AwsPublicIpOptions {
  regions?: string[];
  profile?: string;
}

export async function discoverAwsPublicIps(options: AwsPublicIpOptions = {}): Promise<PublicIpDiscovery> {
  let sdk: typeof import('@aws-sdk/client-ec2');
  try {
    sdk = await import('@aws-sdk/client-ec2');
  } catch {
    throw new AwsScanError(
      'The AWS SDK is not installed. Run `npm install @aws-sdk/client-ec2` alongside nxip-cli, or use `npx nxip-cli` which bundles it.'
    );
  }

  if (options.profile) {
    // Set before the first client is constructed: the SDK reads it when it
    // resolves the credential chain, not on every call.
    process.env.AWS_PROFILE = options.profile;
  }

  const seedRegion = options.regions?.[0] ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-1';
  let narrowed: string | null = null;
  const [regions, account] = await Promise.all([
    resolveAwsRegions(sdk, seedRegion, options.regions, (reason) => (narrowed = reason)),
    resolveAccountId(seedRegion),
  ]);

  const failedRegions: string[] = [];
  const scpDeniedRegions: string[] = [];
  const perRegion = await mapWithConcurrency(regions, REGION_CONCURRENCY, async (region) => {
    try {
      return await scanRegion(sdk, region, account);
    } catch (error) {
      // An identity that does not work will not work in the next region
      // either: stop and say so once, rather than once per region.
      if (isCredentialsFailure(error)) throw new AwsScanError(describeAwsFailure(error, AWS_PUBLIC_IP_PERMISSIONS));
      // A region the organization denies outright cannot hold addresses
      // anyone can use, so it counts as not in use and the account stays
      // whole (spec section 0c, item 2): otherwise every account under
      // Control Tower's region deny could never be uploaded. Named below.
      if (error instanceof ScpDeniedRegion) {
        scpDeniedRegions.push(region);
        return { records: [], prefixes: [], autoAssignSubnets: [], warnings: [] };
      }
      // Anything else (an opt-in region, a missing permission, throttling)
      // is that region's problem. Said, and the scan carries on (spec 4.1),
      // but the account is no longer read whole.
      failedRegions.push(region);
      return { records: [], prefixes: [], autoAssignSubnets: [], warnings: [`aws ${region}: ${describeAwsFailure(error, AWS_PUBLIC_IP_PERMISSIONS)}`] };
    }
  });

  const warnings = perRegion.flatMap((r) => r.warnings);
  if (scpDeniedRegions.length > 0) {
    const n = scpDeniedRegions.length;
    warnings.push(`aws: ${n} region${n === 1 ? ' is' : 's are'} denied by a service control policy and counted as not in use: ${[...scpDeniedRegions].sort().join(', ')}`);
  }

  return {
    records: perRegion.flatMap((r) => r.records),
    prefixes: [],
    autoAssignSubnets: perRegion.flatMap((r) => r.autoAssignSubnets),
    warnings,
    scopes: [{ cloud: 'aws', scope: account ?? 'unknown', problem: accountProblem(account, options.regions, narrowed, failedRegions) }],
  };
}

/**
 * Why this account cannot be uploaded whole, or null when it can. One
 * account is one scope, and every region is part of it, so a run that read
 * some regions and not others has not read the scope.
 */
function accountProblem(account: string | null, requested: string[] | undefined, narrowed: string | null, failedRegions: string[]): string | null {
  const problems: string[] = [];
  if (!account) problems.push('the AWS account id could not be read (sts:GetCallerIdentity)');
  if (requested && requested.length > 0) problems.push('only the regions passed with --region were read');
  // Even when an SCP is why: without the list, which regions exist and are
  // allowed is unknown, so the account cannot be called read whole.
  if (narrowed) problems.push(narrowed);
  if (failedRegions.length > 0) problems.push(`${failedRegions.length} region${failedRegions.length === 1 ? '' : 's'} could not be read (${[...failedRegions].sort().join(', ')})`);
  return problems.length > 0 ? problems.join('; ') : null;
}

async function scanRegion(sdk: typeof import('@aws-sdk/client-ec2'), region: string, account: string | null): Promise<PublicIpDiscovery> {
  const client = new sdk.EC2Client({ region });
  const warnings: string[] = [];

  // DescribeAddresses does not paginate. The other three do, and NextToken
  // is followed rather than assuming one page: an estate with enough
  // addresses to be worth costing is the kind that pages.
  //
  // The first call is the one that decides whether the region is denied
  // outright. Only a deny here counts: once something has been read, the
  // region is in use, and a deny on a later call is a failure like any other.
  let addresses: Address[];
  try {
    addresses = (await client.send(new sdk.DescribeAddressesCommand({}))).Addresses ?? [];
  } catch (error) {
    throw isScpExplicitDeny(error) ? new ScpDeniedRegion(region) : error;
  }

  const interfaces: NetworkInterface[] = [];
  let token: string | undefined;
  do {
    const page: DescribeNetworkInterfacesCommandOutput = await client.send(
      new sdk.DescribeNetworkInterfacesCommand({ NextToken: token, MaxResults: 1000 })
    );
    interfaces.push(...(page.NetworkInterfaces ?? []));
    token = page.NextToken;
  } while (token);

  const subnets: Subnet[] = [];
  token = undefined;
  do {
    const page: DescribeSubnetsCommandOutput = await client.send(new sdk.DescribeSubnetsCommand({ NextToken: token }));
    subnets.push(...(page.Subnets ?? []));
    token = page.NextToken;
  } while (token);

  const autoAssigning = subnets.filter((s) => s.MapPublicIpOnLaunch && s.SubnetId);
  const defaultVpcs = new Set<string>();
  if (autoAssigning.length > 0) {
    token = undefined;
    do {
      const page: DescribeVpcsCommandOutput = await client.send(new sdk.DescribeVpcsCommand({ NextToken: token }));
      for (const vpc of page.Vpcs ?? []) if (vpc.IsDefault && vpc.VpcId) defaultVpcs.add(vpc.VpcId);
      token = page.NextToken;
    } while (token);
  }

  // Instance state, for "attached to a stopped instance". Only the
  // instances an address points at are asked about, in batches by id.
  const interfaceById = new Map(interfaces.filter((n) => n.NetworkInterfaceId).map((n) => [n.NetworkInterfaceId as string, n]));
  const instanceIds = new Set<string>();
  for (const address of addresses) if (address.InstanceId) instanceIds.add(address.InstanceId);
  for (const ni of interfaces) if (ni.Attachment?.InstanceId && publicAssociations(ni).length > 0) instanceIds.add(ni.Attachment.InstanceId);
  const instances = new Map<string, Instance>();
  const ids = [...instanceIds];
  let instanceStateIncomplete = false;
  for (let i = 0; i < ids.length; i += INSTANCE_BATCH) {
    // An instance-id filter, not InstanceIds: with InstanceIds, one id that
    // no longer exists (an instance terminated between the two listings)
    // fails the whole call with InvalidInstanceID.NotFound. A filter returns
    // the ones that exist. Filtered results can page, so NextToken is
    // followed.
    try {
      let pageToken: string | undefined;
      do {
        const response: DescribeInstancesCommandOutput = await client.send(
          new sdk.DescribeInstancesCommand({ Filters: [{ Name: 'instance-id', Values: ids.slice(i, i + INSTANCE_BATCH) }], NextToken: pageToken })
        );
        for (const reservation of response.Reservations ?? []) {
          for (const instance of reservation.Instances ?? []) if (instance.InstanceId) instances.set(instance.InstanceId, instance);
        }
        pageToken = response.NextToken;
      } while (pageToken);
    } catch (error) {
      if (isCredentialsFailure(error)) throw error;
      // One batch failing (throttled, say) costs that batch's instance
      // state, not every batch after it.
      if (!instanceStateIncomplete) {
        // Without instance state, an EIP on a stopped instance reads as in
        // use: less useful, still true about the cost. Said rather than hidden.
        warnings.push(`aws ${region}: could not read instance state (${describeAwsFailure(error, 'ec2:DescribeInstances')}); some addresses on stopped instances may be reported as in use.`);
      }
      instanceStateIncomplete = true;
    }
  }

  const scope = account ?? interfaces[0]?.OwnerId ?? 'unknown';
  const records = new Map<string, DiscoveredPublicIp>();

  for (const address of addresses) {
    if (!address.PublicIp) continue;
    const ni = address.NetworkInterfaceId ? interfaceById.get(address.NetworkInterfaceId) : undefined;
    const instanceId = address.InstanceId ?? ni?.Attachment?.InstanceId ?? null;
    const instance = instanceId ? instances.get(instanceId) : undefined;
    const byoip = Boolean(address.PublicIpv4Pool) && address.PublicIpv4Pool !== 'amazon';
    records.set(address.PublicIp, {
      cloud: 'aws',
      scope,
      region,
      publicIp: address.PublicIp,
      kind: 'eip',
      resourceId: address.AllocationId ?? address.PublicIp,
      attachedTo: ni ? attributeInterface(ni) : instanceId ? { type: 'EC2 instance', id: instanceId } : null,
      vpcOrVnet: ni?.VpcId ?? instance?.VpcId ?? null,
      subnet: ni?.SubnetId ?? instance?.SubnetId ?? null,
      status: eipStatus(address, ni, instance),
      byoip,
      // Instance tags first, the address's own on top: an Elastic IP is
      // rarely tagged with an owner, the instance it serves usually is.
      tags: { ...tagsFromList(instance?.Tags), ...tagsFromList(address.Tags) },
      ownTagKeys: Object.keys(tagsFromList(address.Tags)),
      priceKey: byoip ? PRICE_KEYS.awsByoip : PRICE_KEYS.awsIpv4,
    });
  }

  const autoAssignedBySubnet = new Map<string, number>();
  for (const ni of interfaces) {
    const instance = ni.Attachment?.InstanceId ? instances.get(ni.Attachment.InstanceId) : undefined;
    for (const association of publicAssociations(ni)) {
      const ip = association.PublicIp as string;
      // Counted for the auto-assign finding only when an instance got the
      // address from the subnet setting: Amazon owns the addresses on some
      // service interfaces too (endpoints, Lambda), which the setting did
      // not hand out.
      if (association.IpOwnerId === 'amazon' && ni.SubnetId && ni.Attachment?.InstanceId && !isServiceInterface(ni)) {
        autoAssignedBySubnet.set(ni.SubnetId, (autoAssignedBySubnet.get(ni.SubnetId) ?? 0) + 1);
      }
      // Already known as an Elastic IP: the EIP record has its identity, and
      // took this interface's attachment above. Counting it again here is
      // the double count spec 4.1 warns about.
      if (records.has(ip)) continue;
      records.set(ip, {
        cloud: 'aws',
        scope,
        region,
        publicIp: ip,
        kind: interfaceKind(ni, association),
        resourceId: ni.NetworkInterfaceId ?? ip,
        attachedTo: attributeInterface(ni),
        vpcOrVnet: ni.VpcId ?? null,
        subnet: ni.SubnetId ?? null,
        status: instanceStopped(instance) ? 'attached_to_stopped' : 'in_use',
        byoip: false,
        tags: { ...tagsFromList(instance?.Tags), ...tagsFromList(ni.TagSet) },
        ownTagKeys: Object.keys(tagsFromList(ni.TagSet)),
        priceKey: PRICE_KEYS.awsIpv4,
      });
    }
  }

  const autoAssignSubnets: AutoAssignSubnet[] = autoAssigning.map((s) => ({
    scope,
    region,
    subnetId: s.SubnetId as string,
    vpcId: s.VpcId ?? null,
    defaultVpc: Boolean(s.DefaultForAz) || (s.VpcId ? defaultVpcs.has(s.VpcId) : false),
    autoAssignedCount: autoAssignedBySubnet.get(s.SubnetId as string) ?? 0,
    tags: tagsFromList(s.Tags),
  }));

  return { records: [...records.values()], prefixes: [], autoAssignSubnets, warnings };
}

/** A region whose first read was refused by an explicit deny in a service control policy. */
class ScpDeniedRegion extends Error {
  constructor(readonly region: string) {
    super(`${region} is denied by a service control policy`);
  }
}

/**
 * Every public association on an interface. The primary address's
 * association appears both on the interface and on its entry in
 * PrivateIpAddresses; secondary private addresses can carry their own
 * (spec 4.1), so both are read and deduplicated by public IP.
 */
export function publicAssociations(ni: NetworkInterface): NetworkInterfaceAssociation[] {
  const seen = new Map<string, NetworkInterfaceAssociation>();
  const candidates = [ni.Association, ...(ni.PrivateIpAddresses ?? []).map((p) => p.Association)];
  for (const association of candidates) {
    if (association?.PublicIp && !seen.has(association.PublicIp)) seen.set(association.PublicIp, association);
  }
  return [...seen.values()];
}

function instanceStopped(instance: Instance | undefined): boolean {
  const state = instance?.State?.Name;
  return state === 'stopped' || state === 'stopping';
}

/**
 * Spec 4.1's classification. Idle: not associated, or associated with an
 * interface that is attached to nothing (an EIP parked on a spare ENI is
 * still idle money). On a stopped instance: attached, but nothing is using
 * it. Everything else is in use.
 */
export function eipStatus(address: Address, ni: NetworkInterface | undefined, instance: Instance | undefined): PublicIpStatus {
  if (!address.AssociationId) return 'idle';
  // Only an ordinary interface can be "parked". One AWS manages for a
  // service (a NAT gateway's, a load balancer's) is in use by that service
  // whether or not it reports an attachment, and calling it idle would tell
  // someone to release their NAT gateway's address.
  if (ni && !ni.Attachment && !address.InstanceId && !isServiceInterface(ni)) return 'idle';
  if (instanceStopped(instance)) return 'attached_to_stopped';
  return 'in_use';
}

/**
 * An association with an AllocationId is an Elastic IP that DescribeAddresses
 * did not return (rare: another account's, shared). One Amazon assigned to
 * an ordinary interface is auto-assigned; anything on an interface AWS
 * manages for a service (load balancer, NAT gateway, endpoint) is
 * service-managed.
 */
function interfaceKind(ni: NetworkInterface, association: NetworkInterfaceAssociation): DiscoveredPublicIp['kind'] {
  if (association.AllocationId) return 'eip';
  return association.IpOwnerId === 'amazon' && !isServiceInterface(ni) ? 'auto_assigned' : 'service_managed';
}

/** An interface AWS created and manages for a service, rather than one a person attached to an instance. */
function isServiceInterface(ni: NetworkInterface): boolean {
  return Boolean(ni.RequesterManaged) || (ni.InterfaceType !== undefined && ni.InterfaceType !== 'interface');
}

/**
 * Best-effort service attribution from the interface, in the spec's order
 * (4.1). The load balancer's id is its "app/name/hash" from the
 * description, which is what the console and ARN show.
 */
export function attributeInterface(ni: NetworkInterface): { type: string; id: string | null } {
  const description = ni.Description ?? '';
  const eniId = ni.NetworkInterfaceId ?? null;
  // The API documents `natGateway`; the spec (and older responses) say
  // `nat_gateway`. Either is a NAT gateway.
  const type: string = ni.InterfaceType ?? '';
  if (type === 'natGateway' || type === 'nat_gateway') return { type: 'NAT Gateway', id: /nat-[0-9a-f]+/.exec(description)?.[0] ?? eniId };
  if (ni.InterfaceType === 'network_load_balancer') return { type: 'NLB', id: description.startsWith('ELB ') ? description.slice(4) : eniId };
  if (description.startsWith('ELB app/')) return { type: 'ALB', id: description.slice(4) };
  if (description.startsWith('ELB net/')) return { type: 'NLB', id: description.slice(4) };
  if (description.includes('RDS Network Interface')) return { type: 'RDS', id: eniId };
  if (ni.Attachment?.InstanceId) return { type: 'EC2 instance', id: ni.Attachment.InstanceId };
  if (ni.InterfaceType && ni.InterfaceType !== 'interface') return { type: ni.InterfaceType, id: eniId };
  return { type: 'Unknown', id: eniId };
}
