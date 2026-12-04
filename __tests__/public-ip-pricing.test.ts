import { describe, expect, it, vi } from 'vitest';
import {
  AWS_PUBLIC_IPV4_PRICE,
  BUNDLED_AZURE_PRICES,
  PRICE_KEYS,
  PricingOverrideError,
  azurePrefixPriceKey,
  azurePublicIpPriceKey,
  buildAzurePriceTable,
  createPriceBook,
  formatMoney,
  monthlyUsd,
  parsePricingOverride,
  resolveCurrency,
  resolvePrice,
  yearlyUsd,
  type AzureRetailItem,
} from '../src/public-ip/pricing/index.js';
import { fetchAzurePriceTable, PriceRefreshError } from '../src/public-ip/pricing/live.js';

const item = (overrides: Partial<AzureRetailItem>): AzureRetailItem => ({
  productName: 'IP Addresses',
  meterName: 'Standard IPv4 Static Public IP',
  armRegionName: 'uksouth',
  retailPrice: 0.005,
  unitOfMeasure: '1 Hour',
  currencyCode: 'USD',
  type: 'Consumption',
  tierMinimumUnits: 0,
  effectiveStartDate: '2018-06-01T00:00:00Z',
  ...overrides,
});

describe('AWS pricing', () => {
  it('is $0.005 per IP-hour: $3.65 a month, $43.80 a year', () => {
    expect(AWS_PUBLIC_IPV4_PRICE.usdPerIpHour).toBe(0.005);
    expect(monthlyUsd(AWS_PUBLIC_IPV4_PRICE.usdPerIpHour)).toBe(3.65);
    expect(yearlyUsd(AWS_PUBLIC_IPV4_PRICE.usdPerIpHour)).toBe(43.8);
  });

  it('carries the date it was checked', () => {
    expect(AWS_PUBLIC_IPV4_PRICE.checkedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(createPriceBook().aws.checkedAt).toBe(AWS_PUBLIC_IPV4_PRICE.checkedAt);
  });

  it('charges BYOIP nothing', () => {
    expect(resolvePrice(createPriceBook(), PRICE_KEYS.awsByoip).usdPerIpHour).toBe(0);
  });
});

describe('Azure price keys', () => {
  it('defaults to Standard, Static, Regional', () => {
    expect(azurePublicIpPriceKey(undefined, undefined, undefined)).toBe('azure:Standard:Static:Regional');
  });

  it('keeps Basic dynamic distinct, and prices a Standard "Dynamic" as the Static one Azure makes', () => {
    expect(azurePublicIpPriceKey('Basic', 'Dynamic', null)).toBe('azure:Basic:Dynamic:Regional');
    expect(azurePublicIpPriceKey('standard', 'dynamic', 'global')).toBe('azure:Standard:Static:Global');
  });

  it('keys prefixes by tier', () => {
    expect(azurePrefixPriceKey(null)).toBe('azure:prefix:Regional');
    expect(azurePrefixPriceKey('Global')).toBe('azure:prefix:Global');
  });
});

describe('the Azure price table', () => {
  it('maps the Retail Prices meters to keys and keeps only hourly USD pay-as-you-go rows', () => {
    const table = buildAzurePriceTable(
      [
        item({}),
        item({ meterName: 'Basic IPv4 Dynamic Public IP - Free', retailPrice: 0 }),
        // Each rejected row in a region of its own, so keeping any one of
        // them would add a region to the table rather than hide behind the
        // USD row it would otherwise collide with.
        item({ currencyCode: 'EUR', armRegionName: 'francecentral', retailPrice: 1 }),
        item({ type: 'DevTestConsumption', armRegionName: 'westus', retailPrice: 1 }),
        item({ tierMinimumUnits: 100, armRegionName: 'eastasia', retailPrice: 1 }),
        item({ unitOfMeasure: '1/Month', armRegionName: 'japaneast', retailPrice: 1 }),
        item({ productName: 'Public IP Prefix', meterName: 'Standard Static IP Addresses', retailPrice: 0.006 }),
        item({ armRegionName: 'usgovvirginia', retailPrice: 0.00625 }),
      ],
      '2026-12-04'
    );
    expect(table.regions).toEqual({
      uksouth: { 'azure:Standard:Static:Regional': 0.005, 'azure:prefix:Regional': 0.006 },
      usgovvirginia: { 'azure:Standard:Static:Regional': 0.00625 },
    });
    expect(table.generatedAt).toBe('2026-12-04');
  });

  it('takes the latest effective price when a meter has two', () => {
    const table = buildAzurePriceTable(
      [item({ retailPrice: 0.004, effectiveStartDate: '2017-01-01T00:00:00Z' }), item({ retailPrice: 0.005, effectiveStartDate: '2018-06-01T00:00:00Z' })],
      'x'
    );
    expect(table.regions.uksouth?.['azure:Standard:Static:Regional']).toBe(0.005);
  });

  it('defaults an unknown region to the most common price, not the outlier', () => {
    const table = buildAzurePriceTable(
      [item({ armRegionName: 'a' }), item({ armRegionName: 'b' }), item({ armRegionName: 'gov', retailPrice: 0.00625 })],
      'x'
    );
    const book = createPriceBook({ azure: table });
    expect(resolvePrice(book, 'azure:Standard:Static:Regional', 'Somewhere New')).toMatchObject({ usdPerIpHour: 0.005, estimated: true });
  });

  it('looks up a location given as Terraform writes it', () => {
    const book = createPriceBook({ azure: buildAzurePriceTable([item({ retailPrice: 0.007 })], 'x') });
    expect(resolvePrice(book, 'azure:Standard:Static:Regional', 'UK South')).toMatchObject({ usdPerIpHour: 0.007, estimated: false });
  });

  it('the bundled table was generated, is dated, and covers the meters the rules use', () => {
    expect(BUNDLED_AZURE_PRICES.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    for (const key of ['azure:Standard:Static:Regional', 'azure:Standard:Static:Global', 'azure:Basic:Dynamic:Regional', 'azure:prefix:Regional']) {
      expect(BUNDLED_AZURE_PRICES.default[key]).toBeGreaterThan(0);
    }
  });
});

// Spec 4.3's open question, settled from Microsoft's published pricing: a
// prefix is charged per IP for its whole block from creation, and an
// address allocated from it is not charged again. See the comment in
// src/public-ip/pricing/index.ts for the sources.
describe('Azure public IP prefix billing decision', () => {
  it('charges the prefix for every address in its block', () => {
    const book = createPriceBook();
    const perIp = resolvePrice(book, azurePrefixPriceKey('Regional'), 'uksouth').usdPerIpHour;
    expect(perIp).toBeGreaterThan(0);
    expect(monthlyUsd(perIp, 16)).toBe(Math.round(perIp * 730 * 16 * 100) / 100);
  });

  it('charges an address allocated from a prefix nothing on its own', () => {
    expect(resolvePrice(createPriceBook(), PRICE_KEYS.azurePrefixDerived, 'uksouth')).toMatchObject({ usdPerIpHour: 0, estimated: false });
  });

  it('cannot be overridden into a double charge by accident: the derived key is free even with overrides', () => {
    const book = createPriceBook({ overrides: { 'azure:Standard:Static:Regional': 0.004 } });
    expect(resolvePrice(book, PRICE_KEYS.azurePrefixDerived, 'uksouth').usdPerIpHour).toBe(0);
  });
});

describe('nxip.pricing.yaml', () => {
  it('overrides a list price with a negotiated rate, and says the source is override', () => {
    const override = parsePricingOverride('prices:\n  aws:ipv4: 0.004\n  azure:Standard:Static:Regional: 0.003\n');
    const book = createPriceBook({ overrides: override.prices });
    expect(book.source).toBe('override');
    expect(resolvePrice(book, 'aws:ipv4').usdPerIpHour).toBe(0.004);
    expect(resolvePrice(book, 'azure:Standard:Static:Regional', 'uksouth').usdPerIpHour).toBe(0.003);
  });

  it('refuses an unknown key, a negative price and a stray field, listing each', () => {
    expect(() => parsePricingOverride('prices:\n  ipv4: 0.004\n')).toThrow(PricingOverrideError);
    expect(() => parsePricingOverride('prices:\n  aws:ipv4: -1\n')).toThrow(/prices\.aws:ipv4/);
    expect(() => parsePricingOverride('price:\n  aws:ipv4: 0.004\n')).toThrow(/Invalid nxip\.pricing\.yaml/);
  });

  it('reads display currency rates, and --currency without one is an error naming the fix', () => {
    const override = parsePricingOverride('fxRates:\n  GBP: 0.8\n');
    expect(resolveCurrency('gbp', override.fxRates)).toEqual({ code: 'GBP', rate: 0.8 });
    expect(() => resolveCurrency('EUR', override.fxRates)).toThrow(/fxRates:\n {4}EUR/);
    expect(formatMoney(10, { code: 'GBP', rate: 0.8 })).toBe('GBP 8.00');
    expect(formatMoney(-43.8, undefined, { sign: true })).toBe('-$43.80');
  });

  it('an empty file overrides nothing', () => {
    expect(parsePricingOverride('')).toEqual({ prices: {}, fxRates: {} });
    expect(createPriceBook({ overrides: {} }).source).toBe('bundled');
  });
});

describe('--refresh-prices fetch', () => {
  const page = (items: AzureRetailItem[], next?: string) =>
    new Response(JSON.stringify({ Items: items, NextPageLink: next ?? null }), { status: 200, headers: { 'content-type': 'application/json' } });

  it('follows NextPageLink and sends only the fixed filter', async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) =>
      String(url).includes('page2') ? page([item({ armRegionName: 'westeurope' })]) : page([item({})], 'https://prices.azure.com/api/retail/prices?page2')
    );
    const table = await fetchAzurePriceTable({ fetchImpl: fetchImpl as unknown as typeof fetch, now: () => new Date('2026-12-04T10:00:00Z') });
    expect(Object.keys(table.regions).sort()).toEqual(['uksouth', 'westeurope']);
    expect(table.generatedAt).toBe('2026-12-04');
    const first = new URL(String(fetchImpl.mock.calls[0]?.[0]));
    expect(first.origin + first.pathname).toBe('https://prices.azure.com/api/retail/prices');
    expect([...first.searchParams.keys()]).toEqual(['$filter']);
  });

  it('retries a 429 a bounded number of times, then gives up with a sentence', async () => {
    const fetchImpl = vi.fn(async () => new Response('slow down', { status: 429 }));
    await expect(fetchAzurePriceTable({ fetchImpl: fetchImpl as unknown as typeof fetch, retries: 1 })).rejects.toThrow(PriceRefreshError);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('refuses an answer with no public IP meters rather than costing everything at a fallback', async () => {
    const fetchImpl = vi.fn(async () => page([]));
    await expect(fetchAzurePriceTable({ fetchImpl: fetchImpl as unknown as typeof fetch })).rejects.toThrow(/no public IP meters/);
  });
});
