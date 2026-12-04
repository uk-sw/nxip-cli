import { PRICE_KEYS, azurePrefixPriceKey, azurePublicIpPriceKey } from '../../../pricing/index.js';
import type { PublicIpRule } from '../../registry.js';
import { get, isUnknown, str } from '../../values.js';

/** azurerm's default when prefix_length is not set. */
const DEFAULT_PREFIX_LENGTH = 28;

function isIpv6(values: Record<string, unknown>): boolean {
  return /^ipv6$/i.test(str(get(values, 'ip_version')) ?? '');
}

/**
 * azurerm_public_ip: one address, priced by SKU, tier and allocation in its
 * location. Two exceptions hold no address of their own:
 *
 * - IPv6, which Azure does not charge for ("Public IPv6 addresses have no
 *   charge"), and the spec counts IPv4 only.
 * - An address allocated from a public IP prefix. The prefix is billed for
 *   its whole block from creation and a derived address adds nothing (the
 *   decision recorded in pricing/index.ts), so counting it here as well
 *   would count it twice: once in the prefix's block and once on its own.
 *   That holds whether the prefix is in this plan or already exists.
 */
export const azurePublicIp: PublicIpRule = (values, unknown) => {
  const region = str(get(values, 'location'));
  if (isIpv6(values)) return { count: 0, estimated: false, warnings: [], priceKey: PRICE_KEYS.azureIpv6, region };
  if (str(get(values, 'public_ip_prefix_id')) || isUnknown(unknown, 'public_ip_prefix_id')) {
    return { count: 0, estimated: false, warnings: [], priceKey: PRICE_KEYS.azurePrefixDerived, region, detail: 'from prefix' };
  }
  return {
    count: 1,
    estimated: false,
    warnings: [],
    priceKey: azurePublicIpPriceKey(str(get(values, 'sku')), str(get(values, 'allocation_method')), str(get(values, 'sku_tier'))),
    region,
  };
};

/**
 * azurerm_public_ip_prefix: every address in the block, `2^(32 - length)`,
 * charged from the moment it exists whether or not any are handed out.
 * IPv6 prefixes cost nothing in the MVP. A prefix carved from a Custom IP
 * Prefix (BYOIP) holds the addresses but Azure does not charge for them.
 */
export const azurePublicIpPrefix: PublicIpRule = (values, unknown) => {
  const region = str(get(values, 'location'));
  if (isIpv6(values)) return { count: 0, estimated: false, warnings: [], priceKey: PRICE_KEYS.azureIpv6, region };
  const declared = get(values, 'prefix_length');
  const lengthUnknown = isUnknown(unknown, 'prefix_length');
  const length = typeof declared === 'number' ? declared : DEFAULT_PREFIX_LENGTH;
  const count = 2 ** (32 - length);
  const byoip = str(get(values, 'custom_ip_prefix_id')) !== null;
  return {
    count,
    estimated: lengthUnknown,
    warnings: [],
    priceKey: byoip ? PRICE_KEYS.azureByoip : azurePrefixPriceKey(str(get(values, 'sku_tier'))),
    region,
    detail: `/${length}${byoip ? ', BYOIP' : ''}`,
  };
};

/**
 * These attach addresses that an azurerm_public_ip or prefix already
 * counted; they hold none of their own.
 */
const holdsNoAddress: PublicIpRule = () => ({ count: 0, estimated: false, warnings: [], priceKey: 'azure:Standard:Static:Regional' });

export const azureRules: [string, PublicIpRule][] = [
  ['azurerm_public_ip', azurePublicIp],
  ['azurerm_public_ip_prefix', azurePublicIpPrefix],
  ['azurerm_lb', holdsNoAddress],
  ['azurerm_nat_gateway', holdsNoAddress],
  ['azurerm_nat_gateway_public_ip_association', holdsNoAddress],
  ['azurerm_nat_gateway_public_ip_prefix_association', holdsNoAddress],
  ['azurerm_application_gateway', holdsNoAddress],
  ['azurerm_bastion_host', holdsNoAddress],
  ['azurerm_firewall', holdsNoAddress],
  ['azurerm_virtual_network_gateway', holdsNoAddress],
];
