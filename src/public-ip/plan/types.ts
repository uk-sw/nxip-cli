// The slice of `terraform show -json` the public IP rules read, and what
// the delta engine hands back. Only the fields used are typed; the plan
// format carries far more, and a field Terraform adds later must not break
// parsing here.

/** A plan's attribute values: whatever the provider schema says, so unknown-shaped. */
export type PlanValues = Record<string, unknown>;

export interface PlanResourceChange {
  /** Full address, e.g. `module.net[0].aws_eip.nat["a"]`. */
  address: string;
  /** `module.net[0]` for a resource inside a module; absent at the root. */
  module_address?: string;
  mode?: 'managed' | 'data';
  type: string;
  name?: string;
  change: {
    actions: string[];
    before: PlanValues | null;
    after: PlanValues | null;
    /** Mirrors `after`, with `true` wherever a value is only known after apply. */
    after_unknown?: PlanValues | null;
  };
}

/** A configuration expression: a literal, or references to other objects. */
export interface ConfigExpression {
  constant_value?: unknown;
  references?: string[];
}

export interface ConfigResource {
  /** Relative to its module, e.g. `aws_instance.app`. */
  address: string;
  type?: string;
  name?: string;
  mode?: string;
  expressions?: Record<string, ConfigExpression | unknown>;
}

export interface ConfigModule {
  resources?: ConfigResource[];
  module_calls?: Record<string, { module?: ConfigModule }>;
}

export interface TerraformPlanJson {
  format_version?: string;
  resource_changes?: PlanResourceChange[];
  configuration?: { root_module?: ConfigModule };
}

export type PlanWarningCode = 'auto_assign_public_ip' | 'per_instance_public_ip';

export interface PlanWarning {
  code: PlanWarningCode;
  /** The resource that caused it. */
  address: string;
  message: string;
}

export type PlanAction = 'create' | 'delete' | 'update' | 'replace';

/** One resource's contribution to the public IP delta. */
export interface PublicIpChangeRow {
  address: string;
  type: string;
  action: PlanAction;
  addressesBefore: number;
  addressesAfter: number;
  /** addressesAfter minus addressesBefore. */
  addressDelta: number;
  /** Rounded to the cent; the totals are the sum of these, so they always agree. */
  monthlyUsdDelta: number;
  yearlyUsdDelta: number;
  /** True when a count or price depended on a value only known after apply. */
  estimated: boolean;
  /** The price key of the side that has addresses (after, unless deleted). */
  priceKey: string;
  /** Short context for a reviewer, e.g. "2 subnets" or "from prefix". */
  detail?: string;
}

export interface PublicIpDelta {
  rows: PublicIpChangeRow[];
  warnings: PlanWarning[];
  totals: {
    addressDelta: number;
    monthlyUsdDelta: number;
    yearlyUsdDelta: number;
    /** True if any row is estimated. */
    estimated: boolean;
  };
  /** Where the prices came from, for the footnote every rendering carries. */
  pricing: {
    source: 'bundled' | 'live' | 'override';
    awsUsdPerIpHour: number;
    awsCheckedAt: string;
    azureGeneratedAt: string;
  };
}
