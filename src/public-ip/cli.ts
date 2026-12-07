// What `public-ips` and the public IP part of `scan` share: load the
// prices (bundled, live, overridden), read each cloud and its DNS, and
// build the section. index.ts decides what to print, whether to upload,
// and which exit code to set.

import { existsSync, readFileSync } from 'node:fs';
import { discoverAwsPublicIps } from './discovery/aws.js';
import { discoverAzurePublicIps } from './discovery/azure.js';
import { mergePublicIpDiscoveries, type AddressScopeRead, type PublicIpDiscovery } from './discovery/types.js';
import { discoverAzureDnsRecords } from './dns/azure-dns.js';
import { countUncheckedAaaa, findPossiblyDangling, unmatchedAddressRecords, type DnsReportSection } from './dns/dangling.js';
import { RANGE_SOURCE_NAMES, RangeSet, fetchProviderPrefixes } from './dns/ranges.js';
import { discoverRoute53Records } from './dns/route53.js';
import { mergeDnsDiscoveries, type DnsDiscovery } from './dns/types.js';
import { DEFAULT_OWNER_TAGS, buildPublicIpSection } from './findings/index.js';
import { createPriceBook, parsePricingOverride, resolveCurrency, type DisplayCurrency, type PricingOverride } from './pricing/index.js';
import { fetchAzurePriceTable } from './pricing/live.js';
import type { AzurePriceTable } from './pricing/azure-table.js';
import type { PublicIpCloud, PublicIpSection } from './types.js';

/** Read from the working directory when present (spec 4.3). */
export const PRICING_OVERRIDE_FILE = 'nxip.pricing.yaml';

/** The clouds public IP discovery covers. Cisco is on-premises: no public IP pricing to apply. */
export const PUBLIC_IP_PROVIDERS = ['aws', 'azure'] as const;

/** Exit code for --fail-on-idle: distinct from 1, which means an error or a failed plan (spec A.2.4). */
export const IDLE_EXIT_CODE = 2;

export const PUBLIC_IP_FORMATS = ['table', 'json', 'markdown'] as const;
export type PublicIpFormat = (typeof PUBLIC_IP_FORMATS)[number];

export interface PublicIpRunOptions {
  providers: string[];
  regions?: string[];
  profile?: string;
  subscriptions?: string[];
  refreshPrices?: boolean;
  currency?: string;
  ownerTags?: string[];
  /** Where nxip.pricing.yaml is looked for. Defaults to the working directory. */
  cwd?: string;
  /**
   * Read Route 53 and Azure DNS too, for the dangling DNS check and the
   * upload. index.ts turns it on unless --no-dns; off by default here so a
   * caller that never asked for DNS never reads it.
   */
  dns?: boolean;
}

export interface PublicIpRunDeps {
  discoverAws: typeof discoverAwsPublicIps;
  discoverAzure: typeof discoverAzurePublicIps;
  fetchAzurePrices: () => Promise<AzurePriceTable>;
  // Optional so a caller that never reads DNS need not stub it.
  discoverRoute53?: typeof discoverRoute53Records;
  discoverAzureDns?: typeof discoverAzureDnsRecords;
  fetchProviderPrefixes?: (cloud: PublicIpCloud) => Promise<string[]>;
}

const defaultDeps: PublicIpRunDeps = {
  discoverAws: discoverAwsPublicIps,
  discoverAzure: discoverAzurePublicIps,
  fetchAzurePrices: () => fetchAzurePriceTable(),
  discoverRoute53: discoverRoute53Records,
  discoverAzureDns: discoverAzureDnsRecords,
  fetchProviderPrefixes: (cloud) => fetchProviderPrefixes(cloud),
};

/** What one run found: the report, and what an upload needs beside it. */
export interface PublicIpRun {
  section: PublicIpSection;
  /** Every account and subscription read, and whether it was read whole. */
  addressScopes: AddressScopeRead[];
  /** Null when DNS was not read (--no-dns). */
  dns: DnsDiscovery | null;
  /** The tag keys that name an owner, in order: the upload keeps them first when it has to trim tags. */
  ownerTags: string[];
  /**
   * The address's own tag keys, where its tags also hold its instance's,
   * keyed by ownTagKey(). The upload keeps them ahead of the instance's.
   */
  ownTagKeys: Map<string, string[]>;
}

/** The key PublicIpRun.ownTagKeys is looked up by. */
export function ownTagKey(record: { cloud: string; scope: string; publicIp: string | null }): string {
  return [record.cloud, record.scope, record.publicIp ?? ''].join('\u0000');
}

/**
 * Prices and display currency, resolved before any cloud is read, so a
 * bad override file or a currency with no rate fails in a second rather
 * than after a minute of scanning.
 */
export function loadPricingOptions(options: Pick<PublicIpRunOptions, 'currency' | 'cwd'>): { override: PricingOverride; currency: DisplayCurrency } {
  const path = `${options.cwd ?? process.cwd()}/${PRICING_OVERRIDE_FILE}`;
  const override = existsSync(path) ? parsePricingOverride(readFileSync(path, 'utf-8')) : { prices: {}, fxRates: {} };
  return { override, currency: resolveCurrency(options.currency, override.fxRates) };
}

export async function runPublicIpScan(
  options: PublicIpRunOptions,
  override: PricingOverride,
  deps: PublicIpRunDeps = defaultDeps
): Promise<PublicIpRun> {
  const parts: PublicIpDiscovery[] = [];
  const warnings: string[] = [];

  // Live prices only matter for Azure: AWS has one published rate. A failed
  // refresh is said and the bundled table used, never a reason to fail.
  let liveAzure: AzurePriceTable | undefined;
  if (options.refreshPrices && options.providers.includes('azure')) {
    try {
      liveAzure = await deps.fetchAzurePrices();
    } catch (error) {
      warnings.push(`--refresh-prices: ${error instanceof Error ? error.message : String(error)} Using the bundled Azure prices.`);
    }
  }

  for (const provider of options.providers) {
    if (provider === 'aws') parts.push(await deps.discoverAws({ regions: options.regions, profile: options.profile }));
    if (provider === 'azure') parts.push(await deps.discoverAzure({ subscriptions: options.subscriptions }));
  }

  const discovery = mergePublicIpDiscoveries(parts);
  discovery.warnings.unshift(...warnings);
  const priceBook = createPriceBook({ azure: liveAzure, live: liveAzure !== undefined, overrides: override.prices });
  const section = buildPublicIpSection(discovery, { priceBook, ownerTags: options.ownerTags });
  const ownTagKeys = new Map<string, string[]>();
  for (const record of discovery.records) if (record.ownTagKeys) ownTagKeys.set(ownTagKey(record), record.ownTagKeys);
  const run: PublicIpRun = {
    section,
    addressScopes: discovery.scopes ?? [],
    dns: null,
    ownerTags: options.ownerTags && options.ownerTags.length > 0 ? options.ownerTags : DEFAULT_OWNER_TAGS,
    ownTagKeys,
  };
  if (!options.dns) return run;

  // After the addresses, not beside them: a credential that does not work
  // has already failed the run above, so DNS only ever meets one that does.
  const dnsParts: DnsDiscovery[] = [];
  const discoverRoute53 = deps.discoverRoute53 ?? discoverRoute53Records;
  const discoverAzureDns = deps.discoverAzureDns ?? discoverAzureDnsRecords;
  for (const provider of options.providers) {
    if (provider === 'aws') dnsParts.push(await discoverRoute53({ profile: options.profile }));
    if (provider === 'azure') dnsParts.push(await discoverAzureDns({ subscriptions: options.subscriptions }));
  }
  run.dns = mergeDnsDiscoveries(dnsParts);
  section.warnings.push(...run.dns.warnings);
  section.dns = await danglingSection(run.dns, section, options.providers, deps.fetchProviderPrefixes ?? fetchProviderPrefixes);
  return run;
}

/**
 * The report's dangling DNS part. The provider ranges are fetched only when
 * some A record points at an address this scan did not find, since
 * otherwise nothing can be dangling and a download would be wasted, and
 * only for the clouds this run scanned: "not in this scan's inventory"
 * means nothing for a cloud the scan never read.
 *
 * A range file that cannot be fetched is a warning, never a failure: the
 * records pointing into that cloud go unchecked, and when no file could be
 * fetched there are no findings at all (`possiblyDangling` null), so an
 * empty list is never shown as a clean result.
 */
async function danglingSection(
  dns: DnsDiscovery,
  section: PublicIpSection,
  providers: string[],
  fetchPrefixes: (cloud: PublicIpCloud) => Promise<string[]>
): Promise<DnsReportSection> {
  const unmatched = unmatchedAddressRecords(dns.records, section.records);
  const aaaaRecordsNotChecked = countUncheckedAaaa(dns.records);
  if (unmatched.length === 0) return { recordsRead: dns.records.length, possiblyDangling: [], rangesUnavailable: [], aaaaRecordsNotChecked };

  const clouds = providers.filter((p): p is PublicIpCloud => p === 'aws' || p === 'azure');
  const ranges: Partial<Record<PublicIpCloud, RangeSet>> = {};
  const unavailable: PublicIpCloud[] = [];
  await Promise.all(
    clouds.map(async (cloud) => {
      try {
        ranges[cloud] = new RangeSet(await fetchPrefixes(cloud));
      } catch (error) {
        unavailable.push(cloud);
        section.warnings.push(
          `dangling DNS check: could not fetch ${RANGE_SOURCE_NAMES[cloud]} (${error instanceof Error ? error.message : String(error)}); records pointing into ${cloud === 'aws' ? 'AWS' : 'Azure'} space were not checked.`
        );
      }
    })
  );
  return {
    recordsRead: dns.records.length,
    possiblyDangling: Object.keys(ranges).length > 0 ? findPossiblyDangling(unmatched, ranges) : null,
    rangesUnavailable: unavailable.sort(),
    aaaaRecordsNotChecked,
  };
}

/** `--fail-on-idle`: any idle address, charged or not, is a finding to act on. */
export function idleExitCode(section: PublicIpSection): number {
  return section.summary.idleAddresses > 0 ? IDLE_EXIT_CODE : 0;
}
