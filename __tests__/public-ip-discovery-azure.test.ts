import { describe, expect, it, vi } from 'vitest';
import type { NetworkInterface, PublicIPAddress, PublicIPPrefix } from '@azure/arm-network';
import { discoverAzurePublicIps, listVmPowerStates, type AzureSubscriptionReader } from '../src/public-ip/discovery/azure.js';
import { buildPublicIpSection } from '../src/public-ip/findings/index.js';
import { createPriceBook, type AzurePriceTable } from '../src/public-ip/pricing/index.js';
import { AzureScanError } from '../src/azure.js';

const SUB = '00000000-0000-0000-0000-000000000001';
const RG = `/subscriptions/${SUB}/resourceGroups/rg/providers/Microsoft.Network`;
const VM = `/subscriptions/${SUB}/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines`;

// Fixed prices, so the costs below do not move when the bundled table is
// regenerated.
const AZURE: AzurePriceTable = {
  generatedAt: '2026-01-01',
  currency: 'USD',
  regions: { uksouth: { 'azure:Standard:Static:Regional': 0.005, 'azure:Basic:Dynamic:Regional': 0.004, 'azure:prefix:Regional': 0.006 } },
  default: {},
};
const book = createPriceBook({ azure: AZURE });

const ADDRESSES: PublicIPAddress[] = [
  // On a NAT gateway: natGateway is set, ipConfiguration is not. Not idle.
  { id: `${RG}/publicIPAddresses/nat-pip`, name: 'nat-pip', location: 'uksouth', ipAddress: '20.0.0.1', sku: { name: 'Standard', tier: 'Regional' }, publicIPAllocationMethod: 'Static', publicIPAddressVersion: 'IPv4', natGateway: { id: `${RG}/natGateways/nat` }, tags: { team: 'platform' } },
  // Attached to nothing.
  { id: `${RG}/publicIPAddresses/spare`, name: 'spare', location: 'uksouth', ipAddress: '20.0.0.2', sku: { name: 'Standard' }, publicIPAllocationMethod: 'Static', publicIPAddressVersion: 'IPv4' },
  // Dynamic, on a deallocated VM: released, so not billed.
  { id: `${RG}/publicIPAddresses/dyn`, name: 'dyn', location: 'uksouth', ipAddress: undefined, sku: { name: 'Basic' }, publicIPAllocationMethod: 'Dynamic', publicIPAddressVersion: 'IPv4', ipConfiguration: { id: `${RG}/networkInterfaces/vm1-nic/ipConfigurations/ipconfig1` } },
  // Static, on the same deallocated VM: still billed, so waste.
  { id: `${RG}/publicIPAddresses/static-on-stopped`, name: 'static-on-stopped', location: 'uksouth', ipAddress: '20.0.0.3', sku: { name: 'Standard' }, publicIPAllocationMethod: 'Static', publicIPAddressVersion: 'IPv4', ipConfiguration: { id: `${RG}/networkInterfaces/vm1-nic/ipConfigurations/ipconfig2` } },
  // On a running VM.
  { id: `${RG}/publicIPAddresses/web`, name: 'web', location: 'uksouth', ipAddress: '20.0.0.4', sku: { name: 'Standard' }, publicIPAllocationMethod: 'Static', publicIPAddressVersion: 'IPv4', ipConfiguration: { id: `${RG}/networkInterfaces/vm2-nic/ipConfigurations/ipconfig1` } },
  // On a load balancer frontend.
  { id: `${RG}/publicIPAddresses/lb`, name: 'lb', location: 'uksouth', ipAddress: '20.0.0.5', sku: { name: 'Standard' }, publicIPAllocationMethod: 'Static', publicIPAddressVersion: 'IPv4', ipConfiguration: { id: `${RG}/loadBalancers/front/frontendIPConfigurations/fe` } },
  // Allocated from the prefix below: the prefix carries its cost.
  { id: `${RG}/publicIPAddresses/egress-0`, name: 'egress-0', location: 'uksouth', ipAddress: '20.1.0.1', sku: { name: 'Standard' }, publicIPAllocationMethod: 'Static', publicIPAddressVersion: 'IPv4', publicIPPrefix: { id: `${RG}/publicIPPrefixes/egress` }, ipConfiguration: { id: `${RG}/loadBalancers/out/frontendIPConfigurations/o1` } },
  { id: `${RG}/publicIPAddresses/egress-1`, name: 'egress-1', location: 'uksouth', ipAddress: '20.1.0.2', sku: { name: 'Standard' }, publicIPAllocationMethod: 'Static', publicIPAddressVersion: 'IPv4', publicIPPrefix: { id: `${RG}/publicIPPrefixes/egress` }, ipConfiguration: { id: `${RG}/loadBalancers/out/frontendIPConfigurations/o2` } },
  // IPv6: free, and out of scope.
  { id: `${RG}/publicIPAddresses/v6`, name: 'v6', location: 'uksouth', ipAddress: '2603::1', sku: { name: 'Standard' }, publicIPAllocationMethod: 'Static', publicIPAddressVersion: 'IPv6' },
];

const PREFIXES: PublicIPPrefix[] = [
  // A /30 with two of four allocated: 50% used, so not under-used.
  { id: `${RG}/publicIPPrefixes/egress`, name: 'egress', location: 'uksouth', prefixLength: 30, ipPrefix: '20.1.0.0/30', publicIPAddressVersion: 'IPv4', sku: { name: 'Standard', tier: 'Regional' }, publicIPAddresses: [{ id: 'a' }, { id: 'b' }] },
  // A /28 with one of sixteen: under-used.
  { id: `${RG}/publicIPPrefixes/big`, name: 'big', location: 'uksouth', prefixLength: 28, ipPrefix: '20.2.0.0/28', publicIPAddressVersion: 'IPv4', sku: { name: 'Standard', tier: 'Regional' }, publicIPAddresses: [{ id: 'c' }], tags: { owner: 'networks' } },
];

const NICS: NetworkInterface[] = [
  {
    id: `${RG}/networkInterfaces/vm1-nic`,
    virtualMachine: { id: `${VM}/vm1` },
    ipConfigurations: [
      { id: `${RG}/networkInterfaces/vm1-nic/ipConfigurations/ipconfig1`, subnet: { id: `${RG}/virtualNetworks/hub/subnets/app` } },
      { id: `${RG}/networkInterfaces/vm1-nic/ipConfigurations/ipconfig2`, subnet: { id: `${RG}/virtualNetworks/hub/subnets/app` } },
    ],
  },
  { id: `${RG}/networkInterfaces/vm2-nic`, virtualMachine: { id: `${VM}/vm2` }, ipConfigurations: [{ id: `${RG}/networkInterfaces/vm2-nic/ipConfigurations/ipconfig1` }] },
];

async function* each<T>(items: T[]): AsyncIterable<T> {
  for (const item of items) yield item;
}

function reader(overrides: Partial<AzureSubscriptionReader> = {}): AzureSubscriptionReader {
  return {
    publicIpAddresses: () => each(ADDRESSES),
    publicIpPrefixes: () => each(PREFIXES),
    networkInterfaces: () => each(NICS),
    // Case differs from the NIC's VM id on purpose: Azure ids are case-insensitive.
    vmPowerStates: async () => ({ states: new Map([[`${VM}/VM1`.toLowerCase(), 'PowerState/deallocated'], [`${VM}/vm2`.toLowerCase(), 'PowerState/running']]), truncated: false }),
    ...overrides,
  };
}

async function discover(r: AzureSubscriptionReader = reader()) {
  return discoverAzurePublicIps({ deps: { listSubscriptions: async () => [SUB], reader: () => r } });
}

describe('Azure public IP discovery', () => {
  const byName = (records: { resourceId: string }[], name: string) => records.find((r) => r.resourceId.endsWith(`/${name}`));

  it('does not call a NAT gateway address idle', async () => {
    const { records } = await discover();
    expect(byName(records, 'nat-pip')).toMatchObject({ status: 'in_use', attachedTo: { type: 'NAT gateway', id: 'rg/nat' }, scope: SUB });
  });

  it('calls an address attached to nothing idle', async () => {
    expect(byName((await discover()).records, 'spare')?.status).toBe('idle');
  });

  it('charges nothing for a dynamic address on a deallocated VM', async () => {
    const discovery = await discover();
    expect(byName(discovery.records, 'dyn')).toMatchObject({ status: 'in_use_not_billed', allocation: 'Dynamic', publicIp: null, attachedTo: { type: 'VM', id: 'rg/vm1' }, vpcOrVnet: 'hub', subnet: 'app' });
    const section = buildPublicIpSection(discovery, { priceBook: book });
    expect(byName(section.records, 'dyn')?.monthlyCostUsd).toBe(0);
  });

  it('flags a static address on a deallocated VM, which is still billed', async () => {
    const section = buildPublicIpSection(await discover(), { priceBook: book });
    expect(byName(section.records, 'static-on-stopped')).toMatchObject({ status: 'attached_to_stopped', monthlyCostUsd: 3.65 });
    expect(section.findings.find((f) => f.resourceId.endsWith('/static-on-stopped'))).toMatchObject({ type: 'ip_on_stopped_resource', monthlySavingUsd: 3.65 });
  });

  it('labels load balancer and running-VM attachments', async () => {
    const { records } = await discover();
    expect(byName(records, 'lb')).toMatchObject({ status: 'in_use', attachedTo: { type: 'Load balancer', id: 'rg/front' } });
    expect(byName(records, 'web')).toMatchObject({ status: 'in_use', attachedTo: { type: 'VM', id: 'rg/vm2' } });
  });

  it('leaves IPv6 out', async () => {
    expect(byName((await discover()).records, 'v6')).toBeUndefined();
  });

  it('reports a half-used prefix with its utilisation and cost, and does not flag it', async () => {
    const section = buildPublicIpSection(await discover(), { priceBook: book });
    expect(byName(section.prefixes, 'egress')).toMatchObject({ cidr: '20.1.0.0/30', totalIps: 4, allocatedIps: 2, utilisationPct: 50, monthlyCostUsd: 17.52 });
    expect(section.findings.some((f) => f.resourceId.endsWith('/egress'))).toBe(false);
  });

  it('flags a prefix under half used, with the saving from shrinking it to fit', async () => {
    const section = buildPublicIpSection(await discover(), { priceBook: book });
    // 1 of 16 used fits a /31 (2): 14 addresses at 0.006 x 730.
    expect(section.findings.find((f) => f.resourceId.endsWith('/big'))).toMatchObject({ type: 'underused_prefix', monthlySavingUsd: 61.32 });
  });

  it('counts a prefix block once, and its derived addresses not again, in count and cost', async () => {
    const section = buildPublicIpSection(await discover(), { priceBook: book });
    expect(byName(section.records, 'egress-0')?.monthlyCostUsd).toBe(0);
    // Six standalone addresses (NAT, spare, dyn, static-on-stopped, web,
    // lb), the two derived ones counted as part of their /30, plus the 4
    // and 16 prefix addresses.
    expect(section.summary.totalAddresses).toBe(6 + 4 + 16);
    const records = section.records.reduce((s, r) => s + r.monthlyCostUsd, 0);
    const prefixes = section.prefixes.reduce((s, p) => s + p.monthlyCostUsd, 0);
    expect(section.summary.totalMonthlyUsd).toBe(Math.round((records + prefixes) * 100) / 100);
    expect(section.summary.totalMonthlyUsd).toBe(5 * 3.65 + 17.52 + 70.08);
  });

  it('skips NIC and VM reads when no address is on a NIC', async () => {
    const networkInterfaces = vi.fn(() => each(NICS));
    const vmPowerStates = vi.fn(async () => ({ states: new Map<string, string>(), truncated: false }));
    await discover(reader({ publicIpAddresses: () => each(ADDRESSES.filter((a) => !/networkInterfaces/.test(a.ipConfiguration?.id ?? ''))), networkInterfaces, vmPowerStates }));
    expect(networkInterfaces).not.toHaveBeenCalled();
    expect(vmPowerStates).not.toHaveBeenCalled();
  });

  it('carries on without power state when it cannot be read, and says so', async () => {
    const result = await discover(reader({ vmPowerStates: async () => { throw new Error('HTTP 403'); } }));
    expect(byName(result.records, 'static-on-stopped')?.status).toBe('in_use');
    expect(result.warnings[0]).toMatch(/could not read VM power state/);
  });

  it('keeps every address and prefix when the NIC listing fails, and says so', async () => {
    const failing = { [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(Object.assign(new Error('Internal error'), { name: 'InternalServerError' })) }) };
    const result = await discover(reader({ networkInterfaces: () => failing as AsyncIterable<NetworkInterface> }));
    expect(result.records.length).toBe(8);
    expect(result.prefixes.length).toBe(2);
    expect(byName(result.records, 'web')).toMatchObject({ status: 'in_use', attachedTo: { type: 'NIC', id: 'rg/vm2-nic' } });
    expect(result.warnings).toEqual([expect.stringMatching(/could not read network interfaces/)]);
  });

  it('says so when the VM power-state read stops at its page limit', async () => {
    const result = await discover(reader({ vmPowerStates: async () => ({ states: new Map(), truncated: true }) }));
    expect(result.warnings).toEqual([expect.stringMatching(/VM power state.*page limit/)]);
  });

  it('turns one refusing subscription into a warning and keeps the rest', async () => {
    const denied = Object.assign(new Error('The client does not have authorization to perform action'), { name: 'AuthorizationFailed' });
    const result = await discoverAzurePublicIps({
      deps: {
        listSubscriptions: async () => [SUB, 'other'],
        reader: (id) => (id === 'other' ? reader({ publicIpAddresses: () => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(denied) }) }) }) : reader()),
      },
    });
    expect(result.warnings).toEqual([expect.stringMatching(/^azure subscription other: Access denied\. .*Reader/)]);
    expect(result.records.length).toBe(8);
    // The refusing subscription is not whole, so --upload will not send it;
    // the other one is.
    expect(result.scopes).toEqual([
      { cloud: 'azure', scope: SUB, problem: null },
      { cloud: 'azure', scope: 'other', problem: expect.stringMatching(/^its public IPs could not be read: Access denied/) },
    ]);
  });

  it('keeps a subscription whole when only the NIC read failed: detail is lost, no address is', async () => {
    const result = await discover(reader({ networkInterfaces: () => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error('throttled')) }) }) }));
    expect(result.scopes).toEqual([{ cloud: 'azure', scope: SUB, problem: null }]);
  });

  it('stops on credentials that do not work', async () => {
    const noCreds = Object.assign(new Error('DefaultAzureCredential failed to retrieve a token'), { name: 'CredentialUnavailableError' });
    await expect(
      discoverAzurePublicIps({ deps: { listSubscriptions: async () => [SUB], reader: () => reader({ publicIpPrefixes: () => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(noCreds) }) }) }) } })
    ).rejects.toThrow(AzureScanError);
  });

  it('says so when there are no subscriptions', async () => {
    await expect(discoverAzurePublicIps({ deps: { listSubscriptions: async () => [], reader: () => reader() } })).rejects.toThrow(/No Azure subscriptions found/);
  });
});

describe('VM power state read', () => {
  it('reads the PowerState status, follows nextLink, and sends the bearer token only to Resource Manager', async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      urls.push(String(url));
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer t0ken');
      const body = String(url).includes('page2')
        ? { value: [{ id: `${VM}/vm2`, properties: { instanceView: { statuses: [{ code: 'PowerState/running' }] } } }] }
        : { value: [{ id: `${VM}/VM1`, properties: { instanceView: { statuses: [{ code: 'ProvisioningState/succeeded' }, { code: 'PowerState/deallocated' }] } } }], nextLink: 'https://management.azure.com/next?page2' };
      return new Response(JSON.stringify(body), { status: 200 });
    });
    const { states, truncated } = await listVmPowerStates({ getToken: async () => ({ token: 't0ken' }) }, SUB, fetchImpl as unknown as typeof fetch);
    expect(truncated).toBe(false);
    expect(states.get(`${VM}/vm1`.toLowerCase())).toBe('PowerState/deallocated');
    expect(states.get(`${VM}/vm2`.toLowerCase())).toBe('PowerState/running');
    expect(urls.every((u) => u.startsWith('https://management.azure.com/'))).toBe(true);
    expect(urls[0]).toContain('statusOnly=true');
  });

  it('stops at the page limit and reports that it did', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ value: [], nextLink: 'https://management.azure.com/next' }), { status: 200 }));
    const { truncated } = await listVmPowerStates({ getToken: async () => ({ token: 't' }) }, SUB, fetchImpl as unknown as typeof fetch);
    expect(truncated).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(200);
  });
});
