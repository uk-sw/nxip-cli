// What a discovery source hands back: the addresses as the cloud reports
// them, before costing and owner resolution. Keeping those out of the
// discovery means the AWS and Azure readers know nothing about prices or
// tag conventions, and findings/ applies both the same way to each cloud.

import type { PublicIpPrefixRecord, PublicIpRecord } from '../types.js';

export type DiscoveredPublicIp = Omit<PublicIpRecord, 'owner' | 'monthlyCostUsd'> & {
  /** Which price applies; see pricing/index.ts. */
  priceKey: string;
};

export type DiscoveredPrefix = Omit<PublicIpPrefixRecord, 'owner' | 'monthlyCostUsd'> & {
  /** Per IP in the block. */
  priceKey: string;
};

/** An AWS subnet that hands every instance launched into it a public address. */
export interface AutoAssignSubnet {
  scope: string;
  region: string;
  subnetId: string;
  vpcId: string | null;
  /** In a default VPC, where this is on by default and nobody chose it. */
  defaultVpc: boolean;
  /** Addresses Amazon auto-assigned (IpOwnerId `amazon`) attached in this subnet now. */
  autoAssignedCount: number;
  tags: Record<string, string>;
}

export interface PublicIpDiscovery {
  records: DiscoveredPublicIp[];
  prefixes: DiscoveredPrefix[];
  autoAssignSubnets: AutoAssignSubnet[];
  /** Regions or subscriptions that could not be read. The scan carries on without them. */
  warnings: string[];
}

export function emptyDiscovery(): PublicIpDiscovery {
  return { records: [], prefixes: [], autoAssignSubnets: [], warnings: [] };
}

export function mergePublicIpDiscoveries(parts: PublicIpDiscovery[]): PublicIpDiscovery {
  return {
    records: parts.flatMap((p) => p.records),
    prefixes: parts.flatMap((p) => p.prefixes),
    autoAssignSubnets: parts.flatMap((p) => p.autoAssignSubnets),
    warnings: parts.flatMap((p) => p.warnings),
  };
}

/** Cloud tags arrive as [{ Key, Value }] on AWS and as a plain object on Azure. */
export function tagsFromList(tags: { Key?: string; Value?: string }[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const tag of tags ?? []) {
    if (tag.Key) out[tag.Key] = tag.Value ?? '';
  }
  return out;
}
