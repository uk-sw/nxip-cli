// The three renderings of a PublicIpSection: the terminal summary (spec
// 5.3), JSON (the section itself, USD as its field names say), and a
// shareable Markdown report. Money is held in USD throughout and converted
// only here, for display, so a JSON consumer never meets a converted
// figure.

import { formatMoney, USD, type DisplayCurrency } from '../pricing/index.js';
import { DEFAULT_VPC_MARK, shortResource } from '../findings/index.js';
import { AAAA_NOT_CHECKED } from '../dns/dangling.js';
import type { PublicIpRecord, PublicIpSection } from '../types.js';

/** Where the PR Action is documented: the second of the two conversion hooks (spec 5.3). */
export const PR_ACTION_DOCS_URL = 'https://nx-ip.com/docs/terraform-pr-reviews';

export interface RenderOptions {
  currency?: DisplayCurrency;
  /** Providers scanned, for the "Full report" command line. */
  providers?: string[];
}

const CLOUD_NAMES: Record<string, string> = { aws: 'AWS', azure: 'Azure' };

/** Every report says what its numbers are, and how old the prices behind them are (spec 4.3, A.2.7). */
export function priceDisclaimer(section: PublicIpSection): string {
  return (
    `List-price estimates, not your bill. AWS $${section.pricing.awsUsdPerIpHour}/IP-hour, checked ${section.pricing.awsCheckedAt}; ` +
    `Azure prices from ${section.pricing.generatedAt} (${section.pricing.source === 'bundled' ? 'bundled table' : section.pricing.source === 'live' ? 'fetched live' : 'with nxip.pricing.yaml overrides'}).`
  );
}

function pad(value: string, width: number): string {
  return value.length >= width ? value : value + ' '.repeat(width - value.length);
}

function padStart(value: string, width: number): string {
  return value.length >= width ? value : ' '.repeat(width - value.length) + value;
}

/** The terminal summary printed after a scan, or by `public-ips` with the default format. */
export function formatPublicIpTable(section: PublicIpSection, options: RenderOptions = {}): string {
  const currency = options.currency ?? USD;
  const money = (usd: number) => formatMoney(usd, currency);
  const lines: string[] = ['Public IPv4 addresses'];

  const clouds = Object.keys(section.summary.byCloud).sort();
  const countWidth = Math.max(3, ...[section.summary.totalAddresses, ...clouds.map((c) => section.summary.byCloud[c]?.addresses ?? 0)].map((n) => String(n).length));
  const moneyWidth = Math.max(...[section.summary.totalMonthlyUsd, ...clouds.map((c) => section.summary.byCloud[c]?.monthlyUsd ?? 0)].map((n) => money(n).length));
  const line = (name: string, addresses: number, monthly: number) =>
    `  ${pad(name, 6)}  ${padStart(String(addresses), countWidth)} ${addresses === 1 ? 'address  ' : 'addresses'}   ${padStart(money(monthly), moneyWidth)}/mo`;

  if (clouds.length === 0) {
    lines.push('  None found.');
  }
  for (const cloud of clouds) {
    const bucket = section.summary.byCloud[cloud] as { addresses: number; monthlyUsd: number };
    lines.push(line(CLOUD_NAMES[cloud] ?? cloud, bucket.addresses, bucket.monthlyUsd));
  }
  if (clouds.length > 0) {
    lines.push(`${line('Total', section.summary.totalAddresses, section.summary.totalMonthlyUsd)}   (${money(section.summary.totalMonthlyUsd * 12)}/yr)`);
  }
  lines.push(`  ${priceDisclaimer(section)}`);

  const stopped = section.records.filter((r) => r.status === 'attached_to_stopped');
  const underused = section.findings.filter((f) => f.type === 'underused_prefix');
  const waste: [string, number, number][] = [
    ['Idle addresses', section.summary.idleAddresses, section.summary.idleMonthlyUsd],
    ['Attached to stopped VMs', stopped.length, stopped.reduce((s, r) => s + r.monthlyCostUsd, 0)],
    ['Under-used prefixes', underused.length, underused.reduce((s, f) => s + (f.monthlySavingUsd ?? 0), 0)],
  ];
  const shown = waste.filter(([, n]) => n > 0);
  if (shown.length > 0) {
    const wasteMoney = Math.max(...shown.map(([, , usd]) => money(usd).length));
    lines.push('', 'Waste');
    for (const [name, n, usd] of shown) lines.push(`  ${pad(name, 26)} ${padStart(String(n), 4)}    ${padStart(money(usd), wasteMoney)}/mo`);
  }

  const savings = topSavings(section, 5);
  if (savings.length > 0) {
    lines.push('', 'Top savings');
    savings.forEach((s, i) => {
      lines.push(`  ${i + 1}. ${pad(s.label, 24)} ${pad(s.region, 14)} ${pad(s.status, 22)} ${money(s.monthlyUsd)}/mo  owner: ${s.owner ?? 'untagged'}`);
    });
  }

  const autoAssign = section.findings.filter((f) => f.type === 'auto_assign_public_ip');
  if (autoAssign.length > 0) {
    const inDefault = autoAssign.filter((f) => f.message.includes(DEFAULT_VPC_MARK)).length;
    lines.push('', 'Risky settings');
    lines.push(`  ⚠ ${autoAssign.length} subnet${autoAssign.length === 1 ? '' : 's'} auto-assign public IPs${inDefault > 0 ? ` (${inDefault} in ${inDefault === 1 ? 'a default VPC' : 'default VPCs'})` : ''}`);
  }

  lines.push(...danglingDnsLines(section));

  if (section.warnings.length > 0) {
    lines.push('', 'Not read');
    for (const warning of section.warnings) lines.push(`  ${warning}`);
  }

  // The two conversion hooks (spec 5.3: keep them).
  const providers = options.providers && options.providers.length > 0 ? options.providers.join(' ') : 'aws azure';
  lines.push('', `Full report: npx nxip-cli public-ips ${providers} --format markdown --output public-ips.md`);
  lines.push(`Prevent this in PRs: ${PR_ACTION_DOCS_URL}`);
  return `${lines.join('\n')}\n`;
}

/**
 * Why "possibly", said every time the section is shown: a single scan has
 * no history, so an address in cloud space that it did not find may simply
 * belong to an account or subscription it did not read.
 */
export const POSSIBLY_DANGLING_CAVEAT =
  'Possibly: each address is in its cloud\'s published ranges but not in this scan, so it may have been released (anyone it is given to next can serve your domain), or it may belong to an account or subscription this scan did not read.';

const RANGE_NAMES: Record<string, string> = { aws: 'AWS', azure: 'Azure' };

/**
 * The terminal's dangling DNS part. Nothing when DNS was not read, or when
 * no provider ranges could be fetched (the warning under "Not read" says
 * so): an empty section there would read as a clean result.
 */
function danglingDnsLines(section: PublicIpSection): string[] {
  const dns = section.dns;
  if (!dns || dns.possiblyDangling === null) return [];
  const lines = ['', 'Possibly dangling DNS'];
  if (dns.possiblyDangling.length === 0) {
    lines.push(`  None. ${dns.recordsRead} A, AAAA and CNAME record${dns.recordsRead === 1 ? '' : 's'} read; every A record checked points at an address this scan found, or outside cloud space.`);
  } else {
    const width = Math.max(...dns.possiblyDangling.map((d) => `${d.name} ${d.type}`.length));
    for (const d of dns.possiblyDangling) {
      lines.push(`  ⚠ ${pad(`${d.name} ${d.type}`, width)}  -> ${pad(d.target, 15)}  in ${RANGE_NAMES[d.rangeCloud] ?? d.rangeCloud} space, not in this scan  (zone ${d.zoneName})`);
    }
    lines.push(`  ${POSSIBLY_DANGLING_CAVEAT}`);
  }
  if (dns.aaaaRecordsNotChecked > 0) lines.push(`  ${AAAA_NOT_CHECKED} (${dns.aaaaRecordsNotChecked} read).`);
  if (dns.rangesUnavailable.length > 0) {
    lines.push(`  Not checked: records pointing into ${dns.rangesUnavailable.map((c) => RANGE_NAMES[c] ?? c).join(' or ')} space (its ranges could not be fetched).`);
  }
  return lines;
}

interface Saving {
  label: string;
  region: string;
  status: string;
  monthlyUsd: number;
  owner: string | null;
}

/** The findings that save money, largest first, with what a person needs to act on each. */
export function topSavings(section: PublicIpSection, limit: number): Saving[] {
  const records = new Map(section.records.map((r) => [r.resourceId, r]));
  const prefixes = new Map(section.prefixes.map((p) => [p.resourceId, p]));
  return section.findings
    .filter((f) => (f.monthlySavingUsd ?? 0) > 0)
    .slice(0, limit)
    .map((f) => {
      const record = records.get(f.resourceId);
      const prefix = prefixes.get(f.resourceId);
      return {
        label: shortResource(f.resourceId),
        region: record?.region ?? prefix?.region ?? '',
        status: f.type === 'underused_prefix' ? `prefix ${prefix?.utilisationPct ?? 0}% used` : f.type === 'idle_ip' ? 'idle' : 'on stopped resource',
        monthlyUsd: f.monthlySavingUsd ?? 0,
        owner: record?.owner ?? prefix?.owner ?? null,
      };
    });
}

/** `--format json`: the section as-is. */
export function formatPublicIpJson(section: PublicIpSection): string {
  return `${JSON.stringify(section, null, 2)}\n`;
}

/** Table cells: a pipe would end the cell early, and a newline the row. */
function cell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

const STATUS_LABEL: Record<PublicIpRecord['status'], string> = {
  idle: 'idle',
  attached_to_stopped: 'on stopped resource',
  in_use: 'in use',
  in_use_not_billed: 'in use, not billed',
};

/** `--format markdown`: a shareable report, everything in the section. */
export function formatPublicIpMarkdown(section: PublicIpSection, options: RenderOptions = {}): string {
  const currency = options.currency ?? USD;
  const money = (usd: number) => formatMoney(usd, currency);
  const out: string[] = ['# Public IPv4 addresses', '', `_${priceDisclaimer(section)}_`, ''];

  out.push('| Cloud | Addresses | Per month | Per year |', '|---|---:|---:|---:|');
  for (const cloud of Object.keys(section.summary.byCloud).sort()) {
    const bucket = section.summary.byCloud[cloud] as { addresses: number; monthlyUsd: number };
    out.push(`| ${CLOUD_NAMES[cloud] ?? cloud} | ${bucket.addresses} | ${money(bucket.monthlyUsd)} | ${money(bucket.monthlyUsd * 12)} |`);
  }
  out.push(`| **Total** | **${section.summary.totalAddresses}** | **${money(section.summary.totalMonthlyUsd)}** | **${money(section.summary.totalMonthlyUsd * 12)}** |`, '');

  if (section.findings.length > 0) {
    out.push('## Findings', '', '| Finding | Resource | Saving per month | Detail |', '|---|---|---:|---|');
    for (const f of section.findings) {
      out.push(`| ${f.type} | \`${cell(shortResource(f.resourceId))}\` | ${f.monthlySavingUsd === null ? 'n/a' : money(f.monthlySavingUsd)} | ${cell(f.message)} |`);
    }
    out.push('');
  }

  const owners = Object.entries(section.summary.byOwner).sort(([, a], [, b]) => b.monthlyUsd - a.monthlyUsd);
  if (owners.length > 0) {
    out.push('## By owner', '', '| Owner | Addresses | Per month |', '|---|---:|---:|');
    for (const [owner, bucket] of owners) out.push(`| ${cell(owner)} | ${bucket.addresses} | ${money(bucket.monthlyUsd)} |`);
    out.push('');
  }

  if (section.records.length > 0) {
    out.push('## Addresses', '', '| Cloud | Scope | Region | Address | Kind | Resource | Attached to | Status | Owner | Per month |', '|---|---|---|---|---|---|---|---|---|---:|');
    for (const r of section.records) {
      const attached = r.attachedTo ? `${r.attachedTo.type}${r.attachedTo.id ? ` ${r.attachedTo.id}` : ''}` : '';
      const notes = [r.byoip ? 'BYOIP' : '', r.prefixId ? 'from prefix' : ''].filter(Boolean).join(', ');
      out.push(
        `| ${CLOUD_NAMES[r.cloud] ?? r.cloud} | ${cell(r.scope)} | ${cell(r.region)} | ${r.publicIp ?? '(none yet)'} | ${r.kind}${notes ? ` (${notes})` : ''} | \`${cell(shortResource(r.resourceId))}\` | ${cell(attached)} | ${STATUS_LABEL[r.status]} | ${cell(r.owner ?? 'untagged')} | ${money(r.monthlyCostUsd)} |`
      );
    }
    out.push('');
  }

  if (section.prefixes.length > 0) {
    out.push('## Public IP prefixes', '', '| Scope | Region | Prefix | CIDR | Allocated | Used | Owner | Per month |', '|---|---|---|---|---:|---:|---|---:|');
    for (const p of section.prefixes) {
      out.push(`| ${cell(p.scope)} | ${cell(p.region)} | \`${cell(shortResource(p.resourceId))}\` | ${cell(p.cidr)} | ${p.allocatedIps} of ${p.totalIps} | ${p.utilisationPct}% | ${cell(p.owner ?? 'untagged')} | ${money(p.monthlyCostUsd)} |`);
    }
    out.push('');
  }

  if (section.dns && section.dns.possiblyDangling !== null) {
    out.push('## Possibly dangling DNS', '');
    if (section.dns.possiblyDangling.length === 0) {
      out.push(`None: every A record checked (of ${section.dns.recordsRead} A, AAAA and CNAME records read) points at an address this scan found, or outside cloud space.`, '');
    } else {
      out.push(`_${POSSIBLY_DANGLING_CAVEAT}_`, '', '| Name | Type | Points at | Cloud space | Zone |', '|---|---|---|---|---|');
      for (const d of section.dns.possiblyDangling) {
        out.push(`| ${cell(d.name)} | ${d.type} | ${cell(d.target)} | ${RANGE_NAMES[d.rangeCloud] ?? d.rangeCloud} | ${cell(d.zoneName)} |`);
      }
      out.push('');
    }
    if (section.dns.aaaaRecordsNotChecked > 0) out.push(`${AAAA_NOT_CHECKED} (${section.dns.aaaaRecordsNotChecked} read).`, '');
    if (section.dns.rangesUnavailable.length > 0) {
      out.push(`Not checked: records pointing into ${section.dns.rangesUnavailable.map((c) => RANGE_NAMES[c] ?? c).join(' or ')} space (its ranges could not be fetched).`, '');
    }
  }

  if (section.warnings.length > 0) {
    out.push('## Not read', '');
    for (const warning of section.warnings) out.push(`- ${cell(warning)}`);
    out.push('');
  }

  out.push(`Stop new ones arriving unreviewed: the nxip PR Action shows the public IP cost of a Terraform change before apply. ${PR_ACTION_DOCS_URL}`, '');
  return out.join('\n');
}
