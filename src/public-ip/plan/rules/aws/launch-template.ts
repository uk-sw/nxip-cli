import { AWS_PUBLIC_IPV4_PRICE, PRICE_KEYS, yearlyUsd } from '../../../pricing/index.js';
import type { PublicIpRule } from '../../registry.js';
import { get, isTrue, objects } from '../../values.js';

/**
 * aws_launch_template holds no address, but a network interface asking for
 * a public one means every instance launched from it holds one. How many
 * instances is an Auto Scaling decision made elsewhere, so this warns
 * rather than guessing a number.
 *
 * The provider models associate_public_ip_address here as a string, so
 * "true" arrives as a string; isTrue accepts both.
 */
export const awsLaunchTemplate: PublicIpRule = (values, _unknown, ctx) => {
  const asks = objects(get(values, 'network_interfaces')).some((ni) => isTrue(ni.associate_public_ip_address));
  return {
    count: 0,
    estimated: false,
    priceKey: PRICE_KEYS.awsIpv4,
    warnings:
      asks && ctx.side === 'after'
        ? [
            {
              code: 'per_instance_public_ip',
              address: ctx.change.address,
              message: `\`${ctx.change.address}\` gives each instance launched from it a public IPv4 address: each one costs ~$${yearlyUsd(AWS_PUBLIC_IPV4_PRICE.usdPerIpHour).toFixed(2)}/yr.`,
            },
          ]
        : [],
  };
};
