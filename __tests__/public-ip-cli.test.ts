import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PublicIpDiscovery } from '../src/public-ip/discovery/types.js';
import { runPublicIpScan } from '../src/public-ip/cli.js';

// index.ts runs main() on import, so each test sets argv, imports it fresh
// and waits, the way exit-codes.test.ts does. The cloud reads are replaced:
// the VPC scan (src/aws.ts) and the public IP discovery are both mocked,
// so these test the command wiring, the exit codes and what goes where.

const state = vi.hoisted(() => ({
  publicIps: null as unknown as PublicIpDiscovery,
  publicIpCalls: 0,
  publicIpError: null as Error | null,
  networks: [] as { id: string; name: string | null; region: string; cidrs: string[] }[],
}));

vi.mock('../src/public-ip/discovery/aws.js', () => ({
  discoverAwsPublicIps: vi.fn(async () => {
    state.publicIpCalls++;
    if (state.publicIpError) throw state.publicIpError;
    return state.publicIps;
  }),
}));

// DNS is read by default beside the addresses; these tests are about the
// address side, so it reads as an account with no zones. Mocked, never the
// real SDK: no test may reach a real AWS or Azure account.
vi.mock('../src/public-ip/dns/route53.js', () => ({
  discoverRoute53Records: vi.fn(async () => ({ records: [], scopes: [{ provider: 'route53', scope: '111122223333', problem: null }], warnings: [] })),
}));
vi.mock('../src/public-ip/dns/azure-dns.js', () => ({
  discoverAzureDnsRecords: vi.fn(async () => ({ records: [], scopes: [], warnings: [] })),
}));

vi.mock('../src/aws.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/aws.js')>()),
  discoverAws: vi.fn(async () => ({ provider: 'aws', account: '111122223333', regions: ['eu-west-2'], networks: state.networks, subnets: [] })),
}));

const base = { vpcOrVnet: null, subnet: null, byoip: false, tags: {}, attachedTo: null, scope: '111122223333', region: 'eu-west-2', cloud: 'aws' } as const;
const IDLE: PublicIpDiscovery = {
  records: [
    { ...base, publicIp: '18.130.0.1', kind: 'eip', resourceId: 'eipalloc-idle', status: 'idle', priceKey: 'aws:ipv4' },
    { ...base, publicIp: '18.130.0.2', kind: 'auto_assigned', resourceId: 'eni-1', status: 'in_use', priceKey: 'aws:ipv4' },
  ],
  prefixes: [],
  autoAssignSubnets: [],
  warnings: [],
};
const NONE_IDLE: PublicIpDiscovery = { ...IDLE, records: IDLE.records.filter((r) => r.status !== 'idle') };

describe('public IP commands', () => {
  const originalArgv = process.argv;
  const originalCwd = process.cwd();
  let stdout = '';
  let stderr = '';

  beforeEach(() => {
    state.publicIps = IDLE;
    state.publicIpCalls = 0;
    state.publicIpError = null;
    state.networks = [{ id: 'vpc-1', name: 'prod', region: 'eu-west-2', cidrs: ['10.0.0.0/16'] }];
    stdout = '';
    stderr = '';
    // Run somewhere with no nxip.pricing.yaml unless a test writes one.
    process.chdir(mkdtempSync(join(tmpdir(), 'nxip-public-ip-cli-')));
  });

  afterEach(() => {
    process.argv = originalArgv;
    process.chdir(originalCwd);
    process.exitCode = undefined;
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function run(args: string[]): Promise<number> {
    process.argv = ['node', 'nxip', ...args];
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void (stdout += `${a.join(' ')}\n`));
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void (stderr += `${a.join(' ')}\n`));
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => ((stdout += String(chunk)), true));
    await import('../src/index.js');
    await new Promise((resolve) => setTimeout(resolve, 50));
    return Number(process.exitCode ?? 0);
  }

  it('public-ips prints the summary and exits 0', async () => {
    expect(await run(['public-ips', 'aws'])).toBe(0);
    expect(stdout).toContain('Public IPv4 addresses');
    expect(stdout).toContain('Full report: npx nxip-cli public-ips aws --format markdown --output public-ips.md');
  });

  it('public-ips --format json writes the section, in USD', async () => {
    expect(await run(['public-ips', 'aws', '--format', 'json'])).toBe(0);
    const section = JSON.parse(stdout);
    expect(section.summary).toMatchObject({ totalAddresses: 2, totalMonthlyUsd: 7.3, idleAddresses: 1 });
    expect(section.pricing.source).toBe('bundled');
  });

  it('public-ips --format markdown -o writes the report to the file', async () => {
    const file = join(process.cwd(), 'public-ips.md');
    expect(await run(['public-ips', 'aws', '--format', 'markdown', '-o', file])).toBe(0);
    expect(readFileSync(file, 'utf-8')).toMatch(/^# Public IPv4 addresses/);
    expect(stdout).toContain(`Wrote ${file}.`);
  });

  it('--fail-on-idle exits 2 when an address is idle', async () => {
    expect(await run(['public-ips', 'aws', '--fail-on-idle'])).toBe(2);
    expect(stderr).toContain('1 idle public IP address found (--fail-on-idle).');
  });

  it('--fail-on-idle exits 0 when none is', async () => {
    state.publicIps = NONE_IDLE;
    expect(await run(['public-ips', 'aws', '--fail-on-idle'])).toBe(0);
  });

  it('without --fail-on-idle, idle addresses are a finding, not a failure', async () => {
    expect(await run(['public-ips', 'aws'])).toBe(0);
  });

  it('refuses an unknown format and an unsupported provider with exit 1', async () => {
    expect(await run(['public-ips', 'aws', '--format', 'csv'])).toBe(1);
    expect(stderr).toContain('--format must be one of table, json, markdown');
    vi.resetModules();
    process.exitCode = undefined;
    expect(await run(['public-ips', 'cisco'])).toBe(1);
    expect(stderr).toContain('Unknown provider "cisco". Supported: aws, azure.');
  });

  it('--currency with no rate fails before any cloud is read', async () => {
    expect(await run(['public-ips', 'aws', '--currency', 'GBP'])).toBe(1);
    expect(stderr).toContain('--currency GBP needs a rate');
    expect(state.publicIpCalls).toBe(0);
  });

  it('reads nxip.pricing.yaml from the working directory', async () => {
    writeFileSync(join(process.cwd(), 'nxip.pricing.yaml'), 'prices:\n  aws:ipv4: 0.004\nfxRates:\n  GBP: 0.8\n');
    expect(await run(['public-ips', 'aws', '--format', 'json'])).toBe(0);
    const section = JSON.parse(stdout);
    expect(section.pricing.source).toBe('override');
    expect(section.summary.totalMonthlyUsd).toBe(5.84);
  });

  it('displays a currency from the file\'s rate, in the table only', async () => {
    writeFileSync(join(process.cwd(), 'nxip.pricing.yaml'), 'fxRates:\n  GBP: 0.8\n');
    expect(await run(['public-ips', 'aws', '--currency', 'GBP'])).toBe(0);
    expect(stdout).toContain('GBP 5.84/mo');
  });

  it('a discovery failure in public-ips is exit 1 with the reason', async () => {
    state.publicIpError = new Error('boom');
    expect(await run(['public-ips', 'aws'])).toBe(1);
    expect(stderr).toContain('public-ips failed: boom');
  });

  it('scan includes the public IP summary after the collision report', async () => {
    expect(await run(['scan', 'aws'])).toBe(0);
    const collisions = stdout.indexOf('vpc-1');
    const publicIps = stdout.indexOf('Public IPv4 addresses');
    expect(collisions).toBeGreaterThanOrEqual(0);
    expect(publicIps).toBeGreaterThan(collisions);
  });

  it('scan --json carries the section as publicIps beside the existing report', async () => {
    expect(await run(['scan', 'aws', '--json'])).toBe(0);
    const report = JSON.parse(stdout);
    expect(report.totals).toBeDefined();
    expect(report.publicIps.summary.totalAddresses).toBe(2);
  });

  it('scan --no-public-ips reads no public IPs and prints exactly the old report', async () => {
    expect(await run(['scan', 'aws', '--no-public-ips'])).toBe(0);
    expect(state.publicIpCalls).toBe(0);
    expect(stdout).not.toContain('Public IPv4 addresses');
  });

  it('scan --emit-manifest leaves public IPs out of the manifest and does not read them', async () => {
    expect(await run(['scan', 'aws', '--emit-manifest'])).toBe(0);
    expect(state.publicIpCalls).toBe(0);
    expect(stdout).not.toMatch(/publicIp|public_ip|Public IPv4/);
  });

  it('scan --redact leaves the public IP summary out, and says so', async () => {
    expect(await run(['scan', 'aws', '--redact'])).toBe(0);
    expect(state.publicIpCalls).toBe(0);
    expect(stderr).toContain('public IP summary is left out under --redact');
  });

  it('a public IP failure during scan skips the summary without failing the scan', async () => {
    state.publicIpError = new Error('Access denied.');
    expect(await run(['scan', 'aws'])).toBe(0);
    expect(stderr).toContain('Public IP summary skipped: Access denied.');
    expect(stdout).toContain('vpc-1');
  });

  it('scan with a malformed nxip.pricing.yaml still scans, and skips only the public IP summary', async () => {
    writeFileSync(join(process.cwd(), 'nxip.pricing.yaml'), 'prices:\n  not-a-key: 1\n');
    expect(await run(['scan', 'aws'])).toBe(0);
    expect(stdout).toContain('vpc-1');
    expect(stdout).not.toContain('Public IPv4 addresses');
    expect(state.publicIpCalls).toBe(0);
    expect(stderr).toContain('Public IP summary skipped: Invalid nxip.pricing.yaml');
  });

  it('scan with a --currency that has no rate still scans, and skips only the public IP summary', async () => {
    expect(await run(['scan', 'aws', '--currency', 'GBP'])).toBe(0);
    expect(stdout).toContain('vpc-1');
    expect(stderr).toContain('Public IP summary skipped: --currency GBP needs a rate');
  });

  it('scan --fail-on-idle exits 2', async () => {
    expect(await run(['scan', 'aws', '--fail-on-idle'])).toBe(2);
  });

  it('scan: a real overlap with --fail-on-overlap keeps exit 1 even when addresses are idle', async () => {
    state.networks = [
      { id: 'vpc-1', name: 'a', region: 'eu-west-2', cidrs: ['10.0.0.0/16'] },
      { id: 'vpc-2', name: 'b', region: 'eu-west-2', cidrs: ['10.0.0.0/16'] },
    ];
    expect(await run(['scan', 'aws', '--fail-on-overlap', '--fail-on-idle'])).toBe(1);
  });
});

describe('--refresh-prices', () => {
  const empty: PublicIpDiscovery = { records: [], prefixes: [], autoAssignSubnets: [], warnings: [] };
  const deps = (fetchAzurePrices: () => Promise<never> | Promise<import('../src/public-ip/pricing/index.js').AzurePriceTable>) => ({
    discoverAws: vi.fn(async () => empty),
    discoverAzure: vi.fn(async () => empty),
    fetchAzurePrices: vi.fn(fetchAzurePrices),
  });

  it('uses the live table when the fetch works, and says so', async () => {
    const d = deps(async () => ({ generatedAt: '2026-12-05', currency: 'USD', regions: { uksouth: { 'azure:Standard:Static:Regional': 0.005 } }, default: {} }));
    const { section } = await runPublicIpScan({ providers: ['azure'], refreshPrices: true }, { prices: {}, fxRates: {} }, d);
    expect(section.pricing).toMatchObject({ source: 'live', generatedAt: '2026-12-05' });
  });

  it('falls back to the bundled table, out loud, when the fetch fails', async () => {
    const d = deps(async () => {
      throw new Error('Could not fetch Azure prices (HTTP 503).');
    });
    const { section } = await runPublicIpScan({ providers: ['azure'], refreshPrices: true }, { prices: {}, fxRates: {} }, d);
    expect(section.pricing.source).toBe('bundled');
    expect(section.warnings[0]).toContain('--refresh-prices: Could not fetch Azure prices (HTTP 503). Using the bundled Azure prices.');
  });

  it('does not fetch anything for an AWS-only run, or without the flag', async () => {
    const d = deps(async () => {
      throw new Error('should not be called');
    });
    await runPublicIpScan({ providers: ['aws'], refreshPrices: true }, { prices: {}, fxRates: {} }, d);
    await runPublicIpScan({ providers: ['azure'] }, { prices: {}, fxRates: {} }, d);
    expect(d.fetchAzurePrices).not.toHaveBeenCalled();
  });
});
