import { PRICE_KEYS } from '../../../pricing/index.js';
import type { PublicIpRule } from '../../registry.js';
import { get, isUnknown, str } from '../../values.js';

/**
 * aws_eip: one address. Every Elastic IP is charged, attached or not, since
 * February 2024, so association does not matter here. One drawn from a
 * BYOIP pool (`public_ipv4_pool` set to anything but `amazon`) is still an
 * address but costs nothing. An unknown pool is Amazon's, which is what the
 * provider defaults it to.
 */
export const awsEip: PublicIpRule = (values, unknown) => {
  const pool = str(get(values, 'public_ipv4_pool'));
  const byoip = pool !== null && pool !== 'amazon' && !isUnknown(unknown, 'public_ipv4_pool');
  return {
    count: 1,
    estimated: false,
    warnings: [],
    priceKey: byoip ? PRICE_KEYS.awsByoip : PRICE_KEYS.awsIpv4,
    ...(byoip ? { detail: 'BYOIP' } : {}),
  };
};
