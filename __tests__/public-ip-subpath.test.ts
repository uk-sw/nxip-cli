import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import * as subpath from '../src/public-ip/index.js';

// Spec section 7: the plan rules and pricing that `nxip-cli/public-ip`
// exports have no network or cloud dependencies, so the PR Action can
// import them without pulling in a cloud SDK or a fetch. This walks every
// module reachable from the subpath's entry, through runtime imports, and
// fails on the first one that reaches the network or a cloud SDK.

const SRC = resolve(__dirname, '..', 'src');
const FORBIDDEN = [/^@aws-sdk\//, /^@azure\//, /^node:(http|https|net|tls|child_process)$/, /\/http\.js$/, /\/live\.js$/, /\/discovery\//, /^\.\.?\/(\.\.\/)*(aws|azure|client|ssh|cisco)\.js$/];

function runtimeImports(file: string): string[] {
  const source = readFileSync(file, 'utf-8');
  const specs: string[] = [];
  // `import type` and `export type` are erased at compile time, so they
  // cannot pull anything in at runtime.
  for (const match of source.matchAll(/^\s*(?:import|export)\s+(?!type\b)[^'"]*?from\s+['"]([^'"]+)['"]/gm)) specs.push(match[1] as string);
  for (const match of source.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.push(match[1] as string);
  return specs;
}

function walk(entry: string): { reached: string[]; offending: string[] } {
  const seen = new Set<string>();
  const offending: string[] = [];
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const spec of runtimeImports(file)) {
      if (FORBIDDEN.some((pattern) => pattern.test(spec))) offending.push(`${file.slice(SRC.length + 1)} imports ${spec}`);
      if (spec.startsWith('.')) queue.push(join(dirname(file), spec.replace(/\.js$/, '.ts')));
    }
  }
  return { reached: [...seen], offending };
}

describe('the nxip-cli/public-ip subpath', () => {
  it('reaches no network and no cloud SDK', () => {
    const { reached, offending } = walk(join(SRC, 'public-ip', 'index.ts'));
    expect(reached.length).toBeGreaterThan(5);
    expect(offending).toEqual([]);
  });

  it('the walker does catch a forbidden import (so the test above can fail)', () => {
    const { offending } = walk(join(SRC, 'public-ip', 'discovery', 'aws.ts'));
    expect(offending.length).toBeGreaterThan(0);
  });

  it('exports what the PR Action consumes', () => {
    for (const name of ['computePublicIpDelta', 'defaultRegistry', 'publicIpCount', 'buildPlanContext', 'createPriceBook', 'resolvePrice', 'parsePricingOverride', 'monthlyUsd', 'yearlyUsd', 'formatMoney', 'AWS_PUBLIC_IPV4_PRICE', 'BUNDLED_AZURE_PRICES']) {
      expect(subpath, name).toHaveProperty(name);
    }
  });
});
