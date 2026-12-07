// What DNS discovery hands back: the A, AAAA and CNAME records of every
// public zone the identity can read, in the shape POST /v1/public/dns takes
// (docs/specs/public-address-inventory.md, section 3.1, and the API's
// routes/observations.ts). Only those three types are ever read, so nothing
// like a verification token (TXT) or mail routing (MX) is collected, let
// alone uploaded (spec decision 4).

export type DnsProvider = 'route53' | 'azure_dns';

export type DnsRecordType = 'A' | 'AAAA' | 'CNAME';

export const DNS_RECORD_TYPES: readonly DnsRecordType[] = ['A', 'AAAA', 'CNAME'];

export interface DnsRecord {
  provider: DnsProvider;
  /** The AWS account or Azure subscription the zone lives in. */
  scope: string;
  zoneName: string;
  /** Route 53 hosted zone id (without `/hostedzone/`) or Azure zone resource id. */
  zoneId: string;
  /** Fully qualified, lowercased, without the trailing dot. */
  name: string;
  type: DnsRecordType;
  /**
   * An address for a plain A or AAAA record, a hostname for a CNAME, and for
   * a Route 53 alias the alias's DNS name (the API's convention: the same
   * value as aliasTarget).
   */
  target: string;
  /** Set only for a Route 53 alias record. */
  aliasTarget: string | null;
  /** Null for an alias, which has no TTL of its own. */
  ttl: number | null;
}

/**
 * One DNS scope this run tried to read. `problem` is null when every zone
 * in it was read; otherwise it says what was not, and the scope is never
 * uploaded, since an upload replaces the scope whole and would mark every
 * record in an unread zone gone.
 */
export interface DnsScopeRead {
  provider: DnsProvider;
  scope: string;
  problem: string | null;
  /** Azure alias record sets, which carry no address or hostname to send (see azure-dns.ts). */
  aliasSetsSkipped?: number;
}

export interface DnsDiscovery {
  records: DnsRecord[];
  scopes: DnsScopeRead[];
  /** Said in the report's "Not read" list, the way discovery warnings are. */
  warnings: string[];
}

export function emptyDnsDiscovery(): DnsDiscovery {
  return { records: [], scopes: [], warnings: [] };
}

export function mergeDnsDiscoveries(parts: DnsDiscovery[]): DnsDiscovery {
  return {
    records: parts.flatMap((p) => p.records),
    scopes: parts.flatMap((p) => p.scopes),
    warnings: parts.flatMap((p) => p.warnings),
  };
}

/**
 * Lowercased and without the trailing dot Route 53 returns and Azure DNS
 * does not: the same rule the API applies, so the duplicate check below
 * sees what the API's will.
 */
export function normalizeHostname(name: string): string {
  const lower = name.toLowerCase();
  return lower.endsWith('.') ? lower.slice(0, -1) : lower;
}

/**
 * One record per (zone, name, type, target). Route 53 holds weighted,
 * latency and failover records as separate record sets under one name, and
 * two of them often carry the same value; the API refuses the same record
 * twice in one upload, and to the dangling check they are one record.
 */
export function dedupeDnsRecords(records: DnsRecord[]): DnsRecord[] {
  const seen = new Map<string, DnsRecord>();
  for (const record of records) {
    const key = [record.provider, record.scope, record.zoneId, record.name, record.type, record.target.toLowerCase()].join('\u0000');
    if (!seen.has(key)) seen.set(key, record);
  }
  return [...seen.values()];
}
