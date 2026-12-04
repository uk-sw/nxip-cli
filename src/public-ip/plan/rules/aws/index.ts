import { PRICE_KEYS } from '../../../pricing/index.js';
import type { PublicIpRule } from '../../registry.js';
import { awsEip } from './eip.js';
import { awsInstance } from './instance.js';
import { awsLaunchTemplate } from './launch-template.js';
import { awsLb } from './lb.js';
import { awsSubnet } from './subnet.js';

/**
 * Registered so the registry says these were considered, and hold nothing
 * of their own: a NAT gateway's address is its aws_eip, and an association
 * moves an address that already exists rather than adding one. Counting
 * them would count those addresses twice.
 */
const holdsNoAddress: PublicIpRule = () => ({ count: 0, estimated: false, warnings: [], priceKey: PRICE_KEYS.awsIpv4 });

export const awsRules: [string, PublicIpRule][] = [
  ['aws_eip', awsEip],
  ['aws_instance', awsInstance],
  ['aws_lb', awsLb],
  // aws_alb is the provider's older name for the same resource.
  ['aws_alb', awsLb],
  ['aws_nat_gateway', holdsNoAddress],
  ['aws_eip_association', holdsNoAddress],
  ['aws_subnet', awsSubnet],
  ['aws_default_subnet', awsSubnet],
  ['aws_launch_template', awsLaunchTemplate],
];
