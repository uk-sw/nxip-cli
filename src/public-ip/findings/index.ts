// Turns what discovery found into the report: costs each address, resolves
// owners from tags, applies the waste rules, and sums it all up. Both clouds
// go through the same code, so "idle" and "untagged" mean the same thing
// for an Elastic IP as for an Azure public IP.

import { monthlyUsd, resolvePrice, roundUsd, type PriceBook } from '../pricing/index.js';
import type { PublicIpDiscovery, AutoAssignSubnet } from '../discovery/types.js';
import type { PublicIpFinding, PublicIpPrefixRecord, PublicIpRecord, PublicIpSection, PublicIpSummaryBucket } from '../types.js';

/** Spec 5.1: first match wins. Both casings, since tag keys are case-sensitive on both clouds. */
export const DEFAULT_OWNER_TAGS = ['owner', 'Owner', 'team', 'Team', 'cost-center', 'CostCenter'];

/** A prefix under this share of its block in use is flagged (spec 4.2). */
export const UNDERUSED_PREFIX_PCT = 50;

/**
 * How an auto-assign finding says its subnet is in a default VPC. The
 * finding shape is the spec's and has no field for it, so the terminal
 * summary counts on this exact text; one constant keeps the two in step.
 */
export const DEFAULT_VPC_MARK = '(default VPC)';

/** The smallest public IP prefix Azure offers is a /31: two addresses. */
const SMALLEST_PREFIX_IPS = 2;

export function resolveOwner(tags: Record<string, string>, keys: string[]): string | null {
  for (const key of keys) {
    const value = tags[key];
    if (value !== undefined && value.trim() !== '') return value;
  }
  return null;
}

export interface BuildSectionOptions {
  priceBook: PriceBook;
  ownerTags?: string[];
}

export function buildPublicIpSection(discovery: PublicIpDiscovery, options: BuildSectionOptions): PublicIpSection {
  const ownerTags = options.ownerTags && options.ownerTags.length > 0 ? options.ownerTags : DEFAULT_OWNER_TAGS;
  const book = options.priceBook;

  const records: PublicIpRecord[] = discovery.records
    // ownTagKeys is for the upload only (see discovery/types.ts), not the report.
    .map(({ priceKey, ownTagKeys: _ownTagKeys, ...record }) => ({
      ...record,
      owner: resolveOwner(record.tags, ownerTags),
      monthlyCostUsd: monthlyUsd(resolvePrice(book, priceKey, record.region).usdPerIpHour),
    }))
    .sort(byPlace);

  const prefixes: PublicIpPrefixRecord[] = discovery.prefixes
    .map(({ priceKey, ...prefix }) => ({
      ...prefix,
      owner: resolveOwner(prefix.tags, ownerTags),
      monthlyCostUsd: monthlyUsd(resolvePrice(book, priceKey, prefix.region).usdPerIpHour, prefix.totalIps),
    }))
    .sort((a, b) => a.scope.localeCompare(b.scope) || a.region.localeCompare(b.region) || a.resourceId.localeCompare(b.resourceId));

  const findings = [
    ...records.filter((r) => r.status === 'idle').map(idleFinding),
    ...records.filter((r) => r.status === 'attached_to_stopped').map(stoppedFinding),
    ...prefixes.filter((p) => p.utilisationPct < UNDERUSED_PREFIX_PCT).map(underusedPrefixFinding),
    ...discovery.autoAssignSubnets.map(autoAssignFinding),
  ].sort((a, b) => (b.monthlySavingUsd ?? -1) - (a.monthlySavingUsd ?? -1) || a.resourceId.localeCompare(b.resourceId));

  return {
    records,
    prefixes,
    findings,
    summary: summarise(records, prefixes),
    pricing: { source: book.source, generatedAt: book.generatedAt, awsUsdPerIpHour: book.aws.usdPerIpHour, awsCheckedAt: book.aws.checkedAt },
    warnings: [...discovery.warnings],
  };
}

function byPlace(a: PublicIpRecord, b: PublicIpRecord): number {
  return a.cloud.localeCompare(b.cloud) || a.scope.localeCompare(b.scope) || a.region.localeCompare(b.region) || (a.publicIp ?? '').localeCompare(b.publicIp ?? '', 'en', { numeric: true }) || a.resourceId.localeCompare(b.resourceId);
}

function label(record: PublicIpRecord): string {
  return record.publicIp ? `${record.publicIp} (${shortResource(record.resourceId)})` : shortResource(record.resourceId);
}

/** An Azure resource id is a long path; its last segment is what a person calls it. */
export function shortResource(resourceId: string): string {
  return resourceId.startsWith('/') ? (resourceId.split('/').pop() ?? resourceId) : resourceId;
}

function idleFinding(record: PublicIpRecord): PublicIpFinding {
  return {
    type: 'idle_ip',
    severity: 'warn',
    resourceId: record.resourceId,
    message: `${label(record)} in ${record.region} is not attached to anything. Release it if nothing needs it.`,
    monthlySavingUsd: record.monthlyCostUsd,
  };
}

function stoppedFinding(record: PublicIpRecord): PublicIpFinding {
  const on = record.attachedTo?.id ? `${record.attachedTo.type} ${record.attachedTo.id}` : 'a resource';
  return {
    type: 'ip_on_stopped_resource',
    severity: 'warn',
    resourceId: record.resourceId,
    message: `${label(record)} in ${record.region} is attached to ${on}, which is stopped, and is still charged.`,
    monthlySavingUsd: record.monthlyCostUsd,
  };
}

/**
 * The saving from an under-used prefix is what shrinking it to the smallest
 * block that still holds its allocated addresses would save (prefix sizes
 * are powers of two; Azure cannot resize one in place, so this is a
 * replace). An empty prefix saves its whole cost.
 */
function underusedPrefixFinding(prefix: PublicIpPrefixRecord): PublicIpFinding {
  const fit = prefix.allocatedIps === 0 ? 0 : Math.max(SMALLEST_PREFIX_IPS, 2 ** Math.ceil(Math.log2(prefix.allocatedIps)));
  const perIpMonthly = prefix.totalIps > 0 ? prefix.monthlyCostUsd / prefix.totalIps : 0;
  return {
    type: 'underused_prefix',
    severity: 'warn',
    resourceId: prefix.resourceId,
    message: `Prefix ${shortResource(prefix.resourceId)} (${prefix.cidr}) in ${prefix.region} has ${prefix.allocatedIps} of ${prefix.totalIps} addresses allocated (${prefix.utilisationPct}%), and every address in it is charged.`,
    monthlySavingUsd: roundUsd(perIpMonthly * (prefix.totalIps - fit)),
  };
}

function autoAssignFinding(subnet: AutoAssignSubnet): PublicIpFinding {
  const where = subnet.defaultVpc ? ` ${DEFAULT_VPC_MARK}` : '';
  return {
    type: 'auto_assign_public_ip',
    // Warn where it is costing money now; otherwise it is a setting to know about.
    severity: subnet.autoAssignedCount > 0 ? 'warn' : 'info',
    resourceId: subnet.subnetId,
    message: `${subnet.subnetId} in ${subnet.region}${where} gives every instance launched into it a public IPv4 address (${subnet.autoAssignedCount} attached now).`,
    monthlySavingUsd: null,
  };
}

function add(buckets: Record<string, PublicIpSummaryBucket>, key: string, addresses: number, monthly: number): void {
  const bucket = (buckets[key] ??= { addresses: 0, monthlyUsd: 0 });
  bucket.addresses += addresses;
  bucket.monthlyUsd = roundUsd(bucket.monthlyUsd + monthly);
}

/**
 * The totals. An Azure address allocated from a prefix is one of the
 * prefix's addresses, so it is counted (and costed) once, as part of the
 * prefix's block, never again on its own. Every other record is one
 * address. Records were deduplicated by public IP in discovery, so an
 * Elastic IP seen on its ENI as well is already one record.
 */
function summarise(records: PublicIpRecord[], prefixes: PublicIpPrefixRecord[]): PublicIpSection['summary'] {
  const byCloud: Record<string, PublicIpSummaryBucket> = {};
  const byOwner: Record<string, PublicIpSummaryBucket> = {};
  let totalAddresses = 0;
  let totalMonthlyUsd = 0;

  for (const record of records) {
    const addresses = record.prefixId ? 0 : 1;
    totalAddresses += addresses;
    totalMonthlyUsd += record.monthlyCostUsd;
    add(byCloud, record.cloud, addresses, record.monthlyCostUsd);
    add(byOwner, record.owner ?? 'untagged', addresses, record.monthlyCostUsd);
  }
  for (const prefix of prefixes) {
    totalAddresses += prefix.totalIps;
    totalMonthlyUsd += prefix.monthlyCostUsd;
    add(byCloud, prefix.cloud, prefix.totalIps, prefix.monthlyCostUsd);
    add(byOwner, prefix.owner ?? 'untagged', prefix.totalIps, prefix.monthlyCostUsd);
  }

  const idle = records.filter((r) => r.status === 'idle');
  return {
    totalAddresses,
    totalMonthlyUsd: roundUsd(totalMonthlyUsd),
    idleAddresses: idle.length,
    idleMonthlyUsd: roundUsd(idle.reduce((sum, r) => sum + r.monthlyCostUsd, 0)),
    byCloud,
    byOwner,
  };
}
