// The delta engine (spec 6.2): for each planned resource with a rule, count
// its public IPv4 addresses before and after, and cost the difference.
// Create, delete, update and replace are all the same subtraction, because
// a create's before and a delete's after are null and hold nothing.
//
// Pure: the plan is data in, the delta is data out. The PR Action renders
// the comment from what this returns, and the CLI can too.

import { buildPlanContext } from './context.js';
import { defaultRegistry, publicIpCount, type PublicIpCount, type RuleRegistry } from './registry.js';
import type { PlanAction, PlanWarning, PublicIpChangeRow, PublicIpDelta, TerraformPlanJson } from './types.js';
import { createPriceBook, HOURS_PER_MONTH, HOURS_PER_YEAR, resolvePrice, roundUsd, type PriceBook } from '../pricing/index.js';

export interface ComputeDeltaOptions {
  priceBook?: PriceBook;
  registry?: RuleRegistry;
}

/**
 * Terraform's action list to one of four verbs. no-op and read change
 * nothing; `forget` (a `removed` block) drops a resource from state while
 * leaving it running, so its addresses are still billed: also nothing to
 * report. A replace is either ordering of delete and create.
 */
export function planAction(actions: string[]): PlanAction | null {
  if (actions.includes('delete') && actions.includes('create')) return 'replace';
  if (actions.length === 1) {
    const [only] = actions;
    if (only === 'create' || only === 'delete' || only === 'update') return only;
  }
  return null;
}

export function computePublicIpDelta(plan: TerraformPlanJson, options: ComputeDeltaOptions = {}): PublicIpDelta {
  const book = options.priceBook ?? createPriceBook();
  const registry = options.registry ?? defaultRegistry();
  const ctx = buildPlanContext(plan);

  const rows: PublicIpChangeRow[] = [];
  const warnings: PlanWarning[] = [];
  const warned = new Set<string>();

  for (const change of plan.resource_changes ?? []) {
    if (change.mode === 'data') continue;
    const action = planAction(change.change.actions);
    if (!action || !registry.has(change.type)) continue;

    const before = publicIpCount(change.type, change.change.before, null, { ...ctx, change, side: 'before' }, registry);
    const after = publicIpCount(change.type, change.change.after, change.change.after_unknown ?? null, { ...ctx, change, side: 'after' }, registry);
    if (!before || !after) continue;

    for (const warning of after.warnings) {
      const id = `${warning.code}\u0000${warning.address}`;
      if (warned.has(id)) continue;
      warned.add(id);
      warnings.push(warning);
    }

    const hourlyBefore = hourlyCost(book, before);
    const hourlyAfter = hourlyCost(book, after);
    const row: PublicIpChangeRow = {
      address: change.address,
      type: change.type,
      action,
      addressesBefore: before.count,
      addressesAfter: after.count,
      addressDelta: after.count - before.count,
      monthlyUsdDelta: roundUsd((hourlyAfter.usd - hourlyBefore.usd) * HOURS_PER_MONTH),
      yearlyUsdDelta: roundUsd((hourlyAfter.usd - hourlyBefore.usd) * HOURS_PER_YEAR),
      estimated: before.estimated || after.estimated || (after.count > 0 && hourlyAfter.estimated) || (before.count > 0 && hourlyBefore.estimated),
      priceKey: (after.count > 0 ? after : before).priceKey || after.priceKey || before.priceKey,
      ...((after.detail ?? before.detail) ? { detail: after.detail ?? before.detail } : {}),
    };

    // A row earns its place if it changes the count or the cost. A replace
    // of something that holds addresses is shown even at zero: the address
    // itself changes (a replaced EIP is a new IP), which a reviewer wants to
    // see, and the example comment in the spec lists one.
    const holdsAddresses = row.addressesBefore > 0 || row.addressesAfter > 0;
    if (row.addressDelta !== 0 || row.yearlyUsdDelta !== 0 || (action === 'replace' && holdsAddresses)) rows.push(row);
  }

  // Totals are the sum of the rows as shown, already rounded, so the header
  // and the table can never disagree by a rounding cent (spec 6.4: "Net row
  // arithmetic must match the header").
  const totals = {
    addressDelta: rows.reduce((sum, r) => sum + r.addressDelta, 0),
    monthlyUsdDelta: roundUsd(rows.reduce((sum, r) => sum + r.monthlyUsdDelta, 0)),
    yearlyUsdDelta: roundUsd(rows.reduce((sum, r) => sum + r.yearlyUsdDelta, 0)),
    estimated: rows.some((r) => r.estimated),
  };

  return {
    rows,
    warnings,
    totals,
    pricing: { source: book.source, awsUsdPerIpHour: book.aws.usdPerIpHour, awsCheckedAt: book.aws.checkedAt, azureGeneratedAt: book.generatedAt },
  };
}

function hourlyCost(book: PriceBook, side: PublicIpCount): { usd: number; estimated: boolean } {
  if (side.count === 0 || !side.priceKey) return { usd: 0, estimated: false };
  const price = resolvePrice(book, side.priceKey, side.region);
  return { usd: price.usdPerIpHour * side.count, estimated: price.estimated };
}
