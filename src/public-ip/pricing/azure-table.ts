// Turns Azure Retail Prices API rows into the price table the costing uses.
// Pure: no network here. The fetch lives in live.ts, so the build script,
// `--refresh-prices` and the tests all go through this one function and
// cannot disagree about which meter means what.

/** The public endpoint. It takes no credentials and is sent no customer data. */
export const AZURE_RETAIL_PRICES_URL = 'https://prices.azure.com/api/retail/prices';

/**
 * Only the public IP meters, and only pay-as-you-go. "IP Addresses" carries
 * the individual address meters and "Public IP Prefix" the prefix ones;
 * everything else under Virtual Network (peering, gateways) is not ours.
 */
export const AZURE_RETAIL_FILTER =
  "serviceName eq 'Virtual Network' and (productName eq 'IP Addresses' or productName eq 'Public IP Prefix') and priceType eq 'Consumption'";

/** One row of the Retail Prices API, reduced to the fields read here. */
export interface AzureRetailItem {
  productName?: string;
  meterName?: string;
  armRegionName?: string;
  retailPrice?: number;
  unitOfMeasure?: string;
  currencyCode?: string;
  type?: string;
  tierMinimumUnits?: number;
  effectiveStartDate?: string;
}

export interface AzurePriceTable {
  /** ISO date the prices were fetched. Shown in every report (spec A.2.7). */
  generatedAt: string;
  currency: 'USD';
  /**
   * USD per IP-hour, by ARM region name (`uksouth`, as the Azure SDK reports
   * a location) and then by price key. Prices differ slightly by region: the
   * US Government regions charge more for a Standard address, for example.
   */
  regions: Record<string, Record<string, number>>;
  /**
   * The most common price for each key across all regions, for a location
   * the table has never heard of. An estimate beats a zero for an address
   * that is certainly being charged for.
   */
  default: Record<string, number>;
}

/**
 * Meter name to price key. The keys are the ones the spec names
 * (`azure:<sku>:<allocation>:<tier>`, `azure:prefix:<tier>`), built the
 * same way from a discovered resource or a Terraform plan, so a price
 * looked up from either side lands on the same row.
 *
 * Standard addresses are always Static (Azure refuses a Standard Dynamic
 * one), so there is no Standard Dynamic meter to map. A Global-tier
 * address is a Standard SKU address; Azure meters it separately.
 */
const METERS: Record<string, Record<string, string>> = {
  'IP Addresses': {
    'Standard IPv4 Static Public IP': 'azure:Standard:Static:Regional',
    'Global IPv4 Static Public IP': 'azure:Standard:Static:Global',
    'Basic IPv4 Static Public IP': 'azure:Basic:Static:Regional',
    'Basic IPv4 Dynamic Public IP': 'azure:Basic:Dynamic:Regional',
  },
  'Public IP Prefix': {
    'Standard Static IP Addresses': 'azure:prefix:Regional',
    'Global Static Public IP': 'azure:prefix:Global',
  },
};

/**
 * Builds the table from raw rows. Rows that are not hourly USD list prices
 * at the first tier are dropped, as are meters not mapped above (the
 * "- Free" variants among them). Where a region carries the same meter
 * twice with different start dates, the latest one is the price in force.
 */
export function buildAzurePriceTable(items: AzureRetailItem[], generatedAt: string): AzurePriceTable {
  const latest = new Map<string, { price: number; since: string }>();

  for (const item of items) {
    const key = item.productName && item.meterName ? METERS[item.productName]?.[item.meterName] : undefined;
    const region = item.armRegionName?.toLowerCase();
    if (!key || !region || typeof item.retailPrice !== 'number') continue;
    if (item.currencyCode !== 'USD' || item.type !== 'Consumption' || item.unitOfMeasure !== '1 Hour') continue;
    if ((item.tierMinimumUnits ?? 0) !== 0) continue;

    const id = `${region}\u0000${key}`;
    const since = item.effectiveStartDate ?? '';
    const existing = latest.get(id);
    if (!existing || since > existing.since) latest.set(id, { price: item.retailPrice, since });
  }

  const regions: Record<string, Record<string, number>> = {};
  const seen: Record<string, number[]> = {};
  for (const [id, { price }] of [...latest].sort(([a], [b]) => a.localeCompare(b))) {
    const [region, key] = id.split('\u0000') as [string, string];
    (regions[region] ??= {})[key] = price;
    (seen[key] ??= []).push(price);
  }

  const defaults: Record<string, number> = {};
  for (const [key, prices] of Object.entries(seen).sort(([a], [b]) => a.localeCompare(b))) {
    defaults[key] = mostCommon(prices);
  }

  return { generatedAt, currency: 'USD', regions, default: defaults };
}

/** The most frequent value; on a tie, the lower price, so the estimate never inflates. */
function mostCommon(values: number[]): number {
  const counts = new Map<number, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].sort(([pa, ca], [pb, cb]) => cb - ca || pa - pb)[0]?.[0] ?? 0;
}
