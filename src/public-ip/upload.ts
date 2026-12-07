// `--upload` on `scan` and `public-ips` (docs/specs/public-address-
// inventory.md, section 3.1, as amended by sections 0 and 0b): what the
// scan found, sent to nxip one scope at a time, with the caller's API key.
//
// One scope (an AWS account or Azure subscription) is one request, and each
// request replaces what nxip held for that scope whole: whatever is missing
// from it is marked gone. So a scope is only ever sent when it was read
// whole, and never split. Anything that would make an upload partial (a
// region or zone that could not be read, --region, more than the API takes
// in one request) refuses that scope here, before anything is sent, and the
// run exits non-zero.
//
// Without --upload nothing in this file runs, and nothing leaves the
// machine (spec decision 1).

import { NxipApiError, uploadDnsRecords, uploadPublicAddresses, type NxipClientOptions } from '../client.js';
import { parseIpv4Cidr } from '../cidr.js';
import { parseIpv6Cidr } from '../ipv6.js';
import type {
  NxipDnsRecordItem,
  NxipDnsUpload,
  NxipDnsUploadResult,
  NxipPublicAddressItem,
  NxipPublicAddressUpload,
  NxipPublicAddressUploadResult,
  NxipPublicPrefixItem,
  NxipUploadCounts,
} from '../types.js';
import { ownTagKey, type PublicIpRun } from './cli.js';
import type { DnsProvider, DnsRecord } from './dns/types.js';
import type { PublicIpCloud, PublicIpPrefixRecord, PublicIpRecord } from './types.js';

/** Where an upload is seen. Printed after every upload that sent anything. */
export const DASHBOARD_URL = 'https://app.nx-ip.com';

/**
 * The most addresses, prefixes or DNS records the API takes in one upload
 * (MAX_OBSERVATIONS_PER_UPLOAD in its routes/observations.ts), each list
 * counted on its own.
 */
export const MAX_ITEMS_PER_UPLOAD = 5000;

/**
 * The most tags the API stores for one address or prefix (MAX_TAGS in its
 * routes/observations.ts). Each cloud caps one resource at 50, but on AWS
 * an address carries its instance's tags as well as its own (for owner
 * attribution), so the two together can pass 50, and one such address would
 * get the whole scope refused.
 */
export const MAX_TAGS_PER_ITEM = 50;

/**
 * An upload of thousands of addresses with their Azure resource ids and
 * tags is a few megabytes; two minutes covers a slow uplink, and a request
 * that has not answered by then is reported rather than waited on forever.
 */
export const UPLOAD_TIMEOUT_MS = 120_000;

/** The DNS provider whose scope ids are the same accounts and subscriptions as each cloud's. */
const DNS_PROVIDER_OF: Record<PublicIpCloud, DnsProvider> = { aws: 'route53', azure: 'azure_dns' };

export type PlannedUpload =
  | { kind: 'addresses'; label: string; body: NxipPublicAddressUpload }
  | { kind: 'dns'; label: string; body: NxipDnsUpload };

export interface UploadPlan {
  uploads: PlannedUpload[];
  /** Scopes that will not be sent, and why. Any entry here fails the run. */
  refused: { label: string; reason: string }[];
  /** Things left out of a scope that is still sent whole, said so nobody wonders. */
  notes: string[];
}

/**
 * One address, as the API's strict schema takes it. Fields are picked, not
 * spread: a field added to PublicIpRecord later must not reach a body that
 * refuses unknown fields. cloud and scope travel once, at the top of the
 * upload; vpcOrVnet, subnet, sku, allocation and prefixId are not stored
 * (the API links an address to its prefix itself).
 */
export function toAddressItem(record: PublicIpRecord & { publicIp: string }, tags: Record<string, string> = record.tags): NxipPublicAddressItem {
  return {
    region: record.region,
    publicIp: record.publicIp,
    kind: record.kind,
    resourceId: record.resourceId,
    attachedTo: record.attachedTo ? { type: record.attachedTo.type, id: record.attachedTo.id } : null,
    status: record.status,
    byoip: record.byoip,
    owner: record.owner,
    tags,
    monthlyCostUsd: record.monthlyCostUsd,
  };
}

/**
 * At most MAX_TAGS_PER_ITEM tags, chosen so the ones that matter survive:
 * the owner keys first (they are what attribution reads), then the
 * address's own tags ahead of those inherited from its instance, and
 * `aws:` system tags (CloudFormation, Auto Scaling) last, since nobody
 * filters by them. Within each rank, by key, so the same scan always keeps
 * the same tags.
 */
export function capTags(tags: Record<string, string>, ownerTags: string[], ownKeys: string[] = []): { tags: Record<string, string>; dropped: number } {
  const keys = Object.keys(tags);
  if (keys.length <= MAX_TAGS_PER_ITEM) return { tags, dropped: 0 };
  const own = new Set(ownKeys);
  const rank = (key: string): number => {
    const owner = ownerTags.indexOf(key);
    if (owner >= 0) return owner;
    const system = key.startsWith('aws:') ? 2 : 0;
    return ownerTags.length + system + (own.has(key) ? 0 : 1);
  };
  const kept = keys.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0)).slice(0, MAX_TAGS_PER_ITEM);
  return { tags: Object.fromEntries(kept.map((key) => [key, tags[key] as string])), dropped: keys.length - kept.length };
}

export function toPrefixItem(prefix: PublicIpPrefixRecord): NxipPublicPrefixItem {
  return {
    region: prefix.region,
    resourceId: prefix.resourceId,
    cidr: prefix.cidr,
    totalIps: prefix.totalIps,
    allocatedIps: prefix.allocatedIps,
    utilisationPct: prefix.utilisationPct,
    monthlyCostUsd: prefix.monthlyCostUsd,
    owner: prefix.owner,
    tags: prefix.tags,
  };
}

export function toDnsItem(record: DnsRecord): NxipDnsRecordItem {
  return {
    zoneName: record.zoneName,
    zoneId: record.zoneId,
    name: record.name,
    type: record.type,
    target: record.target,
    aliasTarget: record.aliasTarget,
    ttl: record.ttl,
  };
}

/**
 * A prefix the cloud has given a block to. Azure reports one it has not
 * allocated yet as `(not yet allocated)/28`, which is no block at all and
 * which the API would refuse, failing the whole scope.
 */
function hasAllocatedBlock(prefix: PublicIpPrefixRecord): boolean {
  const range = prefix.cidr.includes(':') ? parseIpv6Cidr(prefix.cidr) : parseIpv4Cidr(prefix.cidr);
  return range !== null;
}

/**
 * Every scope this run can send, and every one it cannot. `dns` is false
 * under --no-dns, and then no DNS scope is sent or required.
 */
export function planUpload(run: PublicIpRun, options: { dns: boolean }): UploadPlan {
  const plan: UploadPlan = { uploads: [], refused: [], notes: [] };
  const { section } = run;

  for (const read of run.addressScopes) {
    const label = `${read.cloud} ${read.scope}`;
    if (read.problem) {
      plan.refused.push({ label, reason: read.problem });
      continue;
    }
    const records = section.records.filter((r) => r.cloud === read.cloud && r.scope === read.scope);
    const withAddress = records.filter((r): r is PublicIpRecord & { publicIp: string } => r.publicIp !== null);
    const prefixes = section.prefixes.filter((p) => p.cloud === read.cloud && p.scope === read.scope);
    const allocated = prefixes.filter(hasAllocatedBlock);

    if (withAddress.length > MAX_ITEMS_PER_UPLOAD || allocated.length > MAX_ITEMS_PER_UPLOAD) {
      plan.refused.push({ label, reason: tooMany(withAddress.length > MAX_ITEMS_PER_UPLOAD ? `${withAddress.length} addresses` : `${allocated.length} prefixes`) });
      continue;
    }
    // An Azure dynamic address with nothing attached has no address yet:
    // nothing to observe, and the API's schema requires one.
    const unassigned = records.length - withAddress.length;
    if (unassigned > 0) plan.notes.push(`${label}: ${unassigned} public IP resource${unassigned === 1 ? '' : 's'} with no address assigned yet ${unassigned === 1 ? 'was' : 'were'} not sent.`);
    const unallocated = prefixes.length - allocated.length;
    if (unallocated > 0) plan.notes.push(`${label}: ${unallocated} prefix${unallocated === 1 ? '' : 'es'} with no block allocated yet ${unallocated === 1 ? 'was' : 'were'} not sent.`);

    let trimmedAddresses = 0;
    let trimmedTags = 0;
    const addresses = withAddress.map((record) => {
      const capped = capTags(record.tags, run.ownerTags, run.ownTagKeys.get(ownTagKey(record)));
      if (capped.dropped > 0) {
        trimmedAddresses++;
        trimmedTags += capped.dropped;
      }
      return toAddressItem(record, capped.tags);
    });
    if (trimmedAddresses > 0) {
      plan.notes.push(
        `${label}: ${trimmedAddresses} address${trimmedAddresses === 1 ? '' : 'es'} had more than ${MAX_TAGS_PER_ITEM} tags with ${trimmedAddresses === 1 ? 'its' : 'their'} instance's included; ${trimmedTags} tag${trimmedTags === 1 ? ' was' : 's were'} left out of the upload (aws: system tags first, owner tags kept).`
      );
    }

    plan.uploads.push({
      kind: 'addresses',
      label,
      body: { cloud: read.cloud, scope: read.scope, addresses, prefixes: allocated.map(toPrefixItem) },
    });
  }

  if (!options.dns) return plan;

  const dnsScopes = run.dns?.scopes ?? [];
  for (const read of dnsScopes) {
    const label = `${read.provider} ${read.scope}`;
    if (read.problem) {
      plan.refused.push({ label, reason: read.problem });
      continue;
    }
    const records = (run.dns?.records ?? []).filter((r) => r.provider === read.provider && r.scope === read.scope);
    if (records.length > MAX_ITEMS_PER_UPLOAD) {
      plan.refused.push({ label, reason: tooMany(`${records.length} DNS records`) });
      continue;
    }
    if (read.aliasSetsSkipped) {
      plan.notes.push(
        `${label}: ${read.aliasSetsSkipped} alias record set${read.aliasSetsSkipped === 1 ? ' was' : 's were'} not sent: ${read.aliasSetsSkipped === 1 ? 'it points' : 'they point'} at an Azure resource, not an address or hostname.`
      );
    }
    plan.uploads.push({ kind: 'dns', label, body: { provider: read.provider, scope: read.scope, records: records.map(toDnsItem) } });
  }

  // Every account or subscription whose addresses were read should have had
  // its DNS read too. One that was not (the DNS SDK missing, a discovery
  // that gave up before naming its scope) is said here, so --upload never
  // quietly leaves a scope's DNS behind while reporting success.
  for (const read of run.addressScopes) {
    const provider = DNS_PROVIDER_OF[read.cloud];
    if (!dnsScopes.some((d) => d.provider === provider && d.scope === read.scope)) {
      plan.refused.push({ label: `${provider} ${read.scope}`, reason: 'its DNS was not read (see "Not read" above)' });
    }
  }
  return plan;
}

function tooMany(what: string): string {
  return (
    `${what}, more than the ${MAX_ITEMS_PER_UPLOAD} one upload takes. It is not split, because an upload replaces ` +
    'the scope whole and the second half would mark the first half gone. Please open an issue at https://github.com/uk-sw/nxip-cli/issues.'
  );
}

export interface UploadDeps {
  uploadAddresses: typeof uploadPublicAddresses;
  uploadDns: typeof uploadDnsRecords;
}

const defaultUploadDeps: UploadDeps = { uploadAddresses: uploadPublicAddresses, uploadDns: uploadDnsRecords };

export interface UploadOutcome {
  /** One line per scope: what was sent, or why not. */
  lines: string[];
  uploaded: number;
  failed: boolean;
}

/**
 * Sends each planned upload in turn. A 401 or 403 stops the run there,
 * since the key that was refused once will be refused for every scope; any
 * other refusal (a 402 tier limit, a 400) is that scope's, and the rest are
 * still sent, because each one stands alone. Every refusal is the API's own
 * message, word for word.
 */
export async function executeUpload(plan: UploadPlan, client: NxipClientOptions, deps: UploadDeps = defaultUploadDeps): Promise<UploadOutcome> {
  const options = { ...client, timeoutMs: UPLOAD_TIMEOUT_MS };
  const outcome: UploadOutcome = { lines: [], uploaded: 0, failed: plan.refused.length > 0 };
  for (const refused of plan.refused) outcome.lines.push(`  ${refused.label}: not uploaded: ${refused.reason}`);

  for (let i = 0; i < plan.uploads.length; i++) {
    const upload = plan.uploads[i] as PlannedUpload;
    try {
      if (upload.kind === 'addresses') {
        outcome.lines.push(`  ${upload.label}: ${describeAddressResult(await deps.uploadAddresses(options, upload.body))}`);
      } else {
        outcome.lines.push(`  ${upload.label}: ${describeDnsResult(await deps.uploadDns(options, upload.body))}`);
      }
      outcome.uploaded++;
    } catch (error) {
      outcome.failed = true;
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof NxipApiError) {
        outcome.lines.push(`  ${upload.label}: refused by nxip (HTTP ${error.status}): ${message}`);
      } else {
        // No answer at all (a network failure, a timeout): nxip may or may
        // not have applied it. Either way re-running is safe, because an
        // upload replaces its scope whole rather than adding to it.
        outcome.lines.push(`  ${upload.label}: the request did not complete (${message}). Re-running the upload is safe: it replaces the scope whole.`);
      }
      if (error instanceof NxipApiError && (error.status === 401 || error.status === 403)) {
        for (const rest of plan.uploads.slice(i + 1)) outcome.lines.push(`  ${rest.label}: not uploaded: the API key was refused above`);
        break;
      }
    }
  }
  return outcome;
}

function counts(c: NxipUploadCounts, noun: string, plural: string): string {
  const changes = [
    c.added ? `${c.added} added` : '',
    c.reappeared ? `${c.reappeared} back` : '',
    c.markedGone ? `${c.markedGone} marked gone` : '',
  ].filter(Boolean);
  return `${c.received} ${c.received === 1 ? noun : plural}${changes.length > 0 ? ` (${changes.join(', ')})` : ''}`;
}

function describeAddressResult(result: NxipPublicAddressUploadResult): string {
  return `${counts(result.addresses, 'address', 'addresses')}, ${counts(result.prefixes, 'prefix', 'prefixes')}`;
}

function describeDnsResult(result: NxipDnsUploadResult): string {
  return counts(result, 'DNS record', 'DNS records');
}
