// A single IPv4 or IPv6 address as a number, for the dangling DNS check's
// two comparisons: is a record's target an address this scan found, and is
// it inside a provider's published ranges. Built on cidr.ts and ipv6.ts
// rather than a new dependency; both already parse what the clouds return.

import { intToIpv4, ipv4ToInt } from '../../cidr.js';
import { bigIntToIpv6, ipv6ToBigInt } from '../../ipv6.js';

export interface ParsedAddress {
  family: 4 | 6;
  value: bigint;
}

/** Null for anything that is not one plain address (a hostname, a CIDR). */
export function parseAddress(text: string): ParsedAddress | null {
  const trimmed = text.trim();
  if (trimmed.includes(':')) {
    const value = ipv6ToBigInt(trimmed);
    return value === null ? null : { family: 6, value };
  }
  const value = ipv4ToInt(trimmed);
  return value === null ? null : { family: 4, value: BigInt(value) };
}

/**
 * The canonical spelling (IPv6 compressed and lowercased), so
 * 2001:DB8:0::1 and 2001:db8::1 compare equal, as they do in the API.
 * Anything that is not an address is returned unchanged.
 */
export function canonicalAddress(text: string): string {
  const parsed = parseAddress(text);
  if (!parsed) return text;
  return parsed.family === 4 ? intToIpv4(Number(parsed.value)) : bigIntToIpv6(parsed.value);
}

/** A key that is equal for two spellings of one address. */
export function addressKey(address: ParsedAddress): string {
  return `${address.family}:${address.value}`;
}
