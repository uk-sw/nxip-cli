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
  if (ctx.side === 'before') return { ...base, count: holdsAddressInState(values) ? 1 : 0, estimated: false };

  const fromSubnet = subnetAutoAssigns(values, unknown, ctx);
  if (fromSubnet !== null) {
    return fromSubnet ? { ...base, count: 1, estimated: true, detail: 'subnet auto-assigns' } : { ...base, count: 0, estimated: false };
  }

  // A replace whose new instance leaves the choice to a subnet the plan does
  // not contain. The provider drops the attribute from `after` and marks it
  // unknown even when the old instance had an address, so reading that as 0
  // would report the replace as removing one (-1, -$43.80/yr) and let a "no
  // new public IPs" gate pass a plan that adds one elsewhere. Nothing about
  // the subnet changes in this plan, so the new instance is taken to get
  // what the old one had: the replace nets 0 (spec 6.2), marked estimated.
  if (isReplace(ctx) && isUnknown(unknown, 'associate_public_ip_address')) {
    const carried = holdsAddressInState(ctx.change.change.before) ? 1 : 0;
    return { ...base, count: carried, estimated: carried > 0 };
  }
  return { ...base, count: 0, estimated: false };
};

function holdsAddressInState(values: PlanValues | null): boolean {
  return Boolean(str(get(values, 'public_ip'))) || isTrue(get(values, 'associate_public_ip_address'));
}

function isReplace(ctx: RuleContext): boolean {
  const actions = ctx.change.change.actions;
  return actions.includes('delete') && actions.includes('create');
}

/**
 * Whether the instance's subnet hands out public addresses: true or false
 * when the subnet is in the plan, null when it is not, so the caller can
 * tell "this subnet does not" from "this plan cannot see the subnet".
 */
function subnetAutoAssigns(values: PlanValues, unknown: PlanValues | null, ctx: RuleContext): boolean | null {
  // An unknown subnet id is a subnet created in this plan: follow the
  // configuration's reference to it. A known one may be an existing subnet
  // this plan also changes (or lists as a no-op): match it by id.
  const subnetId = str(get(values, 'subnet_id'));
  const subnets = isUnknown(unknown, 'subnet_id') || !subnetId
    ? ctx.referencedResources(ctx.change.address, 'subnet_id').filter((s) => SUBNET_TYPES.includes(s.type))
    : ctx.findByAttribute(SUBNET_TYPES, 'id', subnetId);
  if (subnets.length === 0) return null;
  return subnets.some((subnet) => isTrue(subnet.change.after?.map_public_ip_on_launch));
}
