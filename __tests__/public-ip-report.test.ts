import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildPublicIpSection, DEFAULT_OWNER_TAGS, resolveOwner } from '../src/public-ip/findings/index.js';
import { createPriceBook, type AzurePriceTable } from '../src/public-ip/pricing/index.js';
import { formatPublicIpJson, formatPublicIpMarkdown, formatPublicIpTable } from '../src/public-ip/report/index.js';
import type { PublicIpDiscovery } from '../src/public-ip/discovery/types.js';
import type { PublicIpSection } from '../src/public-ip/types.js';

const AZURE: AzurePriceTable = {
  generatedAt: '2026-01-01',
  currency: 'USD',
  regions: { uksouth: { 'azure:Standard:Static:Regional': 0.005, 'azure:prefix:Regional': 0.006 } },
  default: {},
};

const base = { vpcOrVnet: null, subnet: null, byoip: false, tags: {}, attachedTo: null } as const;

// A small two-cloud estate with one of everything the summary shows.
const DISCOVERY: PublicIpDiscovery = {
  records: [
    { ...base, cloud: 'aws', scope: '111122223333', region: 'eu-west-2', publicIp: '18.130.0.1', kind: 'eip', resourceId: 'eipalloc-0a1', status: 'idle', tags: { owner: 'payments' }, priceKey: 'aws:ipv4' },
    { ...base, cloud: 'aws', scope: '111122223333', region: 'eu-west-2', publicIp: '18.130.0.2', kind: 'eip', resourceId: 'eipalloc-0b2', status: 'attached_to_stopped', attachedTo: { type: 'EC2 instance', id: 'i-0abc' }, tags: { team: 'data' }, priceKey: 'aws:ipv4' },
    { ...base, cloud: 'aws', scope: '111122223333', region: 'us-east-1', publicIp: '3.8.0.1', kind: 'auto_assigned', resourceId: 'eni-0c3', status: 'in_use', attachedTo: { type: 'EC2 instance', id: 'i-0def' }, vpcOrVnet: 'vpc-1', subnet: 'subnet-1', priceKey: 'aws:ipv4' },
    { ...base, cloud: 'aws', scope: '111122223333', region: 'us-east-1', publicIp: '35.176.0.1', kind: 'service_managed', resourceId: 'eni-0d4', status: 'in_use', attachedTo: { type: 'ALB', id: 'app/web|prod/1' }, priceKey: 'aws:ipv4' },
    { ...base, cloud: 'azure', scope: 'sub-1', region: 'uksouth', publicIp: '20.0.0.1', kind: 'azure_public_ip', resourceId: '/subscriptions/sub-1/resourceGroups/rg/providers/Microsoft.Network/publicIPAddresses/spare', status: 'idle', sku: 'Standard', allocation: 'Static', prefixId: null, priceKey: 'azure:Standard:Static:Regional' },
  ],
  prefixes: [
    { cloud: 'azure', scope: 'sub-1', region: 'uksouth', resourceId: '/subscriptions/sub-1/resourceGroups/rg/providers/Microsoft.Network/publicIPPrefixes/big', cidr: '20.2.0.0/28', totalIps: 16, allocatedIps: 1, utilisationPct: 6.3, tags: { owner: 'networks' }, priceKey: 'azure:prefix:Regional' },
  ],
  autoAssignSubnets: [
    { scope: '111122223333', region: 'us-east-1', subnetId: 'subnet-1', vpcId: 'vpc-default', defaultVpc: true, autoAssignedCount: 1, tags: {} },
    { scope: '111122223333', region: 'us-east-1', subnetId: 'subnet-2', vpcId: 'vpc-2', defaultVpc: false, autoAssignedCount: 0, tags: {} },
  ],
  warnings: ['aws ap-east-1: Access denied.'],
};

const section = buildPublicIpSection(DISCOVERY, { priceBook: createPriceBook({ azure: AZURE }) });

describe('public IP report renderings (golden files)', () => {
  it('terminal summary', async () => {
    await expect(formatPublicIpTable(section, { providers: ['aws', 'azure'] })).toMatchFileSnapshot('../test/fixtures/public-ip/golden/summary.txt');
  });

  it('terminal summary in a display currency', async () => {
    await expect(formatPublicIpTable(section, { providers: ['aws'], currency: { code: 'GBP', rate: 0.8 } })).toMatchFileSnapshot('../test/fixtures/public-ip/golden/summary-gbp.txt');
  });

  it('Markdown report', async () => {
    await expect(formatPublicIpMarkdown(section)).toMatchFileSnapshot('../test/fixtures/public-ip/golden/report.md');
  });

  it('JSON report', async () => {
    await expect(formatPublicIpJson(section)).toMatchFileSnapshot('../test/fixtures/public-ip/golden/report.json');
  });
});

describe('public IP report invariants', () => {
  it('the summary\'s per-cloud figures add up to its totals', () => {
    const clouds = Object.values(section.summary.byCloud);
    expect(clouds.reduce((s, c) => s + c.addresses, 0)).toBe(section.summary.totalAddresses);
    expect(Math.round(clouds.reduce((s, c) => s + c.monthlyUsd, 0) * 100) / 100).toBe(section.summary.totalMonthlyUsd);
    const owners = Object.values(section.summary.byOwner);
    expect(owners.reduce((s, c) => s + c.addresses, 0)).toBe(section.summary.totalAddresses);
  });

  it('owner is the first configured tag key that is set, in order', () => {
    expect(resolveOwner({ team: 'data', owner: 'payments' }, DEFAULT_OWNER_TAGS)).toBe('payments');
    expect(resolveOwner({ CostCenter: 'cc-9', Team: 'web' }, DEFAULT_OWNER_TAGS)).toBe('web');
    expect(resolveOwner({ owner: '  ' }, DEFAULT_OWNER_TAGS)).toBeNull();
  });

  it('--owner-tags replaces the default keys', () => {
    const custom = buildPublicIpSection(DISCOVERY, { priceBook: createPriceBook({ azure: AZURE }), ownerTags: ['team'] });
    expect(custom.records.find((r) => r.resourceId === 'eipalloc-0b2')?.owner).toBe('data');
    expect(custom.records.find((r) => r.resourceId === 'eipalloc-0a1')?.owner).toBeNull();
  });

  it('untagged addresses land in the untagged bucket', () => {
    expect(section.summary.byOwner.untagged?.addresses).toBe(3);
  });

  it('the terminal total line matches the summary', () => {
    const text = formatPublicIpTable(section);
    expect(text).toContain(`${section.summary.totalAddresses} addresses`);
    expect(text).toContain('$88.33/mo');
  });

  it('every rendering carries the list-price disclaimer with both dates', () => {
    for (const text of [formatPublicIpTable(section), formatPublicIpMarkdown(section)]) {
      expect(text).toContain('List-price estimates');
      expect(text).toContain(section.pricing.awsCheckedAt);
      expect(text).toContain('2026-01-01');
    }
  });

  it('keeps the two conversion hooks in the terminal summary', () => {
    const text = formatPublicIpTable(section, { providers: ['aws'] });
    expect(text).toContain('Full report: npx nxip-cli public-ips aws --format markdown --output public-ips.md');
    expect(text).toContain('Prevent this in PRs: https://nx-ip.com/docs/terraform-pr-reviews');
  });

  it('escapes a pipe in a value so it cannot break a Markdown table row', () => {
    expect(formatPublicIpMarkdown(section)).toContain('ALB app/web\\|prod/1');
  });
});

// The spec's section 5.1 types, as a strict runtime schema: the JSON
// report must validate against them (acceptance criterion 3). The pricing
// and warnings additions are the two documented extensions.
const bucket = z.object({ addresses: z.number(), monthlyUsd: z.number() }).strict();
const sectionSchema = z
  .object({
    records: z.array(
      z
        .object({
          cloud: z.enum(['aws', 'azure']),
          scope: z.string(),
          region: z.string(),
          publicIp: z.string().nullable(),
          kind: z.enum(['eip', 'auto_assigned', 'service_managed', 'azure_public_ip']),
          resourceId: z.string(),
          attachedTo: z.object({ type: z.string(), id: z.string().nullable() }).strict().nullable(),
          vpcOrVnet: z.string().nullable(),
          subnet: z.string().nullable(),
          status: z.enum(['idle', 'attached_to_stopped', 'in_use', 'in_use_not_billed']),
          byoip: z.boolean(),
          sku: z.string().optional(),
          allocation: z.enum(['Static', 'Dynamic']).optional(),
          prefixId: z.string().nullable().optional(),
          tags: z.record(z.string(), z.string()),
          owner: z.string().nullable(),
          monthlyCostUsd: z.number(),
        })
        .strict()
    ),
    prefixes: z.array(
      z
        .object({
          cloud: z.literal('azure'),
          scope: z.string(),
          region: z.string(),
          resourceId: z.string(),
          cidr: z.string(),
          totalIps: z.number(),
          allocatedIps: z.number(),
          utilisationPct: z.number(),
          monthlyCostUsd: z.number(),
          tags: z.record(z.string(), z.string()),
          owner: z.string().nullable(),
        })
        .strict()
    ),
    findings: z.array(
      z
        .object({
          type: z.enum(['idle_ip', 'ip_on_stopped_resource', 'auto_assign_public_ip', 'underused_prefix']),
          severity: z.enum(['info', 'warn']),
          resourceId: z.string(),
          message: z.string(),
          monthlySavingUsd: z.number().nullable(),
        })
        .strict()
    ),
    summary: z
      .object({
        totalAddresses: z.number(),
        totalMonthlyUsd: z.number(),
        idleAddresses: z.number(),
        idleMonthlyUsd: z.number(),
        byCloud: z.record(z.string(), bucket),
        byOwner: z.record(z.string(), bucket),
      })
      .strict(),
    pricing: z.object({ source: z.enum(['bundled', 'live', 'override']), generatedAt: z.string(), awsUsdPerIpHour: z.number(), awsCheckedAt: z.string() }).strict(),
    warnings: z.array(z.string()),
  })
  .strict();

describe('the JSON report against the spec\'s types', () => {
  it('validates', () => {
    const parsed = JSON.parse(formatPublicIpJson(section)) as PublicIpSection;
    expect(sectionSchema.safeParse(parsed).success).toBe(true);
  });
});
