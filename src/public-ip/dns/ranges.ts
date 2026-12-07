// The address ranges AWS and Azure publish for their own services, which
// is what lets the local report call a DNS record "possibly dangling": its
// target is cloud space, but no address this scan found
// (docs/specs/public-address-inventory.md, section 3.1). The sources and
// parsing follow the API's providerRangesService.ts, so the CLI and the
// dashboard read the same files the same way; the CLI fetches them itself,
// at scan time, because a scan without --upload never contacts nxip.
//
// Both files are public downloads: nothing about the customer is sent to
// fetch them.

import { parseIpv4Cidr } from '../../cidr.js';
import { parseIpv6Cidr } from '../../ipv6.js';
import { getJsonWithRetry, getTextWithRetry } from '../http.js';
import type { PublicIpCloud } from '../types.js';
import type { ParsedAddress } from './address.js';

export const AWS_IP_RANGES_URL = 'https://ip-ranges.amazonaws.com/ip-ranges.json';

// Microsoft publishes the Service Tags file under a new, dated URL every
// week and links it from this page; there is no stable URL for the file
// itself. The page is read only to find that link.
export const AZURE_SERVICE_TAGS_PAGE_URL = 'https://www.microsoft.com/en-us/download/details.aspx?id=56519';
const AZURE_SERVICE_TAGS_LINK = /https:\/\/download\.microsoft\.com\/download\/[^"'\s<>]+\/ServiceTags_Public_\d+\.json/;

// AzureCloud is the tag covering every public Azure address, all regions
// and services; the other tags are subsets of it.
const AZURE_CLOUD_TAG = 'AzureCloud';

// The API's figures: a CDN that has not answered in 15 seconds is not going
// to, and one retry covers a single bad edge. A scan waits on this: AWS is
// one file, so at most about 31 seconds (two 15-second attempts and the
// half-second pause between them); Azure is the download page and then the
// file, one after the other, so about 61. The two clouds are fetched at the
// same time, so a provider that is down costs at most about a minute, then
// a warning.
const FETCH_TIMEOUT_MS = 15_000;
const FETCH_RETRIES = 1;

/**
 * Every CIDR prefix the cloud publishes, IPv4 and IPv6 mixed, or a throw.
 * Never a partial list on failure: a short list would quietly turn
 * "possibly dangling" into "fine".
 */
export async function fetchProviderPrefixes(cloud: PublicIpCloud, fetchImpl?: typeof fetch): Promise<string[]> {
  const http = { fetchImpl, timeoutMs: FETCH_TIMEOUT_MS, retries: FETCH_RETRIES };
  if (cloud === 'aws') {
    const body = (await getJsonWithRetry(AWS_IP_RANGES_URL, http)) as {
      prefixes?: { ip_prefix?: string }[];
      ipv6_prefixes?: { ipv6_prefix?: string }[];
    };
    const prefixes = [
      ...(body.prefixes ?? []).map((entry) => entry.ip_prefix),
      ...(body.ipv6_prefixes ?? []).map((entry) => entry.ipv6_prefix),
    ].filter((prefix): prefix is string => typeof prefix === 'string');
    if (prefixes.length === 0) throw new Error('AWS ip-ranges.json had no prefixes');
    return prefixes;
  }

  const page = await getTextWithRetry(AZURE_SERVICE_TAGS_PAGE_URL, http);
  const link = page.match(AZURE_SERVICE_TAGS_LINK)?.[0];
  if (!link) throw new Error('No Service Tags download link found on the Azure download page');
  const body = (await getJsonWithRetry(link, http)) as {
    values?: { name?: string; properties?: { addressPrefixes?: string[] } }[];
  };
  const prefixes = body.values?.find((value) => value.name === AZURE_CLOUD_TAG)?.properties?.addressPrefixes ?? [];
  if (prefixes.length === 0) throw new Error(`Azure Service Tags had no ${AZURE_CLOUD_TAG} prefixes`);
  return prefixes;
}

/** Where each cloud's file is described in the report when it cannot be fetched. */
export const RANGE_SOURCE_NAMES: Record<PublicIpCloud, string> = {
  aws: 'AWS ip-ranges.json',
  azure: 'Azure Service Tags',
};

interface Interval {
  start: bigint;
  end: bigint; // inclusive
}

/**
 * One cloud's prefixes as sorted, merged intervals per family, so a lookup
 * is a binary search rather than a scan of tens of thousands of prefixes
 * (Azure's AzureCloud tag alone is well over ten thousand). The same
 * structure as the API's RangeSet.
 */
export class RangeSet {
  private readonly v4: Interval[];
  private readonly v6: Interval[];

  constructor(prefixes: string[]) {
    const v4: Interval[] = [];
    const v6: Interval[] = [];
    for (const prefix of prefixes) {
      // One malformed entry in a file of thousands is skipped, not fatal:
      // the rest of the file is still the best answer available.
      if (prefix.includes(':')) {
        const range = parseIpv6Cidr(prefix);
        if (range) v6.push({ start: range.start, end: range.end });
      } else {
        const range = parseIpv4Cidr(prefix);
        if (range) v4.push({ start: BigInt(range.start), end: BigInt(range.end) });
      }
    }
    this.v4 = merge(v4);
    this.v6 = merge(v6);
  }

  contains(address: ParsedAddress): boolean {
    const intervals = address.family === 4 ? this.v4 : this.v6;
    // The last interval starting at or before the address is the only one
    // that can contain it, because merged intervals never overlap.
    let low = 0;
    let high = intervals.length - 1;
    let candidate = -1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      if ((intervals[middle] as Interval).start <= address.value) {
        candidate = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    return candidate >= 0 && (intervals[candidate] as Interval).end >= address.value;
  }
}

function merge(intervals: Interval[]): Interval[] {
  intervals.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  const merged: Interval[] = [];
  for (const interval of intervals) {
    const last = merged[merged.length - 1];
    if (last && interval.start <= last.end + 1n) {
      if (interval.end > last.end) last.end = interval.end;
    } else {
      merged.push({ ...interval });
    }
  }
  return merged;
}
