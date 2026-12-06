// Reads every public IPv4 address and public IP prefix in every Azure
// subscription the identity can see. Read-only throughout: list calls only,
// which the built-in Reader role covers. Same credential and lazy SDK
// import as the VNet scan in src/azure.ts, whose subscription listing and
// error wording this reuses.
//
// Whether an address is on a deallocated VM needs the VM's power state,
// which lives in Microsoft.Compute. Rather than add @azure/arm-compute (a
// large package every npx user would download) for one list call, that one
// call goes straight to Resource Manager's REST API with the same
// credential. It is a single documented GET (Virtual Machines, List All,
// statusOnly=true) with a timeout and a bounded retry.

import type { NetworkInterface, PublicIPAddress, PublicIPPrefix } from '@azure/arm-network';
import { AzureScanError, describeAzureFailure, isAzureCredentialsFailure, listSubscriptions, shortId } from '../../azure.js';
import { mapWithConcurrency } from '../../concurrency.js';
import { getJsonWithRetry } from '../http.js';
import { PRICE_KEYS, azurePrefixPriceKey, azurePublicIpPriceKey } from '../pricing/index.js';
import type { PublicIpStatus } from '../types.js';
import type { AddressScopeRead, DiscoveredPrefix, DiscoveredPublicIp, PublicIpDiscovery } from './types.js';

/** Named in access-denied messages, so the fix is in the sentence. */
export const AZURE_PUBLIC_IP_RESOURCES =
  'Microsoft.Network/publicIPAddresses, publicIPPrefixes and networkInterfaces, and Microsoft.Compute/virtualMachines (pass --no-public-ips to skip public IPs)';

const SUBSCRIPTION_CONCURRENCY = 5;

/** The VM list API version. Pinned: a newer one can change the instance view's shape. */
const COMPUTE_API_VERSION = '2024-07-01';

interface TokenCredentialLike {
  getToken(scopes: string | string[]): Promise<{ token: string } | null>;
}

/** What one subscription's reads look like. The defaults call Azure; tests pass stubs. */
export interface AzureSubscriptionReader {
  publicIpAddresses(): AsyncIterable<PublicIPAddress>;
  publicIpPrefixes(): AsyncIterable<PublicIPPrefix>;
  networkInterfaces(): AsyncIterable<NetworkInterface>;
  /**
   * Lower-cased VM resource id to its PowerState code, e.g.
   * `PowerState/deallocated`. `truncated` when the read stopped at its page
   * limit, so the caller can say the states it has are not all of them.
   */
  vmPowerStates(): Promise<VmPowerStates>;
}

export interface VmPowerStates {
  states: Map<string, string>;
  truncated: boolean;
}

/** Pages of VMs read before stopping: a guard against a nextLink that never ends. */
export const VM_POWER_STATE_PAGE_LIMIT = 200;

export interface AzurePublicIpOptions {
  subscriptions?: string[];
  /** For tests: replaces the SDK and the credential. */
  deps?: {
    listSubscriptions(): Promise<string[]>;
    reader(subscriptionId: string): AzureSubscriptionReader;
  };
}

export async function discoverAzurePublicIps(options: AzurePublicIpOptions = {}): Promise<PublicIpDiscovery> {
  const deps = options.deps ?? (await defaultDeps(options.subscriptions ?? []));
  let subscriptionIds = options.subscriptions ?? [];
  if (subscriptionIds.length === 0) subscriptionIds = await deps.listSubscriptions();
  if (subscriptionIds.length === 0) {
    throw new AzureScanError('No Azure subscriptions found. Sign in with `az login`, or pass --subscription <id>.');
  }

  const perSubscription = await mapWithConcurrency(subscriptionIds, SUBSCRIPTION_CONCURRENCY, async (subscriptionId): Promise<PublicIpDiscovery & { scopes: AddressScopeRead[] }> => {
    try {
      // A subscription read here is read whole: the NIC and power-state
      // reads inside can fail, but they cost an address's detail, never the
      // address, so the scope can still be uploaded.
      const read = await scanSubscription(subscriptionId, deps.reader(subscriptionId));
      return { ...read, scopes: [{ cloud: 'azure', scope: subscriptionId, problem: null }] };
    } catch (error) {
      // No working identity will not work for the next subscription either.
      if (isAzureCredentialsFailure(error)) throw new AzureScanError(describeAzureFailure(error, AZURE_PUBLIC_IP_RESOURCES));
      // One subscription refusing (no Reader there, disabled) is that
      // subscription's problem: said, and the scan carries on (spec 4.2).
      const reason = describeAzureFailure(error, AZURE_PUBLIC_IP_RESOURCES);
      return {
        records: [],
        prefixes: [],
        autoAssignSubnets: [],
        warnings: [`azure subscription ${subscriptionId}: ${reason}`],
        scopes: [{ cloud: 'azure', scope: subscriptionId, problem: `its public IPs could not be read: ${reason}` }],
      };
    }
  });

  return {
    records: perSubscription.flatMap((s) => s.records),
    prefixes: perSubscription.flatMap((s) => s.prefixes),
    autoAssignSubnets: [],
    warnings: perSubscription.flatMap((s) => s.warnings),
    scopes: perSubscription.flatMap((s) => s.scopes),
  };
}

async function defaultDeps(fallback: string[]): Promise<NonNullable<AzurePublicIpOptions['deps']>> {
  let NetworkManagementClient: typeof import('@azure/arm-network').NetworkManagementClient;
  let DefaultAzureCredential: typeof import('@azure/identity').DefaultAzureCredential;
  try {
    ({ NetworkManagementClient } = await import('@azure/arm-network'));
    ({ DefaultAzureCredential } = await import('@azure/identity'));
  } catch {
    throw new AzureScanError(
      'The Azure SDK is not installed. Run `npm install @azure/arm-network @azure/identity` alongside nxip-cli, or use `npx nxip-cli` which bundles it.'
    );
  }
  const credential = new DefaultAzureCredential();
  return {
    listSubscriptions: () => listSubscriptions(credential, fallback),
    reader(subscriptionId) {
      const client = new NetworkManagementClient(credential, subscriptionId);
      return {
        publicIpAddresses: () => client.publicIPAddresses.listAll(),
        publicIpPrefixes: () => client.publicIPPrefixes.listAll(),
        networkInterfaces: () => client.networkInterfaces.listAll(),
        vmPowerStates: () => listVmPowerStates(credential, subscriptionId),
      };
    },
  };
}

/** Every VM's power state in a subscription, following nextLink. */
export async function listVmPowerStates(credential: TokenCredentialLike, subscriptionId: string, fetchImpl?: typeof fetch): Promise<VmPowerStates> {
  const token = await credential.getToken('https://management.azure.com/.default');
  if (!token) throw new Error('No token for Azure Resource Manager.');
  const states = new Map<string, string>();
  let url: string | undefined =
    `https://management.azure.com/subscriptions/${encodeURIComponent(subscriptionId)}/providers/Microsoft.Compute/virtualMachines?api-version=${COMPUTE_API_VERSION}&statusOnly=true`;
  for (let page = 0; url && page < VM_POWER_STATE_PAGE_LIMIT; page++) {
    const body = (await getJsonWithRetry(url, { fetchImpl, headers: { Authorization: `Bearer ${token.token}` }, timeoutMs: 30_000 })) as {
      value?: { id?: string; properties?: { instanceView?: { statuses?: { code?: string }[] } } }[];
      nextLink?: string;
    };
    for (const vm of body.value ?? []) {
      const power = vm.properties?.instanceView?.statuses?.find((s) => s.code?.startsWith('PowerState/'))?.code;
      if (vm.id && power) states.set(vm.id.toLowerCase(), power);
    }
    url = body.nextLink || undefined;
  }
  // A nextLink still in hand means the limit stopped the read, not the end.
  return { states, truncated: url !== undefined };
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

async function scanSubscription(subscriptionId: string, reader: AzureSubscriptionReader): Promise<PublicIpDiscovery> {
  const warnings: string[] = [];
  const [addresses, prefixes] = await Promise.all([collect(reader.publicIpAddresses()), collect(reader.publicIpPrefixes())]);
  // IPv6 costs nothing on Azure ("Public IPv6 addresses have no charge") and
  // the spec is about IPv4, so IPv6 addresses and prefixes are left out.
  const v4 = addresses.filter((a) => a.publicIPAddressVersion !== 'IPv6');
  const v4Prefixes = prefixes.filter((p) => p.publicIPAddressVersion !== 'IPv6');

  // NICs and power states only matter for addresses on a NIC; an estate of
  // load balancers and NAT gateways skips both reads.
  const onNics = v4.some((a) => /\/networkInterfaces\//i.test(a.ipConfiguration?.id ?? ''));
  const nics = new Map<string, NetworkInterface>();
  let powerStates = new Map<string, string>();
  let nicsRead = false;
  if (onNics) {
    // Like the power-state read below, a failure here costs detail, not the
    // subscription: without NICs an address cannot be traced to its VM, but
    // every address and prefix is still there to count and cost.
    try {
      for (const nic of await collect(reader.networkInterfaces())) if (nic.id) nics.set(nic.id.toLowerCase(), nic);
      nicsRead = true;
    } catch (error) {
      if (isAzureCredentialsFailure(error)) throw error;
      warnings.push(
        `azure subscription ${subscriptionId}: could not read network interfaces (${error instanceof Error ? error.message : String(error)}); addresses on VMs are shown without their VM, and those on deallocated VMs as in use.`
      );
    }
  }
  if (nicsRead) {
    try {
      const read = await reader.vmPowerStates();
      powerStates = read.states;
      if (read.truncated) {
        warnings.push(
          `azure subscription ${subscriptionId}: VM power state read stopped at its page limit (${VM_POWER_STATE_PAGE_LIMIT} pages); addresses on deallocated VMs beyond it are reported as in use.`
        );
      }
    } catch (error) {
      if (isAzureCredentialsFailure(error)) throw error;
      warnings.push(
        `azure subscription ${subscriptionId}: could not read VM power state (${error instanceof Error ? error.message : String(error)}); addresses on deallocated VMs are reported as in use.`
      );
    }
  }

  const byoipPrefixes = new Set(v4Prefixes.filter((p) => p.id && p.customIPPrefix?.id).map((p) => (p.id as string).toLowerCase()));

  const records: DiscoveredPublicIp[] = v4.map((address) => {
    const nicContext = nicFor(address, nics);
    const vmId = nicContext?.nic.virtualMachine?.id?.toLowerCase();
    const vmPower = vmId ? powerStates.get(vmId) : undefined;
    const allocation = address.publicIPAllocationMethod === 'Dynamic' ? 'Dynamic' : 'Static';
    const status = azureStatus(address, allocation, vmPower);
    const prefixId = address.publicIPPrefix?.id ?? null;
    return {
      cloud: 'azure',
      scope: subscriptionId,
      region: address.location ?? 'unknown',
      publicIp: address.ipAddress ?? null,
      kind: 'azure_public_ip',
      resourceId: address.id ?? address.name ?? 'unknown',
      attachedTo: attachment(address, nicContext?.nic),
      vpcOrVnet: nicContext?.vnet ?? null,
      subnet: nicContext?.subnet ?? null,
      status,
      byoip: prefixId !== null && byoipPrefixes.has(prefixId.toLowerCase()),
      sku: address.sku?.name ?? 'Standard',
      allocation,
      prefixId,
      tags: { ...(address.tags ?? {}) },
      priceKey: azurePriceKey(address, allocation, status, prefixId),
    };
  });

  const prefixRecords: DiscoveredPrefix[] = v4Prefixes.map((prefix) => {
    const length = prefix.prefixLength ?? 32;
    const totalIps = 2 ** (32 - length);
    const allocatedIps = prefix.publicIPAddresses?.length ?? 0;
    return {
      cloud: 'azure',
      scope: subscriptionId,
      region: prefix.location ?? 'unknown',
      resourceId: prefix.id ?? prefix.name ?? 'unknown',
      cidr: prefix.ipPrefix ?? `(not yet allocated)/${length}`,
      totalIps,
      allocatedIps,
      utilisationPct: Math.round((allocatedIps / totalIps) * 1000) / 10,
      tags: { ...(prefix.tags ?? {}) },
      priceKey: prefix.customIPPrefix?.id ? PRICE_KEYS.azureByoip : azurePrefixPriceKey(prefix.sku?.tier),
    };
  });

  return { records, prefixes: prefixRecords, autoAssignSubnets: [], warnings };
}

/**
 * Spec 4.2's classification. Idle: attached to nothing, where a NAT
 * gateway attachment counts (it sets `natGateway`, not `ipConfiguration`,
 * and missing that would call every NAT gateway address idle). On a
 * deallocated VM, a Static address is still billed and so is waste; a
 * Dynamic one is released and not billed.
 */
export function azureStatus(address: PublicIPAddress, allocation: 'Static' | 'Dynamic', vmPower: string | undefined): PublicIpStatus {
  if (!address.ipConfiguration?.id && !address.natGateway?.id) return 'idle';
  if (vmPower === 'PowerState/deallocated') return allocation === 'Static' ? 'attached_to_stopped' : 'in_use_not_billed';
  return 'in_use';
}

/**
 * Which price applies. An address from a prefix is paid for by the prefix
 * (the decision in pricing/index.ts). A Dynamic address is billed only
 * while its resource runs: not on a deallocated VM, and not while it is
 * attached to nothing (it has no address then).
 */
function azurePriceKey(address: PublicIPAddress, allocation: 'Static' | 'Dynamic', status: PublicIpStatus, prefixId: string | null): string {
  if (prefixId) return PRICE_KEYS.azurePrefixDerived;
  if (allocation === 'Dynamic' && (status === 'in_use_not_billed' || status === 'idle')) return PRICE_KEYS.azureNotBilled;
  return azurePublicIpPriceKey(address.sku?.name, allocation, address.sku?.tier);
}

/** The NIC an address's ipConfiguration belongs to, and that configuration's VNet and subnet. */
function nicFor(address: PublicIPAddress, nics: Map<string, NetworkInterface>): { nic: NetworkInterface; vnet: string | null; subnet: string | null } | undefined {
  const configId = address.ipConfiguration?.id;
  const match = configId ? /^(.*\/networkInterfaces\/[^/]+)\/ipConfigurations\//i.exec(configId) : null;
  const nic = match?.[1] ? nics.get(match[1].toLowerCase()) : undefined;
  if (!nic) return undefined;
  const config = nic.ipConfigurations?.find((c) => c.id?.toLowerCase() === configId?.toLowerCase());
  const subnetId = config?.subnet?.id ?? '';
  const parts = /\/virtualNetworks\/([^/]+)\/subnets\/([^/]+)/i.exec(subnetId);
  return { nic, vnet: parts?.[1] ?? null, subnet: parts?.[2] ?? null };
}

const ATTACHMENT_TYPES: Record<string, string> = {
  networkinterfaces: 'NIC',
  loadbalancers: 'Load balancer',
  applicationgateways: 'Application gateway',
  virtualnetworkgateways: 'VPN gateway',
  bastionhosts: 'Bastion',
  azurefirewalls: 'Azure Firewall',
};

/** What an address is attached to, read from the ids Azure returns. */
function attachment(address: PublicIPAddress, nic: NetworkInterface | undefined): { type: string; id: string | null } | null {
  if (address.natGateway?.id) return { type: 'NAT gateway', id: shortId(address.natGateway.id, address.natGateway.id) };
  if (nic?.virtualMachine?.id) return { type: 'VM', id: shortId(nic.virtualMachine.id, nic.virtualMachine.id) };
  const configId = address.ipConfiguration?.id;
  if (!configId) return null;
  // `.../providers/Microsoft.Network/loadBalancers/web/frontendIPConfigurations/fe`:
  // the resource is the part up to its name; the rest is a child config.
  const match = /^(.*?\/providers\/[^/]+\/([^/]+)\/([^/]+))/i.exec(configId);
  if (!match?.[1] || !match[2] || !match[3]) return { type: 'unknown', id: configId };
  return { type: ATTACHMENT_TYPES[match[2].toLowerCase()] ?? match[2], id: shortId(match[1], match[3]) };
}
