import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { computePublicIpDelta, planAction } from '../src/public-ip/plan/delta.js';
import { defaultRegistry, publicIpCount, type PublicIpRule } from '../src/public-ip/plan/registry.js';
import { buildPlanContext } from '../src/public-ip/plan/context.js';
import { createPriceBook, type AzurePriceTable } from '../src/public-ip/pricing/index.js';
import type { PublicIpDelta, TerraformPlanJson } from '../src/public-ip/plan/types.js';

// aws-create.json is real `terraform show -json` output (Terraform 1.15.5,
// hashicorp/aws 6.x) from aws-create-source/. The lifecycle and Azure plans
// are written by hand in the same shape, because delete, update and replace
// need prior state that a credential-free plan cannot produce.
const plan = (name: string): TerraformPlanJson =>
  JSON.parse(readFileSync(join(__dirname, '..', 'test', 'fixtures', 'public-ip', 'plans', `${name}.json`), 'utf-8')) as TerraformPlanJson;

// A fixed Azure table, so these expectations do not move when the bundled
// table is regenerated. Distinct prices per key make a wrong key visible.
const AZURE: AzurePriceTable = {
  generatedAt: '2026-01-01',
  currency: 'USD',
  regions: {
    uksouth: { 'azure:Standard:Static:Regional': 0.005, 'azure:prefix:Regional': 0.006 },
    eastus2: { 'azure:Standard:Static:Global': 0.01 },
    westeurope: { 'azure:Basic:Dynamic:Regional': 0.004 },
  },
  default: { 'azure:Standard:Static:Regional': 0.005 },
};
const book = createPriceBook({ azure: AZURE });

function row(delta: PublicIpDelta, address: string) {
  return delta.rows.find((r) => r.address === address);
}

describe('public IP plan rules: AWS creates (real plan JSON)', () => {
  const delta = computePublicIpDelta(plan('aws-create'), { priceBook: book });

  it('counts an aws_eip as one address at the AWS rate', () => {
    expect(row(delta, 'aws_eip.bastion')).toMatchObject({ action: 'create', addressDelta: 1, monthlyUsdDelta: 3.65, yearlyUsdDelta: 43.8, estimated: false });
  });

  it('counts a BYOIP aws_eip as an address that costs nothing', () => {
    expect(row(delta, 'aws_eip.byoip')).toMatchObject({ addressDelta: 1, yearlyUsdDelta: 0, priceKey: 'aws:byoip' });
  });

  it('counts the NAT gateway\'s EIP once, and the NAT gateway itself not at all', () => {
    expect(row(delta, 'aws_eip.nat')?.addressDelta).toBe(1);
    expect(row(delta, 'aws_nat_gateway.main')).toBeUndefined();
    expect(row(delta, 'aws_eip_association.bastion')).toBeUndefined();
  });

  it('counts an instance that asks for a public IP, exactly', () => {
    expect(row(delta, 'aws_instance.explicit')).toMatchObject({ addressDelta: 1, estimated: false });
  });

  it('counts an instance in a new auto-assign subnet as one estimated address', () => {
    expect(row(delta, 'aws_instance.app')).toMatchObject({ addressDelta: 1, estimated: true, detail: 'subnet auto-assigns' });
  });

  it('resolves the subnet reference inside a module', () => {
    expect(row(delta, 'module.edge[0].aws_instance.edge')).toMatchObject({ addressDelta: 1, estimated: true });
    expect(row(delta, 'module.edge[0].aws_eip.edge')?.addressDelta).toBe(1);
  });

  it('lets associate_public_ip_address = false win over an auto-assign subnet', () => {
    expect(row(delta, 'aws_instance.optout')).toBeUndefined();
  });

  it('gives an instance in a subnet without auto-assign nothing', () => {
    expect(row(delta, 'aws_instance.private')).toBeUndefined();
  });

  it('counts an internet-facing ALB once per subnet named in configuration, estimated', () => {
    expect(row(delta, 'aws_lb.web')).toMatchObject({ addressDelta: 2, estimated: true, detail: '2 subnets' });
  });

  it('assumes two subnets for an ALB whose subnets come from a data source', () => {
    expect(row(delta, 'aws_lb.unknown_subnets')).toMatchObject({ addressDelta: 2, estimated: true, detail: '2 subnets assumed' });
  });

  it('counts only NLB subnet mappings without an allocation_id', () => {
    expect(row(delta, 'aws_lb.nlb')).toMatchObject({ addressDelta: 1, detail: '2 subnet mappings' });
  });

  it('gives internal and gateway load balancers nothing', () => {
    expect(row(delta, 'aws_lb.internal')).toBeUndefined();
    expect(row(delta, 'aws_lb.gwlb')).toBeUndefined();
  });

  it('warns about subnets that enable auto-assign, including inside a module, and about the launch template', () => {
    expect(delta.warnings.map((w) => `${w.code} ${w.address}`).sort()).toEqual([
      'auto_assign_public_ip aws_subnet.app_a',
      'auto_assign_public_ip module.edge[0].aws_subnet.public',
      'per_instance_public_ip aws_launch_template.web',
    ]);
  });

  it('totals the plan: 13 addresses, 12 of them charged', () => {
    expect(delta.totals).toEqual({ addressDelta: 13, monthlyUsdDelta: 43.8, yearlyUsdDelta: 525.6, estimated: true });
  });
});

describe('public IP plan rules: AWS delete, update and replace', () => {
  const delta = computePublicIpDelta(plan('aws-lifecycle'), { priceBook: book });

  it('counts a deleted EIP as minus one', () => {
    expect(row(delta, 'aws_eip.old_vpn')).toMatchObject({ action: 'delete', addressDelta: -1, yearlyUsdDelta: -43.8 });
  });

  it('leaves out an update that changes neither count nor cost', () => {
    expect(row(delta, 'aws_eip.retagged')).toBeUndefined();
  });

  it('lists a replace that holds an address, at zero', () => {
    expect(row(delta, 'aws_eip.renumbered')).toMatchObject({ action: 'replace', addressesBefore: 1, addressesAfter: 1, addressDelta: 0, yearlyUsdDelta: 0 });
    // create_before_destroy orders the actions the other way round.
    expect(row(delta, 'aws_instance.app')).toMatchObject({ action: 'replace', addressDelta: 0 });
  });

  it('leaves out a replace of something with no address', () => {
    expect(row(delta, 'aws_instance.quiet')).toBeUndefined();
  });

  it('matches a known subnet id to an existing auto-assign subnet in the plan', () => {
    expect(row(delta, 'aws_instance.in_existing_public_subnet')).toMatchObject({ addressDelta: 1, estimated: true });
  });

  it('counts an ALB gaining a subnet as plus one, reading the before side from subnet_mapping', () => {
    expect(row(delta, 'aws_lb.web')).toMatchObject({ action: 'update', addressesBefore: 2, addressesAfter: 3, addressDelta: 1 });
  });

  it('gives a deleted NLB whose mappings all use EIPs nothing, since the EIPs carry the addresses', () => {
    expect(row(delta, 'aws_lb.nlb_eips')).toBeUndefined();
  });

  it('warns when a subnet turns auto-assign on, not when it was already on', () => {
    expect(delta.warnings.map((w) => w.address)).toEqual(['aws_subnet.app_b']);
  });

  it('skips no-op, forget, data reads and unsupported types', () => {
    for (const address of ['aws_eip.unchanged', 'aws_eip.forgotten', 'data.aws_eip.lookup', 'aws_s3_bucket.logs']) {
      expect(row(delta, address)).toBeUndefined();
    }
  });

  it('totals: -1 EIP, +1 instance, +1 ALB subnet', () => {
    expect(delta.totals).toMatchObject({ addressDelta: 1, yearlyUsdDelta: 43.8 });
  });
});

describe('public IP plan rules: multi-instance modules and indexed references (real plan JSON)', () => {
  // From aws-multi-instance-source/: module.tier for_each over public and
  // private, module.edge with count = 2, and an ALB naming two of three
  // counted subnets by index.
  const delta = computePublicIpDelta(plan('aws-multi-instance'), { priceBook: book });

  it('resolves a reference inside a for_each module within its own instance only', () => {
    expect(row(delta, 'module.tier["public"].aws_instance.this')).toMatchObject({ addressDelta: 1, estimated: true });
    expect(row(delta, 'module.tier["private"].aws_instance.this')).toBeUndefined();
  });

  it('counts each count-module instance\'s ALB on its own two subnets', () => {
    expect(row(delta, 'module.edge[0].aws_lb.web')).toMatchObject({ addressDelta: 2, detail: '2 subnets' });
    expect(row(delta, 'module.edge[1].aws_lb.web')).toMatchObject({ addressDelta: 2, detail: '2 subnets' });
  });

  it('respects explicit indexes: two of three counted subnets is two', () => {
    expect(row(delta, 'aws_lb.indexed')).toMatchObject({ addressDelta: 2, detail: '2 subnets' });
  });

  it('totals: one public instance, two ALBs of two, one ALB of two', () => {
    expect(delta.totals.addressDelta).toBe(1 + 4 + 2);
  });
});

describe('public IP plan rules: replace with the public IP only known after apply', () => {
  // The provider leaves associate_public_ip_address out of `after` and marks
  // it unknown when the config does not set it, even when the instance had
  // one: the subnet (here not in the plan) decides at launch.
  const delta = computePublicIpDelta(plan('aws-replace'), { priceBook: book });

  it('carries the address an instance had over a replace, marked estimated', () => {
    expect(row(delta, 'aws_instance.app')).toMatchObject({ action: 'replace', addressesBefore: 1, addressesAfter: 1, addressDelta: 0, yearlyUsdDelta: 0, estimated: true });
  });

  it('carries "no address" over too', () => {
    expect(row(delta, 'aws_instance.worker')).toBeUndefined();
  });

  it('nets the plan to the one new EIP, so a max-new gate of 0 sees +1', () => {
    expect(delta.totals).toMatchObject({ addressDelta: 1, yearlyUsdDelta: 43.8 });
  });
});

describe('public IP plan rules: Azure', () => {
  const delta = computePublicIpDelta(plan('azure'), { priceBook: book });

  it('prices a Standard public IP in its location, accepting the display name', () => {
    expect(row(delta, 'azurerm_public_ip.web')).toMatchObject({ addressDelta: 1, priceKey: 'azure:Standard:Static:Regional', monthlyUsdDelta: 3.65, estimated: false });
  });

  it('prices a Global tier address on its own meter', () => {
    expect(row(delta, 'azurerm_public_ip.global')).toMatchObject({ priceKey: 'azure:Standard:Static:Global', yearlyUsdDelta: 87.6 });
  });

  it('counts a /30 prefix as four addresses at the prefix rate', () => {
    expect(row(delta, 'azurerm_public_ip_prefix.outbound')).toMatchObject({ addressDelta: 4, yearlyUsdDelta: 210.24, detail: '/30' });
  });

  it('does not count an address allocated from a prefix a second time', () => {
    expect(row(delta, 'module.egress.azurerm_public_ip.from_prefix[0]')).toBeUndefined();
  });

  it('prices a deleted Basic dynamic address on the Basic meter', () => {
    expect(row(delta, 'azurerm_public_ip.legacy')).toMatchObject({ action: 'delete', addressDelta: -1, yearlyUsdDelta: -35.04 });
  });

  it('gives IPv6 nothing', () => {
    expect(row(delta, 'azurerm_public_ip.v6')).toBeUndefined();
  });

  it('counts a BYOIP prefix\'s addresses at no cost', () => {
    expect(row(delta, 'azurerm_public_ip_prefix.byoip')).toMatchObject({ addressDelta: 8, yearlyUsdDelta: 0, detail: '/29, BYOIP' });
  });

  it('gives NAT gateways and load balancers nothing of their own', () => {
    expect(row(delta, 'azurerm_nat_gateway.main')).toBeUndefined();
    expect(row(delta, 'azurerm_lb.front')).toBeUndefined();
  });
});

describe('public IP delta invariants', () => {
  for (const name of ['aws-create', 'aws-lifecycle', 'aws-multi-instance', 'aws-replace', 'azure']) {
    it(`${name}: the header totals are the sum of the rows`, () => {
      const delta = computePublicIpDelta(plan(name), { priceBook: book });
      const sum = (pick: (r: (typeof delta.rows)[number]) => number) => Math.round(delta.rows.reduce((s, r) => s + pick(r), 0) * 100) / 100;
      expect(delta.totals.addressDelta).toBe(sum((r) => r.addressDelta));
      expect(delta.totals.monthlyUsdDelta).toBe(sum((r) => r.monthlyUsdDelta));
      expect(delta.totals.yearlyUsdDelta).toBe(sum((r) => r.yearlyUsdDelta));
      expect(delta.totals.estimated).toBe(delta.rows.some((r) => r.estimated));
      for (const r of delta.rows) expect(r.addressDelta).toBe(r.addressesAfter - r.addressesBefore);
    });
  }

  it('a NAT gateway with its EIP counts one address, not two', () => {
    const delta = computePublicIpDelta(plan('aws-create'), { priceBook: book });
    const natRelated = delta.rows.filter((r) => r.address === 'aws_eip.nat' || r.type === 'aws_nat_gateway');
    expect(natRelated.reduce((s, r) => s + r.addressDelta, 0)).toBe(1);
  });

  it('a prefix and an address drawn from it count the block once', () => {
    const delta = computePublicIpDelta(plan('azure'), { priceBook: book });
    const prefixAndDerived = delta.rows.filter((r) => r.address.includes('outbound') || r.address.includes('from_prefix'));
    expect(prefixAndDerived.reduce((s, r) => s + r.addressDelta, 0)).toBe(4);
  });
});

describe('the rule registry', () => {
  it('ignores an unsupported resource type silently', () => {
    const ctx = { ...buildPlanContext({}), change: { address: 'x.y', type: 'x', change: { actions: ['create'], before: null, after: {} } }, side: 'after' as const };
    expect(publicIpCount('google_compute_address', {}, null, ctx)).toBeNull();
  });

  it('takes a contributed rule without touching the engine', () => {
    const registry = defaultRegistry();
    const twoEach: PublicIpRule = () => ({ count: 2, estimated: false, warnings: [], priceKey: 'aws:ipv4' });
    registry.set('aws_s3_bucket', twoEach);
    const delta = computePublicIpDelta(plan('aws-lifecycle'), { priceBook: book, registry });
    expect(row(delta, 'aws_s3_bucket.logs')?.addressDelta).toBe(2);
  });

  it('maps Terraform action lists to one verb', () => {
    expect(planAction(['create'])).toBe('create');
    expect(planAction(['delete', 'create'])).toBe('replace');
    expect(planAction(['create', 'delete'])).toBe('replace');
    expect(planAction(['no-op'])).toBeNull();
    expect(planAction(['read'])).toBeNull();
    expect(planAction(['forget'])).toBeNull();
  });
});
