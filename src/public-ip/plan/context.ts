// Lets one resource's rule look at another planned resource. The case that
// needs it (spec 6.2): an aws_instance whose public IP depends on a subnet
// created in the same plan, where the subnet id is unknown until apply and
// the only link between the two is the reference in the configuration.

import type { ConfigExpression, ConfigModule, ConfigResource, PlanResourceChange, PlanValues, TerraformPlanJson } from './types.js';

export interface PlanContext {
  /** Every resource change in the plan, no-ops included, by full address. */
  readonly resources: ReadonlyMap<string, PlanResourceChange>;
  /** The configuration expression for one attribute of a resource, if the plan carries it. */
  expression(address: string, attribute: string): ConfigExpression | undefined;
  /**
   * The planned resources an attribute refers to, resolved within the
   * referring resource's own module instance. `aws_subnet.app` from inside
   * `module.net[0]` finds `module.net[0].aws_subnet.app`, never
   * `module.net[1]`'s. An indexed reference (`aws_subnet.p[0]`) finds that
   * instance only; an unindexed one to a counted resource finds them all.
   */
  referencedResources(address: string, attribute: string): PlanResourceChange[];
  /** Planned resources of a type whose `after.<attribute>` equals a known value. */
  findByAttribute(type: string | string[], attribute: string, value: unknown): PlanResourceChange[];
}

/** `module.a[0].module.b["x"].aws_eip.c[1]` to `module.a.module.b.aws_eip.c`: how configuration names it. */
export function configAddress(address: string): string {
  return address.replace(/\[[^\]]*\]/g, '');
}

function collectConfig(module: ConfigModule | undefined, prefix: string, into: Map<string, ConfigResource>): void {
  if (!module) return;
  for (const resource of module.resources ?? []) {
    into.set(`${prefix}${resource.address}`, resource);
  }
  for (const [name, call] of Object.entries(module.module_calls ?? {})) {
    collectConfig(call.module, `${prefix}module.${name}.`, into);
  }
}

function isExpression(value: unknown): value is ConfigExpression {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reference roots that are not resources in this module. */
const NOT_RESOURCES = ['var', 'local', 'module', 'data', 'each', 'count', 'path', 'terraform', 'self'];

/** `[0]` and `["a"]` to `0` and `a`, so an index in a reference and in an address compare equal. */
function indexKey(bracketed: string): string {
  const inner = bracketed.slice(1, -1);
  try {
    return String(JSON.parse(inner));
  } catch {
    return inner;
  }
}

export function buildPlanContext(plan: TerraformPlanJson): PlanContext {
  const resources = new Map<string, PlanResourceChange>();
  for (const change of plan.resource_changes ?? []) {
    if (change.mode === 'data') continue;
    resources.set(change.address, change);
  }

  const config = new Map<string, ConfigResource>();
  collectConfig(plan.configuration?.root_module, '', config);

  const expression = (address: string, attribute: string): ConfigExpression | undefined => {
    const candidate = config.get(configAddress(address))?.expressions?.[attribute];
    return isExpression(candidate) ? candidate : undefined;
  };

  return {
    resources,
    expression,
    referencedResources(address, attribute) {
      const change = resources.get(address);
      const refs = expression(address, attribute)?.references ?? [];
      // A reference in configuration is relative to its module, and at plan
      // time it means the module *instance* the referring resource is in:
      // `aws_subnet.this` inside module.tier["private"] is that instance's
      // subnet, never module.tier["public"]'s. So candidates must share the
      // referring resource's full module address, keys and all.
      const moduleAddress = change?.module_address ?? '';

      // Terraform lists `aws_subnet.p[0].id`, `aws_subnet.p[0]` and a bare
      // `aws_subnet.p` for one indexed reference. Where any reference to a
      // resource carries an index, only those indexes are meant; the bare
      // form widens to every instance only when nothing narrower is given.
      const wanted = new Map<string, Set<string>>();
      for (const ref of refs) {
        // `var.x`, `local.x` and `module.x.output` lead out of what the plan
        // can resolve, so they are skipped.
        const match = /^([a-z][a-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_-]*)(\[[^\]]+\])?/.exec(ref);
        if (!match || NOT_RESOURCES.includes(match[1] ?? '')) continue;
        const key = `${match[1]}.${match[2]}`;
        const indexes = wanted.get(key) ?? new Set<string>();
        if (match[3]) indexes.add(indexKey(match[3]));
        wanted.set(key, indexes);
      }

      const found: PlanResourceChange[] = [];
      for (const candidate of resources.values()) {
        if ((candidate.module_address ?? '') !== moduleAddress) continue;
        const local = moduleAddress ? candidate.address.slice(moduleAddress.length + 1) : candidate.address;
        const instance = /^([^[]+)(\[[^\]]+\])?$/.exec(local);
        const indexes = instance?.[1] ? wanted.get(instance[1]) : undefined;
        if (!indexes) continue;
        if (indexes.size > 0 && !(instance?.[2] && indexes.has(indexKey(instance[2])))) continue;
        found.push(candidate);
      }
      return found;
    },
    findByAttribute(type, attribute, value) {
      const types = Array.isArray(type) ? type : [type];
      return [...resources.values()].filter(
        (change) => types.includes(change.type) && value !== undefined && value !== null && (change.change.after as PlanValues | null)?.[attribute] === value
      );
    },
  };
}
