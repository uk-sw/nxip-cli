import { AWS_PUBLIC_IPV4_PRICE, PRICE_KEYS, yearlyUsd } from '../../../pricing/index.js';
import type { PublicIpRule } from '../../registry.js';
import { get, isTrue } from '../../values.js';

/**
 * aws_subnet and aws_default_subnet hold no address themselves, but turning
 * on map_public_ip_on_launch makes every instance launched into them cost
 * money unless it opts out. Warned about when the plan turns it on, not on
 * every plan that touches a subnet where it was already on.
 */
export const awsSubnet: PublicIpRule = (values, _unknown, ctx) => {
  const enabling =
    ctx.side === 'after' && isTrue(get(values, 'map_public_ip_on_launch')) && !isTrue(ctx.change.change.before?.map_public_ip_on_launch);
  return {
    count: 0,
    estimated: false,
    priceKey: PRICE_KEYS.awsIpv4,
    warnings: enabling
      ? [
          {
            code: 'auto_assign_public_ip',
            address: ctx.change.address,
            message: `\`${ctx.change.address}\` enables auto-assign public IPv4. Every instance launched here will cost ~$${yearlyUsd(AWS_PUBLIC_IPV4_PRICE.usdPerIpHour).toFixed(2)}/yr unless it opts out.`,
          },
        ]
      : [],
  };
};
