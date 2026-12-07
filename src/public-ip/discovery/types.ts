// What a discovery source hands back: the addresses as the cloud reports
// them, before costing and owner resolution. Keeping those out of the
// discovery means the AWS and Azure readers know nothing about prices or
// tag conventions, and findings/ applies both the same way to each cloud.

import type { PublicIpCloud, PublicIpPrefixRecord, PublicIpRecord } from '../types.js';

export type DiscoveredPublicIp = Omit<PublicIpRecord, 'owner' | 'monthlyCostUsd'> & {
  /** Which price applies; see pricing/index.ts. */
  priceKey: string;
  /**
   * The tag keys that are the address's own (the Elastic IP's or the
   * interface's), where `tags` also holds the instance's. Only --upload
   * needs it, to decide which tags to keep when there are more than the API
   * takes, so it stays out of the report.
   */
  ownTagKeys?: string[];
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

/**
 * One scope (AWS account, Azure subscription) a discovery tried to read.
 * `problem` is null when every address and prefix in it was read; otherwise
 * it says what was not, and `--upload` refuses the scope: an upload replaces
 * a scope whole, so a scope read in part would mark what was missed gone
 * (docs/specs/public-address-inventory.md, section 3.1). A scope read whole
 * and found empty is still listed, since uploading it empty is how
 * released addresses come to be marked gone.
 */
export interface AddressScopeRead {
  cloud: PublicIpCloud;
  scope: string;
  problem: string | null;
}

export interface PublicIpDiscovery {
  records: DiscoveredPublicIp[];
  prefixes: DiscoveredPrefix[];
  autoAssignSubnets: AutoAssignSubnet[];
  /** Regions or subscriptions that could not be read. The scan carries on without them. */
  warnings: string[];
  /**
   * The scopes read, for --upload. Optional because nothing but the upload
   * needs it, and a discovery built by hand (a test fixture) that leaves it
   * out simply has nothing an upload may send.
   */
  scopes?: AddressScopeRead[];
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
    scopes: parts.flatMap((p) => p.scopes ?? []),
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
