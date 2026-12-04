# Source of ../aws-multi-instance.json. Regenerate with dummy credentials
# (AWS_ACCESS_KEY_ID=x AWS_SECRET_ACCESS_KEY=x); nothing here calls AWS:
#   terraform init && terraform plan -refresh=false -out=plan.bin
#   terraform show -json plan.bin > ../aws-multi-instance.json
terraform {
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
}
provider "aws" {
  region                      = "eu-west-2"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
  skip_region_validation      = true
}
resource "aws_vpc" "main" { cidr_block = "10.0.0.0/16" }
# One module instance per tier: only the public one auto-assigns.
module "tier" {
  source   = "./modules/tier"
  for_each = { public = true, private = false }
  vpc_id   = aws_vpc.main.id
  public   = each.value
  cidr     = each.value ? "10.0.1.0/24" : "10.0.2.0/24"
}
# Two instances of a module with a two-subnet ALB in each.
module "edge" {
  source = "./modules/edge"
  count  = 2
  vpc_id = aws_vpc.main.id
  index  = count.index
}
# Three subnets, an ALB in only two of them by index.
resource "aws_subnet" "p" {
  count      = 3
  vpc_id     = aws_vpc.main.id
  cidr_block = "10.0.${10 + count.index}.0/24"
}
resource "aws_lb" "indexed" {
  name    = "indexed"
  subnets = [aws_subnet.p[0].id, aws_subnet.p[1].id]
}
