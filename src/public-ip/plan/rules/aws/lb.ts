import { PRICE_KEYS } from '../../../pricing/index.js';
import type { PublicIpRule, RuleContext } from '../../registry.js';
import { get, isTrue, isUnknown, list, objects, str } from '../../values.js';

/** What an internet-facing load balancer is assumed to span when its subnets are unknown (spec 6.3). */
export const ASSUMED_LB_SUBNETS = 2;

/**
 * aws_lb: an internet-facing ALB or NLB holds one public address per subnet
 * it is placed in. A `subnet_mapping` that names an `allocation_id` uses an
 * Elastic IP, which its own aws_eip already counted, so only mappings
 * without one add an address. A gateway load balancer, or an internal one,
 * has none.
 *
 * `internal` is computed, so it is unknown in a plan whenever the config
 * leaves it out, and left out means internet-facing. Only an `internal`
 * that the config does set, to something unknown, makes the count a guess.
 */
export const awsLb: PublicIpRule = (values, unknown, ctx) => {
  const base = { warnings: [], priceKey: PRICE_KEYS.awsIpv4 };
  const type = str(get(values, 'load_balancer_type')) ?? 'application';
  if (type !== 'application' && type !== 'network') return { ...base, count: 0, estimated: false };
  if (isTrue(get(values, 'internal'))) return { ...base, count: 0, estimated: false };
  const internalGuessed = ctx.side === 'after' && isUnknown(unknown, 'internal') && ctx.expression(ctx.change.address, 'internal') !== undefined;

  const mappings = objects(get(values, 'subnet_mapping'));
  if (mappings.length > 0) {
    const unknownMappings = list(unknown?.subnet_mapping);
    // Providers write "" for an unset allocation_id in state; an id that is
    // unknown (an aws_eip created in the same plan) is still an EIP.
    const withoutEip = mappings.filter((mapping, i) => {
      const marker = unknownMappings[i];
      const allocationUnknown = typeof marker === 'object' && marker !== null && (marker as Record<string, unknown>).allocation_id === true;
      return !str(mapping.allocation_id) && !allocationUnknown;
    }).length;
    return { ...base, count: withoutEip, estimated: internalGuessed, detail: plural(mappings.length, 'subnet mapping') };
  }

  const subnets = list(get(values, 'subnets'));
  if (subnets.length > 0) {
    return { ...base, count: subnets.length, estimated: internalGuessed, detail: plural(subnets.length, 'subnet') };
  }
  if (isUnknown(unknown, 'subnets')) {
    // Terraform marks a whole set unknown when any element is, so
    // `subnets = [aws_subnet.a.id, aws_subnet.b.id]` with both subnets new
    // arrives with no length at all. The configuration still names them:
    // when every reference is to a subnet in this plan, count those. It is
    // still marked estimated, since the list is only fixed at apply.
    const referenced = subnetsFromConfig(ctx);
    if (referenced !== null) {
      return { ...base, count: referenced, estimated: true, detail: plural(referenced, 'subnet') };
    }
    // From a data source, a variable or a module output: the spec's
    // assumption, said as one.
    return { ...base, count: ASSUMED_LB_SUBNETS, estimated: true, detail: `${ASSUMED_LB_SUBNETS} subnets assumed` };
  }
  return { ...base, count: 0, estimated: internalGuessed };
};

/**
 * How many planned subnets the `subnets` expression names, or null when any
 * reference leads somewhere the plan cannot count (a data source, a
 * variable, a module output, a subnet outside the plan).
 */
function subnetsFromConfig(ctx: RuleContext): number | null {
  const refs = ctx.expression(ctx.change.address, 'subnets')?.references ?? [];
  if (refs.length === 0) return null;
  // References come in pairs, `aws_subnet.a.id` and `aws_subnet.a`; anything
  // not of a subnet type means the list holds something uncountable here.
  if (refs.some((ref) => !/^aws_(default_)?subnet\./.test(ref))) return null;
  const found = ctx.referencedResources(ctx.change.address, 'subnets');
  return found.length > 0 ? found.length : null;
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}
