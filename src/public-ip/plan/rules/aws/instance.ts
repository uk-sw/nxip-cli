import { PRICE_KEYS } from '../../../pricing/index.js';
import type { PublicIpRule, RuleContext } from '../../registry.js';
import type { PlanValues } from '../../types.js';
import { get, isFalse, isTrue, isUnknown, str } from '../../values.js';

const SUBNET_TYPES = ['aws_subnet', 'aws_default_subnet'];

/**
 * aws_instance: one address if it asks for one. If it says nothing (the
 * attribute is unset, so unknown in the plan), the subnet decides: a subnet
 * with map_public_ip_on_launch gives every instance an address, which is
 * exactly the silent cost the spec is about. That is only knowable when the
 * subnet is in the plan too, and then it is marked estimated, because the
 * address is assigned at launch rather than declared.
 *
 * An explicit `associate_public_ip_address = false` wins over the subnet,
 * as it does in EC2.
 */
export const awsInstance: PublicIpRule = (values, unknown, ctx) => {
  const associate = get(values, 'associate_public_ip_address');
  const base = { warnings: [], priceKey: PRICE_KEYS.awsIpv4 };
  if (isTrue(associate)) return { ...base, count: 1, estimated: false };
  if (isFalse(associate) && !isUnknown(unknown, 'associate_public_ip_address')) return { ...base, count: 0, estimated: false };

  // State records the address an instance actually has, so the before side
  // of a delete or replace is exact even where the config never said.
  if (ctx.side === 'before') return { ...base, count: str(get(values, 'public_ip')) ? 1 : 0, estimated: false };

  return subnetAutoAssigns(values, unknown, ctx)
    ? { ...base, count: 1, estimated: true, detail: 'subnet auto-assigns' }
    : { ...base, count: 0, estimated: false };
};

function subnetAutoAssigns(values: PlanValues, unknown: PlanValues | null, ctx: RuleContext): boolean {
  // An unknown subnet id is a subnet created in this plan: follow the
  // configuration's reference to it. A known one may be an existing subnet
  // this plan also changes (or lists as a no-op): match it by id.
  const subnetId = str(get(values, 'subnet_id'));
  const subnets = isUnknown(unknown, 'subnet_id') || !subnetId
    ? ctx.referencedResources(ctx.change.address, 'subnet_id').filter((s) => SUBNET_TYPES.includes(s.type))
    : ctx.findByAttribute(SUBNET_TYPES, 'id', subnetId);
  return subnets.some((subnet) => isTrue(subnet.change.after?.map_public_ip_on_launch));
}
