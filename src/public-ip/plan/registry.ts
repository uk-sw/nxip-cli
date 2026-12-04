// Resource type to rule. A Map, so a new type is one `set` (spec 6.3: easy
// for community and customer contributions) and an unsupported type is
// simply absent, which the delta engine ignores silently.

import type { PlanContext } from './context.js';
import type { PlanResourceChange, PlanValues, PlanWarning } from './types.js';
import { awsRules } from './rules/aws/index.js';
import { azureRules } from './rules/azure/index.js';

/** What a rule is told about the side of the change it is counting. */
export interface RuleContext extends PlanContext {
  /** The resource being counted. */
  change: PlanResourceChange;
  side: 'before' | 'after';
}

export interface PublicIpCount {
  /** Public IPv4 addresses this resource holds on this side of the change. */
  count: number;
  /** True when the count or price rests on a value only known after apply. */
  estimated: boolean;
  /** Only read from the `after` side: a warning about the past is noise. */
  warnings: PlanWarning[];
  /** Looked up in the price book; see pricing/index.ts for the keys. */
  priceKey: string;
  /** Azure location, for a regional price. Null on AWS, which has one rate. */
  region?: string | null;
  /** Short context for a reviewer, e.g. "2 subnets". */
  detail?: string;
}

export type PublicIpRule = (values: PlanValues, unknown: PlanValues | null, ctx: RuleContext) => PublicIpCount;

export type RuleRegistry = Map<string, PublicIpRule>;

/** The built-in rules for AWS and Azure. A fresh Map each call, so a caller adding a rule changes only its own copy. */
export function defaultRegistry(): RuleRegistry {
  return new Map<string, PublicIpRule>([...awsRules, ...azureRules]);
}

/**
 * The spec's `publicIpCount(resourceType, values, unknown, ctx)`. Null for
 * a type with no rule, which is how "ignored silently" is expressed. Values
 * of null (the before side of a create, the after side of a delete) hold
 * nothing.
 */
export function publicIpCount(
  resourceType: string,
  values: PlanValues | null,
  unknown: PlanValues | null,
  ctx: RuleContext,
  registry: RuleRegistry = defaultRegistry()
): PublicIpCount | null {
  const rule = registry.get(resourceType);
  if (!rule) return null;
  if (!values) return { count: 0, estimated: false, warnings: [], priceKey: '' };
  return rule(values, unknown, ctx);
}
