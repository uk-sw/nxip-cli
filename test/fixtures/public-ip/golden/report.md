# Public IPv4 addresses

_List-price estimates, not your bill. AWS $0.005/IP-hour, checked 2026-12-04; Azure prices from 2026-01-01 (bundled table)._

| Cloud | Addresses | Per month | Per year |
|---|---:|---:|---:|
| AWS | 4 | $14.60 | $175.20 |
| Azure | 17 | $73.73 | $884.76 |
| **Total** | **21** | **$88.33** | **$1,059.96** |

## Findings

| Finding | Resource | Saving per month | Detail |
|---|---|---:|---|
| underused_prefix | `big` | $61.32 | Prefix big (20.2.0.0/28) in uksouth has 1 of 16 addresses allocated (6.3%), and every address in it is charged. |
| idle_ip | `spare` | $3.65 | 20.0.0.1 (spare) in uksouth is not attached to anything. Release it if nothing needs it. |
| idle_ip | `eipalloc-0a1` | $3.65 | 18.130.0.1 (eipalloc-0a1) in eu-west-2 is not attached to anything. Release it if nothing needs it. |
| ip_on_stopped_resource | `eipalloc-0b2` | $3.65 | 18.130.0.2 (eipalloc-0b2) in eu-west-2 is attached to EC2 instance i-0abc, which is stopped, and is still charged. |
| auto_assign_public_ip | `subnet-1` | n/a | subnet-1 in us-east-1 (default VPC) gives every instance launched into it a public IPv4 address (1 attached now). |
| auto_assign_public_ip | `subnet-2` | n/a | subnet-2 in us-east-1 gives every instance launched into it a public IPv4 address (0 attached now). |

## By owner

| Owner | Addresses | Per month |
|---|---:|---:|
| networks | 16 | $70.08 |
| untagged | 3 | $10.95 |
| payments | 1 | $3.65 |
| data | 1 | $3.65 |

## Addresses

| Cloud | Scope | Region | Address | Kind | Resource | Attached to | Status | Owner | Per month |
|---|---|---|---|---|---|---|---|---|---:|
| AWS | 111122223333 | eu-west-2 | 18.130.0.1 | eip | `eipalloc-0a1` |  | idle | payments | $3.65 |
| AWS | 111122223333 | eu-west-2 | 18.130.0.2 | eip | `eipalloc-0b2` | EC2 instance i-0abc | on stopped resource | data | $3.65 |
| AWS | 111122223333 | us-east-1 | 3.8.0.1 | auto_assigned | `eni-0c3` | EC2 instance i-0def | in use | untagged | $3.65 |
| AWS | 111122223333 | us-east-1 | 35.176.0.1 | service_managed | `eni-0d4` | ALB app/web\|prod/1 | in use | untagged | $3.65 |
| Azure | sub-1 | uksouth | 20.0.0.1 | azure_public_ip | `spare` |  | idle | untagged | $3.65 |

## Public IP prefixes

| Scope | Region | Prefix | CIDR | Allocated | Used | Owner | Per month |
|---|---|---|---|---:|---:|---|---:|
| sub-1 | uksouth | `big` | 20.2.0.0/28 | 1 of 16 | 6.3% | networks | $70.08 |

## Not read

- aws ap-east-1: Access denied.

Stop new ones arriving unreviewed: the nxip PR Action shows the public IP cost of a Terraform change before apply. https://nx-ip.com/docs/terraform-pr-reviews
