import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import {
  DescribeAddressesCommand,
  DescribeInstancesCommand,
  DescribeNetworkInterfacesCommand,
  DescribeRegionsCommand,
  DescribeSubnetsCommand,
  DescribeVpcsCommand,
  EC2Client,
  type NetworkInterface,
} from '@aws-sdk/client-ec2';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { discoverAwsPublicIps } from '../src/public-ip/discovery/aws.js';
import { buildPublicIpSection } from '../src/public-ip/findings/index.js';
import { createPriceBook } from '../src/public-ip/pricing/index.js';
import { AwsScanError, isScpExplicitDeny } from '../src/aws.js';

// The real EC2Client and command classes, with send() answered per region
// from the fixtures below. The discovery imports the SDK lazily, and the
// mock patches the shared class, so the lazily-imported client is the
// mocked one.
const ec2 = mockClient(EC2Client);
const sts = mockClient(STSClient);

const ACCOUNT = '111122223333';

/** One region's estate: every case in spec section 8's AWS list. */
const LONDON = {
  addresses: [
    // Idle: never associated.
    { PublicIp: '18.130.0.1', AllocationId: 'eipalloc-idle', PublicIpv4Pool: 'amazon', Tags: [{ Key: 'owner', Value: 'payments' }] },
    // On a stopped instance.
    { PublicIp: '18.130.0.2', AllocationId: 'eipalloc-stopped', AssociationId: 'eipassoc-2', InstanceId: 'i-stopped', NetworkInterfaceId: 'eni-stopped', PublicIpv4Pool: 'amazon' },
    // On an ENI that is attached to a running instance: also listed by DescribeNetworkInterfaces.
    { PublicIp: '18.130.0.3', AllocationId: 'eipalloc-running', AssociationId: 'eipassoc-3', InstanceId: 'i-running', NetworkInterfaceId: 'eni-running', PublicIpv4Pool: 'amazon' },
    // The NAT gateway's EIP.
    { PublicIp: '18.130.0.4', AllocationId: 'eipalloc-nat', AssociationId: 'eipassoc-4', NetworkInterfaceId: 'eni-nat', PublicIpv4Pool: 'amazon' },
    // BYOIP, idle.
    { PublicIp: '198.51.100.7', AllocationId: 'eipalloc-byoip', PublicIpv4Pool: 'ipv4pool-ec2-0abc' },
    // Associated with a spare ENI that is attached to nothing: idle money.
    { PublicIp: '18.130.0.5', AllocationId: 'eipalloc-parked', AssociationId: 'eipassoc-5', NetworkInterfaceId: 'eni-spare', PublicIpv4Pool: 'amazon' },
  ],
  interfaces: [
    {
      NetworkInterfaceId: 'eni-stopped', OwnerId: ACCOUNT, InterfaceType: 'interface', VpcId: 'vpc-main', SubnetId: 'subnet-a',
      Attachment: { InstanceId: 'i-stopped' },
      Association: { PublicIp: '18.130.0.2', IpOwnerId: ACCOUNT, AllocationId: 'eipalloc-stopped' },
      PrivateIpAddresses: [{ Primary: true, Association: { PublicIp: '18.130.0.2', IpOwnerId: ACCOUNT, AllocationId: 'eipalloc-stopped' } }],
    },
    {
      NetworkInterfaceId: 'eni-running', OwnerId: ACCOUNT, InterfaceType: 'interface', VpcId: 'vpc-main', SubnetId: 'subnet-a',
      Attachment: { InstanceId: 'i-running' },
      Association: { PublicIp: '18.130.0.3', IpOwnerId: ACCOUNT, AllocationId: 'eipalloc-running' },
      PrivateIpAddresses: [
        { Primary: true, Association: { PublicIp: '18.130.0.3', IpOwnerId: ACCOUNT, AllocationId: 'eipalloc-running' } },
        // A secondary private IP with its own auto-assigned public association.
        { Primary: false, Association: { PublicIp: '3.8.0.9', IpOwnerId: 'amazon' } },
      ],
    },
    {
      // Auto-assigned at launch in an auto-assign subnet.
      NetworkInterfaceId: 'eni-auto', OwnerId: ACCOUNT, InterfaceType: 'interface', VpcId: 'vpc-default', SubnetId: 'subnet-default',
      Attachment: { InstanceId: 'i-auto' },
      Association: { PublicIp: '3.8.0.1', IpOwnerId: 'amazon' },
      PrivateIpAddresses: [{ Primary: true, Association: { PublicIp: '3.8.0.1', IpOwnerId: 'amazon' } }],
    },
    {
      NetworkInterfaceId: 'eni-nat', OwnerId: ACCOUNT, InterfaceType: 'natGateway', RequesterManaged: true, VpcId: 'vpc-main', SubnetId: 'subnet-a',
      Description: 'Interface for NAT Gateway nat-0123456789abcdef0',
      Association: { PublicIp: '18.130.0.4', IpOwnerId: ACCOUNT, AllocationId: 'eipalloc-nat' },
    },
    ...[1, 2, 3].map((n) => ({
      // An ALB spread over three subnets: three ENIs, three addresses.
      NetworkInterfaceId: `eni-alb-${n}`, OwnerId: ACCOUNT, InterfaceType: 'interface', RequesterManaged: true, VpcId: 'vpc-main', SubnetId: `subnet-${n}`,
      Description: 'ELB app/web/50dc6c495c0c9188',
      Association: { PublicIp: `35.176.0.${n}`, IpOwnerId: 'amazon-elb' },
    })),
    { NetworkInterfaceId: 'eni-spare', OwnerId: ACCOUNT, InterfaceType: 'interface', VpcId: 'vpc-main', SubnetId: 'subnet-a', Association: { PublicIp: '18.130.0.5', IpOwnerId: ACCOUNT, AllocationId: 'eipalloc-parked' } },
    // A private-only interface: nothing public, must not appear.
    { NetworkInterfaceId: 'eni-private', OwnerId: ACCOUNT, InterfaceType: 'interface', VpcId: 'vpc-main', SubnetId: 'subnet-a', Attachment: { InstanceId: 'i-private' } },
  ] as NetworkInterface[],
  subnets: [
    { SubnetId: 'subnet-default', VpcId: 'vpc-default', MapPublicIpOnLaunch: true, DefaultForAz: true },
    { SubnetId: 'subnet-public', VpcId: 'vpc-main', MapPublicIpOnLaunch: true, Tags: [{ Key: 'Name', Value: 'public' }] },
    { SubnetId: 'subnet-a', VpcId: 'vpc-main', MapPublicIpOnLaunch: false },
  ],
  instances: [
    { InstanceId: 'i-stopped', State: { Name: 'stopped' as const }, Tags: [{ Key: 'team', Value: 'data' }] },
    { InstanceId: 'i-running', State: { Name: 'running' as const }, Tags: [{ Key: 'Owner', Value: 'web' }] },
    { InstanceId: 'i-auto', State: { Name: 'running' as const } },
  ],
};

function stubLondon() {
  ec2.on(DescribeAddressesCommand).resolves({ Addresses: LONDON.addresses });
  // Two pages, to prove NextToken is followed.
  ec2.on(DescribeNetworkInterfacesCommand).resolves({ NetworkInterfaces: LONDON.interfaces.slice(0, 4), NextToken: 'page2' });
  ec2.on(DescribeNetworkInterfacesCommand, { NextToken: 'page2', MaxResults: 1000 }).resolves({ NetworkInterfaces: LONDON.interfaces.slice(4) });
  ec2.on(DescribeSubnetsCommand).resolves({ Subnets: LONDON.subnets });
  ec2.on(DescribeVpcsCommand).resolves({ Vpcs: [{ VpcId: 'vpc-default', IsDefault: true }, { VpcId: 'vpc-main', IsDefault: false }] });
  ec2.on(DescribeInstancesCommand).resolves({ Reservations: [{ Instances: LONDON.instances }] });
}

describe('AWS public IP discovery', () => {
  beforeEach(() => {
    ec2.reset();
    sts.reset();
    sts.on(GetCallerIdentityCommand).resolves({ Account: ACCOUNT });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  async function discover() {
    stubLondon();
    return discoverAwsPublicIps({ regions: ['eu-west-2'] });
  }
  const find = (records: Awaited<ReturnType<typeof discover>>['records'], ip: string) => records.find((r) => r.publicIp === ip);

  it('finds every public address once: EIPs, auto-assigned, secondary and ALB, with the EIP/ENI overlap merged', async () => {
    const { records } = await discover();
    expect(records.map((r) => r.publicIp).sort()).toEqual(
      ['18.130.0.1', '18.130.0.2', '18.130.0.3', '18.130.0.4', '18.130.0.5', '198.51.100.7', '3.8.0.1', '3.8.0.9', '35.176.0.1', '35.176.0.2', '35.176.0.3'].sort()
    );
    expect(records.every((r) => r.scope === ACCOUNT && r.region === 'eu-west-2')).toBe(true);
  });

  it('classifies an unassociated EIP as idle', async () => {
    expect(find((await discover()).records, '18.130.0.1')).toMatchObject({ kind: 'eip', status: 'idle', resourceId: 'eipalloc-idle', tags: { owner: 'payments' } });
  });

  it('classifies an EIP on a spare, unattached ENI as idle', async () => {
    expect(find((await discover()).records, '18.130.0.5')?.status).toBe('idle');
  });

  it('classifies an EIP on a stopped instance, and takes the instance\'s tags for ownership', async () => {
    expect(find((await discover()).records, '18.130.0.2')).toMatchObject({
      status: 'attached_to_stopped',
      attachedTo: { type: 'EC2 instance', id: 'i-stopped' },
      tags: { team: 'data' },
    });
  });

  it('records which tags are the address\'s own, apart from the instance\'s, and keeps that out of the report', async () => {
    const discovery = await discover();
    expect(find(discovery.records, '18.130.0.1')?.ownTagKeys).toEqual(['owner']);
    // On a stopped instance whose tags it carries, but with none of its own.
    expect(find(discovery.records, '18.130.0.2')?.ownTagKeys).toEqual([]);
    const section = buildPublicIpSection(discovery, { priceBook: createPriceBook() });
    expect(JSON.stringify(section)).not.toContain('ownTagKeys');
  });

  it('keeps the EIP identity for an address both listings see', async () => {
    expect(find((await discover()).records, '18.130.0.3')).toMatchObject({ kind: 'eip', resourceId: 'eipalloc-running', status: 'in_use', vpcOrVnet: 'vpc-main', subnet: 'subnet-a' });
  });

  it('reads a public association on a secondary private IP', async () => {
    expect(find((await discover()).records, '3.8.0.9')).toMatchObject({ kind: 'auto_assigned', resourceId: 'eni-running', status: 'in_use' });
  });

  it('labels an auto-assigned address on an instance', async () => {
    expect(find((await discover()).records, '3.8.0.1')).toMatchObject({ kind: 'auto_assigned', attachedTo: { type: 'EC2 instance', id: 'i-auto' } });
  });

  it('counts an ALB over three subnets as three service-managed addresses', async () => {
    const alb = (await discover()).records.filter((r) => r.attachedTo?.type === 'ALB');
    expect(alb).toHaveLength(3);
    expect(alb.every((r) => r.kind === 'service_managed' && r.attachedTo?.id === 'app/web/50dc6c495c0c9188')).toBe(true);
  });

  it('counts a NAT gateway\'s EIP once, attributed to the NAT gateway', async () => {
    const nat = (await discover()).records.filter((r) => r.publicIp === '18.130.0.4');
    expect(nat).toHaveLength(1);
    // In use, though its service-managed ENI reports no attachment: calling it
    // idle would tell someone to release their NAT gateway's address.
    expect(nat[0]).toMatchObject({ kind: 'eip', status: 'in_use', attachedTo: { type: 'NAT Gateway', id: 'nat-0123456789abcdef0' } });
  });

  it('marks a BYOIP EIP, which costs nothing', async () => {
    const discovery = await discover();
    expect(find(discovery.records, '198.51.100.7')).toMatchObject({ byoip: true, priceKey: 'aws:byoip' });
    const section = buildPublicIpSection(discovery, { priceBook: createPriceBook() });
    expect(section.records.find((r) => r.publicIp === '198.51.100.7')?.monthlyCostUsd).toBe(0);
  });

  it('reports auto-assign subnets with their attached auto-assigned count and default-VPC flag', async () => {
    const { autoAssignSubnets } = await discover();
    expect(autoAssignSubnets).toEqual([
      expect.objectContaining({ subnetId: 'subnet-default', defaultVpc: true, autoAssignedCount: 1 }),
      expect.objectContaining({ subnetId: 'subnet-public', defaultVpc: false, autoAssignedCount: 0, tags: { Name: 'public' } }),
    ]);
  });

  it('counts only instances that got an address from the auto-assign setting, not service interfaces', async () => {
    stubLondon();
    // A service-managed interface in the same subnet whose address Amazon
    // also owns: not an instance the subnet setting gave an address to.
    const endpoint = {
      NetworkInterfaceId: 'eni-endpoint', OwnerId: ACCOUNT, InterfaceType: 'vpc_endpoint', RequesterManaged: true, VpcId: 'vpc-default', SubnetId: 'subnet-default',
      Association: { PublicIp: '3.8.0.50', IpOwnerId: 'amazon' },
    } as NetworkInterface;
    ec2.on(DescribeNetworkInterfacesCommand, { NextToken: 'page2', MaxResults: 1000 }).resolves({ NetworkInterfaces: [...LONDON.interfaces.slice(4), endpoint] });
    const { autoAssignSubnets } = await discoverAwsPublicIps({ regions: ['eu-west-2'] });
    expect(autoAssignSubnets.find((s) => s.subnetId === 'subnet-default')?.autoAssignedCount).toBe(1);
  });

  it('does not count an Amazon-owned address on an unattached ordinary interface', async () => {
    stubLondon();
    // Not a service interface, and attached to no instance: the subnet
    // setting gave no instance this address.
    const detached = {
      NetworkInterfaceId: 'eni-detached', OwnerId: ACCOUNT, InterfaceType: 'interface', VpcId: 'vpc-default', SubnetId: 'subnet-default',
      Association: { PublicIp: '3.8.0.60', IpOwnerId: 'amazon' },
    } as NetworkInterface;
    ec2.on(DescribeNetworkInterfacesCommand, { NextToken: 'page2', MaxResults: 1000 }).resolves({ NetworkInterfaces: [...LONDON.interfaces.slice(4), detached] });
    const { autoAssignSubnets } = await discoverAwsPublicIps({ regions: ['eu-west-2'] });
    expect(autoAssignSubnets.find((s) => s.subnetId === 'subnet-default')?.autoAssignedCount).toBe(1);
  });

  it('asks only about the instances an address points at', async () => {
    await discover();
    const asked = ec2.commandCalls(DescribeInstancesCommand).flatMap((c) => c.args[0].input.Filters?.find((f) => f.Name === 'instance-id')?.Values ?? []);
    expect(asked.sort()).toEqual(['i-auto', 'i-running', 'i-stopped']);
  });

  it('costs it: ten charged addresses at $3.65, BYOIP free', async () => {
    const section = buildPublicIpSection(await discover(), { priceBook: createPriceBook() });
    expect(section.summary).toMatchObject({ totalAddresses: 11, totalMonthlyUsd: 36.5, idleAddresses: 3, idleMonthlyUsd: 7.3 });
    expect(section.summary.byOwner).toMatchObject({ payments: { addresses: 1, monthlyUsd: 3.65 }, data: { addresses: 1 }, web: { addresses: 2 } });
  });

  it('turns a denied region into a warning and carries on with the others', async () => {
    stubLondon();
    const denied = Object.assign(new Error('You are not authorized to perform this operation.'), { name: 'UnauthorizedOperation' });
    ec2.on(DescribeAddressesCommand).callsFake(async (_input, getClient) => {
      const region = await (getClient() as EC2Client).config.region();
      if (region === 'ap-east-1') throw denied;
      return { Addresses: LONDON.addresses };
    });
    const result = await discoverAwsPublicIps({ regions: ['eu-west-2', 'ap-east-1'] });
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(/^aws ap-east-1: Access denied\. This command needs read-only ec2:DescribeAddresses/);
    expect(result.records.length).toBe(11);
  });

  // The errors EC2 returns, word for word apart from the account and the
  // encoded message. An explicit deny in a service control policy (what
  // Control Tower's region deny produces) names the SCP; a missing grant on
  // the identity names no policy that allows it.
  const scpDeny = (action: string) =>
    Object.assign(
      new Error(
        `You are not authorized to perform this operation. User: arn:aws:sts::${ACCOUNT}:assumed-role/ReadOnly/nxip is not authorized to perform: ${action} with an explicit deny in a service control policy. Encoded authorization failure message: 4Zx0Qm`
      ),
      { name: 'UnauthorizedOperation' }
    );
  const identityDeny = (action: string) =>
    Object.assign(
      new Error(
        `You are not authorized to perform this operation. User: arn:aws:sts::${ACCOUNT}:assumed-role/ReadOnly/nxip is not authorized to perform: ${action} because no identity-based policy allows the ${action} action. Encoded authorization failure message: 9Kp2Lr`
      ),
      { name: 'UnauthorizedOperation' }
    );
  const throttled = () => Object.assign(new Error('Request limit exceeded.'), { name: 'RequestLimitExceeded' });

  /** Two regions; ap-east-1's calls fail the way `fail` says. */
  function stubWithDeniedRegion(fail: { addresses?: Error; interfaces?: Error }) {
    stubLondon();
    ec2.on(DescribeRegionsCommand).resolves({ Regions: [{ RegionName: 'eu-west-2' }, { RegionName: 'ap-east-1' }] });
    ec2.on(DescribeAddressesCommand).callsFake(async (_input, getClient) => {
      if (fail.addresses && (await (getClient() as EC2Client).config.region()) === 'ap-east-1') throw fail.addresses;
      return { Addresses: LONDON.addresses };
    });
    if (fail.interfaces) {
      ec2.on(DescribeNetworkInterfacesCommand).callsFake(async (input: { NextToken?: string }, getClient) => {
        if ((await (getClient() as EC2Client).config.region()) === 'ap-east-1') throw fail.interfaces;
        return input.NextToken ? { NetworkInterfaces: LONDON.interfaces.slice(4) } : { NetworkInterfaces: LONDON.interfaces.slice(0, 4), NextToken: 'page2' };
      });
    }
  }

  describe('a region denied by a service control policy (spec 0c, item 2)', () => {
    it('counts as not in use: the account stays whole, and the region is named', async () => {
      stubWithDeniedRegion({ addresses: scpDeny('ec2:DescribeAddresses') });
      const result = await discoverAwsPublicIps({});
      expect(result.scopes).toEqual([{ cloud: 'aws', scope: ACCOUNT, problem: null }]);
      expect(result.warnings).toEqual(['aws: 1 region is denied by a service control policy and counted as not in use: ap-east-1']);
      expect(result.records.length).toBe(11);
    });

    it('does not count an access denied that names no SCP: that is a missing grant', async () => {
      stubWithDeniedRegion({ addresses: identityDeny('ec2:DescribeAddresses') });
      const [scope] = (await discoverAwsPublicIps({})).scopes ?? [];
      expect(scope?.problem).toBe('1 region could not be read (ap-east-1)');
    });

    it('does not count throttling', async () => {
      stubWithDeniedRegion({ addresses: throttled() });
      const [scope] = (await discoverAwsPublicIps({})).scopes ?? [];
      expect(scope?.problem).toBe('1 region could not be read (ap-east-1)');
    });

    it('does not count an SCP deny after the region has answered: it is in use', async () => {
      stubWithDeniedRegion({ interfaces: scpDeny('ec2:DescribeNetworkInterfaces') });
      const [scope] = (await discoverAwsPublicIps({})).scopes ?? [];
      expect(scope?.problem).toBe('1 region could not be read (ap-east-1)');
    });

    it('when the region list itself is SCP-denied, says so and how to fix it, and the account is not whole', async () => {
      stubLondon();
      ec2.on(DescribeRegionsCommand).rejects(scpDeny('ec2:DescribeRegions'));
      const stderr: string[] = [];
      vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void stderr.push(a.join(' ')));
      const [scope] = (await discoverAwsPublicIps({})).scopes ?? [];
      expect(scope?.problem).toBe(
        'the region list could not be read: ec2:DescribeRegions is denied in us-east-1 by a service control policy (set AWS_REGION to a region your organization allows)'
      );
      expect(stderr.join('\n')).toContain('Set AWS_REGION to a region your organization allows');
    });

    it('recognises only the SCP wording on an access-denied error', () => {
      expect(isScpExplicitDeny(scpDeny('ec2:DescribeAddresses'))).toBe(true);
      expect(isScpExplicitDeny(Object.assign(new Error('User: x is not authorized to perform: ec2:DescribeAddresses with an explicit deny in a service control policy'), { name: 'AccessDenied' }))).toBe(true);
      expect(isScpExplicitDeny(identityDeny('ec2:DescribeAddresses'))).toBe(false);
      expect(isScpExplicitDeny(Object.assign(new Error('with an explicit deny in a service control policy'), { name: 'ThrottlingException' }))).toBe(false);
    });
  });

  // The scope an upload may send. An account read in part must say so, or
  // --upload would mark every address in the unread regions gone.
  describe('the account as an upload scope', () => {
    it('is whole when every region was enumerated and read', async () => {
      stubLondon();
      ec2.on(DescribeRegionsCommand).resolves({ Regions: [{ RegionName: 'eu-west-2' }, { RegionName: 'us-east-1' }] });
      expect((await discoverAwsPublicIps({})).scopes).toEqual([{ cloud: 'aws', scope: ACCOUNT, problem: null }]);
    });

    it('is not whole when a region could not be read, and names it', async () => {
      stubLondon();
      ec2.on(DescribeRegionsCommand).resolves({ Regions: [{ RegionName: 'eu-west-2' }, { RegionName: 'ap-east-1' }] });
      ec2.on(DescribeAddressesCommand).callsFake(async (_input, getClient) => {
        if ((await (getClient() as EC2Client).config.region()) === 'ap-east-1') throw Object.assign(new Error('denied'), { name: 'UnauthorizedOperation' });
        return { Addresses: LONDON.addresses };
      });
      const [scope] = (await discoverAwsPublicIps({})).scopes ?? [];
      expect(scope?.problem).toBe('1 region could not be read (ap-east-1)');
    });

    it('is not whole when the region list fell back to one region', async () => {
      stubLondon();
      ec2.on(DescribeRegionsCommand).rejects(Object.assign(new Error('denied'), { name: 'UnauthorizedOperation' }));
      const [scope] = (await discoverAwsPublicIps({})).scopes ?? [];
      expect(scope?.problem).toMatch(/region list could not be read \(ec2:DescribeRegions\), so only us-east-1 was/);
    });

    it('is not whole when --region narrowed it', async () => {
      const [scope] = (await discover()).scopes ?? [];
      expect(scope?.problem).toBe('only the regions passed with --region were read');
    });

    it('is not whole when the account id is unknown', async () => {
      stubLondon();
      ec2.on(DescribeRegionsCommand).resolves({ Regions: [{ RegionName: 'eu-west-2' }] });
      sts.on(GetCallerIdentityCommand).rejects(new Error('denied'));
      const [scope] = (await discoverAwsPublicIps({})).scopes ?? [];
      expect(scope).toMatchObject({ scope: 'unknown', problem: expect.stringContaining('sts:GetCallerIdentity') });
    });
  });

  it('stops, once, on credentials that do not work', async () => {
    stubLondon();
    ec2.on(DescribeAddressesCommand).rejects(Object.assign(new Error('Could not load credentials from any providers'), { name: 'CredentialsProviderError' }));
    await expect(discoverAwsPublicIps({ regions: ['eu-west-2', 'us-east-1'] })).rejects.toThrow(AwsScanError);
  });

  it('enumerates regions when none are given', async () => {
    stubLondon();
    ec2.on(DescribeRegionsCommand).resolves({ Regions: [{ RegionName: 'eu-west-2' }, { RegionName: 'us-east-1' }] });
    const result = await discoverAwsPublicIps({});
    expect(new Set(result.records.map((r) => r.region))).toEqual(new Set(['eu-west-2', 'us-east-1']));
  });

  // DescribeInstances with InstanceIds fails the whole call when any one
  // id no longer exists (InvalidInstanceID.NotFound): an instance
  // terminated between the two listings is enough. An instance-id filter
  // returns what exists. The mock answers as EC2 does in both cases.
  function describeInstancesLikeEc2(instances: { InstanceId: string; State: { Name: 'stopped' | 'running' } }[]) {
    ec2.on(DescribeInstancesCommand).callsFake(async (input: { InstanceIds?: string[]; Filters?: { Name?: string; Values?: string[] }[] }) => {
      if (input.InstanceIds?.some((id) => !instances.find((i) => i.InstanceId === id))) {
        throw Object.assign(new Error('The instance ID does not exist'), { name: 'InvalidInstanceID.NotFound' });
      }
      const wanted = input.InstanceIds ?? input.Filters?.find((f) => f.Name === 'instance-id')?.Values ?? [];
      return { Reservations: [{ Instances: instances.filter((i) => wanted.includes(i.InstanceId)) }] };
    });
  }

  it('still sees a stopped instance when another referenced instance no longer exists', async () => {
    stubLondon();
    describeInstancesLikeEc2([
      { InstanceId: 'i-stopped', State: { Name: 'stopped' } },
      { InstanceId: 'i-running', State: { Name: 'running' } },
    ]);
    const { records, warnings } = await discoverAwsPublicIps({ regions: ['eu-west-2'] });
    expect(records.find((r) => r.publicIp === '18.130.0.2')?.status).toBe('attached_to_stopped');
    expect(warnings).toEqual([]);
  });

  it('follows NextToken on the filtered instance read', async () => {
    stubLondon();
    // A filtered DescribeInstances can page; the stopped instance is on page two.
    ec2.on(DescribeInstancesCommand).callsFake(async (input: { NextToken?: string }) =>
      input.NextToken === 'instances-page2'
        ? { Reservations: [{ Instances: [{ InstanceId: 'i-stopped', State: { Name: 'stopped' } }] }] }
        : { Reservations: [{ Instances: [{ InstanceId: 'i-running', State: { Name: 'running' } }] }], NextToken: 'instances-page2' }
    );
    const { records } = await discoverAwsPublicIps({ regions: ['eu-west-2'] });
    expect(records.find((r) => r.publicIp === '18.130.0.2')?.status).toBe('attached_to_stopped');
  });

  it('a failed instance batch does not abandon the batches after it', async () => {
    stubLondon();
    // 150 instances, each with an idle-looking associated EIP, the stopped
    // one last: it falls in the second batch of 100.
    const many = Array.from({ length: 150 }, (_, n) => ({ PublicIp: `52.0.${Math.floor(n / 250)}.${n % 250}`, AllocationId: `eipalloc-${n}`, AssociationId: `eipassoc-${n}`, InstanceId: n === 149 ? 'i-late-stopped' : `i-${n}`, PublicIpv4Pool: 'amazon' }));
    ec2.on(DescribeAddressesCommand).resolves({ Addresses: many });
    let call = 0;
    ec2.on(DescribeInstancesCommand).callsFake(async () => {
      call++;
      if (call === 1) throw Object.assign(new Error('Rate exceeded'), { name: 'RequestLimitExceeded' });
      return { Reservations: [{ Instances: [{ InstanceId: 'i-late-stopped', State: { Name: 'stopped' } }] }] };
    });
    const { records, warnings } = await discoverAwsPublicIps({ regions: ['eu-west-2'] });
    expect(records.find((r) => r.resourceId === 'eipalloc-149')?.status).toBe('attached_to_stopped');
    expect(warnings).toEqual([expect.stringContaining('could not read instance state')]);
  });

  it('makes no call but Describe*', async () => {
    await discover();
    const names = ec2.calls().map((c) => (c.args[0] as { constructor: { name: string } }).constructor.name);
    expect(names.length).toBeGreaterThan(0);
    expect(names.every((n) => /^Describe[A-Za-z]+Command$/.test(n))).toBe(true);
  });
});
