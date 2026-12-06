// What `public-ips` and the public IP part of `scan` share: load the
// prices (bundled, live, overridden), read each cloud, and build the
// section. index.ts decides what to print and which exit code to set.

import { existsSync, readFileSync } from 'node:fs';
import { discoverAwsPublicIps } from './discovery/aws.js';
import { discoverAzurePublicIps } from './discovery/azure.js';
import { mergePublicIpDiscoveries, type PublicIpDiscovery } from './discovery/types.js';
import { buildPublicIpSection } from './findings/index.js';
import { createPriceBook, parsePricingOverride, resolveCurrency, type DisplayCurrency, type PricingOverride } from './pricing/index.js';
import { fetchAzurePriceTable } from './pricing/live.js';
import type { AzurePriceTable } from './pricing/azure-table.js';
import type { PublicIpSection } from './types.js';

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
}

export interface PublicIpRunDeps {
  discoverAws: typeof discoverAwsPublicIps;
  discoverAzure: typeof discoverAzurePublicIps;
  fetchAzurePrices: () => Promise<AzurePriceTable>;
}

const defaultDeps: PublicIpRunDeps = {
  discoverAws: discoverAwsPublicIps,
  discoverAzure: discoverAzurePublicIps,
  fetchAzurePrices: () => fetchAzurePriceTable(),
};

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
): Promise<PublicIpSection> {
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
  return buildPublicIpSection(discovery, { priceBook, ownerTags: options.ownerTags });
}

/** `--fail-on-idle`: any idle address, charged or not, is a finding to act on. */
export function idleExitCode(section: PublicIpSection): number {
  return section.summary.idleAddresses > 0 ? IDLE_EXIT_CODE : 0;
}
