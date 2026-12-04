// Every public IP price lives here, behind one lookup, so the scan and the
// PR Action (which imports this through `nxip-cli/public-ip`) cannot cost
// the same address two ways. No network and no cloud SDK: a live refresh
// is fetched elsewhere (live.ts) and handed in as data.

import { parse } from 'yaml';
import { z } from 'zod';
import { BUNDLED_AZURE_PRICES } from './azure-prices.generated.js';
import type { AzurePriceTable } from './azure-table.js';

export type { AzurePriceTable } from './azure-table.js';
export { buildAzurePriceTable, AZURE_RETAIL_FILTER, AZURE_RETAIL_PRICES_URL, type AzureRetailItem } from './azure-table.js';
export { BUNDLED_AZURE_PRICES };

export interface PublicIpPrice {
  cloud: 'aws' | 'azure';
  /** e.g. 'aws:ipv4', 'azure:Standard:Static:Regional', 'azure:prefix:Regional'. */
  key: string;
  usdPerIpHour: number;
}

/** The spec's conversions: 730 hours a month, 8760 a year. */
export const HOURS_PER_MONTH = 730;
export const HOURS_PER_YEAR = 8760;

/**
 * AWS charges one rate for every public IPv4 address, in use or idle,
 * Elastic or auto-assigned, since 1 February 2024. The EC2 free tier
 * allowance is ignored on purpose (spec 4.3): it covers 750 hours a month
 * for the first year only, and an estate worth scanning is past it.
 *
 * Checked against https://aws.amazon.com/vpc/pricing/ on the date below:
 * "Hourly charge for In-use Public IPv4 Address $0.005" and the same for an
 * idle one. Re-check it at every release (spec A.2.7); the date is printed
 * in every report so a stale figure is visible.
 */
export const AWS_PUBLIC_IPV4_PRICE = {
  usdPerIpHour: 0.005,
  checkedAt: '2026-12-04',
  source: 'https://aws.amazon.com/vpc/pricing/',
} as const;

/**
 * Price keys that are free by definition rather than by table lookup.
 * BYOIP addresses are not charged on either cloud (AWS: "These public IPv4
 * addresses are not charged"; Azure: no charge for prefixes derived from a
 * Custom IP Prefix). PREFIX_DERIVED is the Azure prefix decision below.
 */
export const PRICE_KEYS = {
  awsIpv4: 'aws:ipv4',
  awsByoip: 'aws:byoip',
  azureByoip: 'azure:byoip',
  azurePrefixDerived: 'azure:prefix-derived',
  azureIpv6: 'azure:ipv6',
  // A Dynamic Azure address with nothing running behind it: Azure bills a
  // dynamic address only while its resource runs.
  azureNotBilled: 'azure:not-billed',
} as const;

const FREE_KEYS = new Set<string>([PRICE_KEYS.awsByoip, PRICE_KEYS.azureByoip, PRICE_KEYS.azurePrefixDerived, PRICE_KEYS.azureIpv6, PRICE_KEYS.azureNotBilled]);

/**
 * Azure prefix billing, settled 2026-12-04 (spec 4.3's open question): the
 * prefix carries the charge for every address in its block, from the moment
 * it is created, and a public IP allocated from the prefix adds nothing on
 * top. So a derived address costs 0 on its own row and the prefix row
 * carries the block, which is also the only reading that cannot double
 * count.
 *
 * Sources, Microsoft's own:
 * - https://azure.microsoft.com/en-us/pricing/details/ip-addresses/
 *   footnote 3: "Public IPv4 prefixes are charged per IPv4 per hour. As soon
 *   as a prefix is created, you are charged." and the FAQ "What is the price
 *   for specific size of a prefix?": the per-hour charge is the per-IP price
 *   "multiplied by the number of IPs within a block".
 * - The Retail Prices API meters the addresses in a prefix under the
 *   prefix's own product ("Public IP Prefix", meter "Standard Static IP
 *   Addresses", priced per IP-hour above the individual-address meter),
 *   separately from the "IP Addresses" product an individual address uses.
 *
 * Microsoft does not say in so many words that a derived address is not
 * also billed at the individual rate. If an Azure invoice ever shows both
 * meters for one address, the decision changes here (drop the key from
 * FREE_KEYS) and in the plan rule for azurerm_public_ip, and the unit test
 * that pins it (__tests__/public-ip-pricing.test.ts) changes with it.
 */

/** Azure locations arrive as `uksouth` from the SDK and `UK South` from Terraform. */
export function normaliseAzureRegion(location: string | null | undefined): string {
  return (location ?? '').toLowerCase().replace(/\s+/g, '');
}

function titleCase(value: string | null | undefined, fallback: string): string {
  if (!value) return fallback;
  return value.charAt(0).toUpperCase() + value.slice(1).toLowerCase();
}

/**
 * The price key for an individual Azure public IP. Defaults follow Azure
 * (and azurerm 4.x): Standard SKU, Regional tier. A Standard address is
 * always Static, so a Standard address said to be Dynamic is priced as the
 * Static one Azure would actually have made. StandardV2 has no meter of its
 * own in the Retail Prices API yet, so it is priced as Standard and the
 * lookup reports it as estimated.
 */
export function azurePublicIpPriceKey(sku?: string | null, allocation?: string | null, tier?: string | null): string {
  const skuName = sku && /^standardv2$/i.test(sku) ? 'StandardV2' : titleCase(sku, 'Standard');
  const tierName = titleCase(tier, 'Regional');
  const allocationName = skuName === 'Basic' ? titleCase(allocation, 'Static') : 'Static';
  return `azure:${skuName}:${allocationName}:${tierName}`;
}

/** The price key for an Azure public IP prefix: per IP in the block. */
export function azurePrefixPriceKey(tier?: string | null): string {
  return `azure:prefix:${titleCase(tier, 'Regional')}`;
}

export interface PriceBook {
  source: 'bundled' | 'live' | 'override';
  /** When the Azure prices were fetched: the bundled table's date, or today's for a live refresh. */
  generatedAt: string;
  aws: { usdPerIpHour: number; checkedAt: string };
  azure: AzurePriceTable;
  /** USD per IP-hour by price key, from nxip.pricing.yaml. Wins over everything. */
  overrides: Record<string, number>;
}

/**
 * The prices a run uses. With nothing passed, the bundled tables. A live
 * Azure table (from `--refresh-prices`) replaces the bundled one; an
 * override file sits on top of whichever it is.
 */
export function createPriceBook(options: { azure?: AzurePriceTable; live?: boolean; overrides?: Record<string, number> } = {}): PriceBook {
  const azure = options.azure ?? BUNDLED_AZURE_PRICES;
  const overrides = options.overrides ?? {};
  return {
    source: Object.keys(overrides).length > 0 ? 'override' : options.live ? 'live' : 'bundled',
    generatedAt: azure.generatedAt,
    aws: { usdPerIpHour: AWS_PUBLIC_IPV4_PRICE.usdPerIpHour, checkedAt: AWS_PUBLIC_IPV4_PRICE.checkedAt },
    azure,
    overrides,
  };
}

export interface ResolvedPrice extends PublicIpPrice {
  /**
   * True when the key or the region was not in the table and a fallback
   * price was used. The figure is still shown, marked as an estimate,
   * rather than costed at zero.
   */
  estimated: boolean;
}

/**
 * The price of one IP-hour for a key, in a region (Azure; AWS has one rate
 * everywhere). Order: free keys, override, the region's own price, the
 * all-region default, then the Standard regional price as a last resort.
 */
export function resolvePrice(book: PriceBook, key: string, region?: string | null): ResolvedPrice {
  const cloud: 'aws' | 'azure' = key.startsWith('aws:') ? 'aws' : 'azure';
  if (FREE_KEYS.has(key)) return { cloud, key, usdPerIpHour: 0, estimated: false };

  const override = book.overrides[key];
  if (override !== undefined) return { cloud, key, usdPerIpHour: override, estimated: false };

  if (cloud === 'aws') return { cloud, key, usdPerIpHour: book.aws.usdPerIpHour, estimated: key !== PRICE_KEYS.awsIpv4 };

  const regional = book.azure.regions[normaliseAzureRegion(region)]?.[key];
  if (regional !== undefined) return { cloud, key, usdPerIpHour: regional, estimated: false };

  const fallbackKey = 'azure:Standard:Static:Regional';
  const usd = book.azure.default[key] ?? book.overrides[fallbackKey] ?? book.azure.default[fallbackKey] ?? 0;
  return { cloud, key, usdPerIpHour: usd, estimated: true };
}

/** Rounded to the cent, which is all a report shows and all a sum should add. */
export function roundUsd(value: number): number {
  return Math.round(value * 100) / 100;
}

export function monthlyUsd(usdPerIpHour: number, addresses = 1): number {
  return roundUsd(usdPerIpHour * HOURS_PER_MONTH * addresses);
}

export function yearlyUsd(usdPerIpHour: number, addresses = 1): number {
  return roundUsd(usdPerIpHour * HOURS_PER_YEAR * addresses);
}

export class PricingOverrideError extends Error {}

const overrideSchema = z
  .object({
    // USD per IP-hour by price key, for negotiated rates. Keys are the ones
    // this module builds, so a typo is refused rather than silently unused.
    prices: z.record(z.string().regex(/^(aws|azure):[A-Za-z0-9:-]+$/, 'not a price key such as aws:ipv4 or azure:Standard:Static:Regional'), z.number().finite().nonnegative()).optional(),
    // Display currencies: how many units of each one US dollar buys. There
    // is no FX API call (spec 4.3); the rate is the caller's to supply.
    fxRates: z.record(z.string().regex(/^[A-Z]{3}$/, 'not a three-letter currency code'), z.number().finite().positive()).optional(),
  })
  .strict();

export interface PricingOverride {
  prices: Record<string, number>;
  fxRates: Record<string, number>;
}

/** Parses nxip.pricing.yaml. Throws PricingOverrideError with every problem listed. */
export function parsePricingOverride(text: string): PricingOverride {
  let raw: unknown;
  try {
    raw = parse(text) ?? {};
  } catch (error) {
    throw new PricingOverrideError(`nxip.pricing.yaml is not valid YAML: ${error instanceof Error ? error.message : String(error)}`);
  }
  const result = overrideSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`).join('\n');
    throw new PricingOverrideError(`Invalid nxip.pricing.yaml:\n${issues}`);
  }
  return { prices: result.data.prices ?? {}, fxRates: result.data.fxRates ?? {} };
}

/** A display currency: USD needs no rate; anything else needs one from the override file. */
export interface DisplayCurrency {
  code: string;
  /** Units of `code` per US dollar. */
  rate: number;
}

export const USD: DisplayCurrency = { code: 'USD', rate: 1 };

export function resolveCurrency(code: string | undefined, fxRates: Record<string, number>): DisplayCurrency {
  const upper = (code ?? 'USD').toUpperCase();
  if (upper === 'USD') return USD;
  const rate = fxRates[upper];
  if (rate === undefined) {
    throw new PricingOverrideError(
      `--currency ${upper} needs a rate. Add it to nxip.pricing.yaml as:\n  fxRates:\n    ${upper}: <units of ${upper} per US dollar>`
    );
  }
  return { code: upper, rate };
}

/** Formats an amount held in USD in the display currency, e.g. "$3.65" or "GBP 2.88". */
export function formatMoney(usd: number, currency: DisplayCurrency = USD, options: { sign?: boolean } = {}): string {
  const value = usd * currency.rate;
  const sign = options.sign ? (value > 0 ? '+' : value < 0 ? '-' : '') : value < 0 ? '-' : '';
  const amount = Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return currency.code === 'USD' ? `${sign}$${amount}` : `${sign}${currency.code} ${amount}`;
}
