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
   * The planned resources an attribute refers to, resolved relative to the
   * referring resource's module. `aws_subnet.app` from inside
   * `module.net[0]` finds `module.net[0].aws_subnet.app` and, if the subnet
   * has count or for_each, every instance of it.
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

/** The module part of a full address: everything before the resource's own `type.name`. */
function modulePrefix(change: PlanResourceChange): string {
  return change.module_address ? `${change.module_address}.` : '';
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
      const prefix = change ? modulePrefix(change) : '';
      const found = new Map<string, PlanResourceChange>();
      for (const ref of refs) {
        // A reference reads `aws_subnet.app.id` or `aws_subnet.app`, possibly
        // indexed. `var.x`, `local.x` and `module.x.output` lead out of what
        // the plan can resolve, so they are skipped.
        const match = /^([a-z][a-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_-]*)/.exec(ref);
        if (!match || ['var', 'local', 'module', 'data', 'each', 'count', 'path', 'terraform', 'self'].includes(match[1] ?? '')) continue;
        const target = configAddress(`${prefix}${match[1]}.${match[2]}`);
        for (const [candidateAddress, candidate] of resources) {
          if (configAddress(candidateAddress) === target && candidate.type === match[1]) found.set(candidateAddress, candidate);
        }
      }
      return [...found.values()];
    },
    findByAttribute(type, attribute, value) {
      const types = Array.isArray(type) ? type : [type];
      return [...resources.values()].filter(
        (change) => types.includes(change.type) && value !== undefined && value !== null && (change.change.after as PlanValues | null)?.[attribute] === value
      );
    },
  };
}
