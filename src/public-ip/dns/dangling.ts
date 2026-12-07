// The local report's "possibly dangling" DNS check (docs/specs/public-
// address-inventory.md, section 3.1): an A or AAAA record whose address is
// inside a cloud provider's published ranges but is not an address this
// scan found. Whoever the cloud hands that address to next can serve
// content on the record's name (subdomain takeover).
//
// "Possibly", always: the address may belong to an account or subscription
// this scan did not read. The dashboard can say "confirmed" because it has
// history (this team held the address, then released it); a single local
// scan has none, so it never does.

import type { PublicIpCloud, PublicIpRecord } from '../types.js';
import { addressKey, parseAddress } from './address.js';
import type { RangeSet } from './ranges.js';
import type { DnsRecord } from './types.js';

export interface PossiblyDanglingDns {
  provider: DnsRecord['provider'];
  scope: string;
  zoneName: string;
  name: string;
  type: 'A' | 'AAAA';
  target: string;
  /** Whose published ranges the target is in. */
  rangeCloud: PublicIpCloud;
}

/** The dangling check's part of the report. Absent when DNS was not read. */
export interface DnsReportSection {
  /** A, AAAA and CNAME records read across every zone. */
  recordsRead: number;
  /**
   * Null when the check needed the provider ranges and none could be
   * fetched: nothing was checked, and the report shows no dangling section
   * rather than an empty one that reads as "all clear".
   */
  possiblyDangling: PossiblyDanglingDns[] | null;
  /** Clouds whose ranges were needed but could not be fetched, so records pointing into them went unchecked. */
  rangesUnavailable: PublicIpCloud[];
}

/**
 * The plain A and AAAA records that point at no address this scan found:
 * the only records the check needs ranges for. CNAMEs are left out (section
 * 3.3: their takeover is a different check), and so are aliases without a
 * rule of their own: an alias's target is the DNS name of a cloud resource
 * that follows its own lifecycle, which never parses as an address.
 */
export function unmatchedAddressRecords(records: DnsRecord[], inventory: PublicIpRecord[]): DnsRecord[] {
  const held = new Set<string>();
  for (const record of inventory) {
    const parsed = record.publicIp ? parseAddress(record.publicIp) : null;
    if (parsed) held.add(addressKey(parsed));
  }
  return records.filter((record) => {
    if (record.type === 'CNAME') return false;
    const parsed = parseAddress(record.target);
    return parsed !== null && !held.has(addressKey(parsed));
  });
}

export function findPossiblyDangling(unmatched: DnsRecord[], ranges: Partial<Record<PublicIpCloud, RangeSet>>): PossiblyDanglingDns[] {
  const findings: PossiblyDanglingDns[] = [];
  for (const record of unmatched) {
    const parsed = parseAddress(record.target);
    if (!parsed || record.type === 'CNAME') continue;
    const rangeCloud = (Object.keys(ranges) as PublicIpCloud[]).find((cloud) => ranges[cloud]?.contains(parsed));
    if (!rangeCloud) continue;
    findings.push({
      provider: record.provider,
      scope: record.scope,
      zoneName: record.zoneName,
      name: record.name,
      type: record.type,
      target: record.target,
      rangeCloud,
    });
  }
  return findings.sort((a, b) => a.name.localeCompare(b.name) || a.target.localeCompare(b.target, 'en', { numeric: true }));
}
