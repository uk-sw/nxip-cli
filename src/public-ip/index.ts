// The `nxip-cli/public-ip` package subpath (spec A.2.3): the Terraform plan
// rules, the delta engine and the pricing, for the PR Action to depend on
// rather than copy. Only modules with no network and no cloud SDK are
// exported from here (spec 7); the discovery and the live price fetch stay
// inside the CLI. __tests__/public-ip-subpath.test.ts walks this file's
// imports and fails if one of them leads to either.

export { computePublicIpDelta, planAction, type ComputeDeltaOptions } from './plan/delta.js';
export { defaultRegistry, publicIpCount, type PublicIpCount, type PublicIpRule, type RuleContext, type RuleRegistry } from './plan/registry.js';
export { buildPlanContext, configAddress, type PlanContext } from './plan/context.js';
export { ASSUMED_LB_SUBNETS } from './plan/rules/aws/lb.js';
export type {
  ConfigExpression,
  ConfigModule,
  ConfigResource,
  PlanAction,
  PlanResourceChange,
  PlanValues,
  PlanWarning,
  PlanWarningCode,
  PublicIpChangeRow,
  PublicIpDelta,
  TerraformPlanJson,
} from './plan/types.js';

export {
  AWS_PUBLIC_IPV4_PRICE,
  AZURE_RETAIL_FILTER,
  AZURE_RETAIL_PRICES_URL,
  BUNDLED_AZURE_PRICES,
  HOURS_PER_MONTH,
  HOURS_PER_YEAR,
  PRICE_KEYS,
  PricingOverrideError,
  USD,
  azurePrefixPriceKey,
  azurePublicIpPriceKey,
  buildAzurePriceTable,
  createPriceBook,
  formatMoney,
  monthlyUsd,
  normaliseAzureRegion,
  parsePricingOverride,
  resolveCurrency,
  resolvePrice,
  roundUsd,
  yearlyUsd,
  type AzurePriceTable,
  type AzureRetailItem,
  type DisplayCurrency,
  type PriceBook,
  type PricingOverride,
  type PublicIpPrice,
  type ResolvedPrice,
} from './pricing/index.js';

export type { PublicIpCloud, PublicIpFinding, PublicIpPrefixRecord, PublicIpRecord, PublicIpSection, PublicIpStatus } from './types.js';
