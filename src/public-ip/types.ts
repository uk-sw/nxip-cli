// The shapes the public IP report is made of. These are the spec's section
// 5.1 types (docs/specs/public-ip-cost.md in net-saas-monorepo), and they
// are what `--format json` writes and what the scan's own `--json` report
// carries under `publicIps`. Money is always USD here, whatever display
// currency was asked for: the field names say so, and a JSON consumer
// should never have to guess which currency a number is in.

import type { DnsReportSection } from './dns/dangling.js';

export type PublicIpCloud = 'aws' | 'azure';

export type PublicIpStatus = 'idle' | 'attached_to_stopped' | 'in_use' | 'in_use_not_billed';

export interface PublicIpRecord {
  cloud: PublicIpCloud;
  /** AWS account id or Azure subscription id. */
  scope: string;
  /** AWS region or Azure location. */
  region: string;
  /** Null for an Azure dynamic IP that has not been given an address yet. */
  publicIp: string | null;
  kind: 'eip' | 'auto_assigned' | 'service_managed' | 'azure_public_ip';
  /** Allocation id, ENI id, or Azure resource id. */
  resourceId: string;
  /** What the address is attached to, e.g. { type: 'ALB', id: 'app/web/...' }. */
  attachedTo: { type: string; id: string | null } | null;
  vpcOrVnet: string | null;
  subnet: string | null;
  status: PublicIpStatus;
  byoip: boolean;
  /** Azure only. */
  sku?: string;
  /** Azure only. */
  allocation?: 'Static' | 'Dynamic';
  /** Azure only: the public IP prefix this address was allocated from. */
  prefixId?: string | null;
  tags: Record<string, string>;
  /** Resolved from the configured owner tag keys; null reads as "untagged". */
  owner: string | null;
  monthlyCostUsd: number;
}

export interface PublicIpPrefixRecord {
  cloud: 'azure';
  scope: string;
  region: string;
  resourceId: string;
  cidr: string;
  totalIps: number;
  allocatedIps: number;
  utilisationPct: number;
  monthlyCostUsd: number;
  tags: Record<string, string>;
  owner: string | null;
}

export interface PublicIpFinding {
  type: 'idle_ip' | 'ip_on_stopped_resource' | 'auto_assign_public_ip' | 'underused_prefix';
  severity: 'info' | 'warn';
  resourceId: string;
  message: string;
  /** Null where the saving is not directly quantifiable (a subnet setting). */
  monthlySavingUsd: number | null;
}

export interface PublicIpSummaryBucket {
  addresses: number;
  monthlyUsd: number;
}

export interface PublicIpSection {
  records: PublicIpRecord[];
  prefixes: PublicIpPrefixRecord[];
  findings: PublicIpFinding[];
  summary: {
    totalAddresses: number;
    totalMonthlyUsd: number;
    idleAddresses: number;
    idleMonthlyUsd: number;
    byCloud: Record<string, PublicIpSummaryBucket>;
    /** Records with no owner tag land in the 'untagged' bucket. */
    byOwner: Record<string, PublicIpSummaryBucket>;
  };
  /**
   * Where the prices came from and when they were checked. The AWS fields
   * are additive to the spec's shape: spec A.2.7 asks for the date each
   * price was checked to appear in every report, and the AWS rate has its
   * own date, separate from the Azure table's.
   */
  pricing: {
    source: 'bundled' | 'live' | 'override';
    generatedAt: string;
    awsUsdPerIpHour: number;
    awsCheckedAt: string;
  };
  /** Regions or subscriptions that could not be read, said rather than hidden. */
  warnings: string[];
  /**
   * The dangling DNS check (docs/specs/public-address-inventory.md, section
   * 3.1). Additive to the public IP cost spec's shape, and absent when DNS
   * was not read (--no-dns, or a caller that never asked for it).
   */
  dns?: DnsReportSection;
}
