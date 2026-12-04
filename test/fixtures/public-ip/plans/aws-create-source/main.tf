# Source of ../aws-create.json. Regenerate with dummy credentials in the
# environment (AWS_ACCESS_KEY_ID=x AWS_SECRET_ACCESS_KEY=x): nothing here
# calls AWS, since -refresh=false and every resource is a create.
#   terraform init && terraform plan -refresh=false -out=plan.bin
#   terraform show -json plan.bin > ../aws-create.json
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
resource "aws_subnet" "app_a" {
  vpc_id = aws_vpc.main.id
  cidr_block = "10.0.1.0/24"
  map_public_ip_on_launch = true
}
resource "aws_subnet" "private" {
  vpc_id = aws_vpc.main.id
  cidr_block = "10.0.2.0/24"
}
resource "aws_eip" "bastion" { domain = "vpc" }
resource "aws_eip" "byoip" {
  domain = "vpc"
  public_ipv4_pool = "ipv4pool-ec2-0123456789abcdef0"
}
resource "aws_eip" "nat" { domain = "vpc" }
resource "aws_nat_gateway" "main" {
  allocation_id = aws_eip.nat.id
  subnet_id = aws_subnet.app_a.id
}
resource "aws_instance" "app" {
  ami = "ami-0123456789abcdef0"
  instance_type = "t3.micro"
  subnet_id = aws_subnet.app_a.id
}
resource "aws_instance" "explicit" {
  ami = "ami-0123456789abcdef0"
  instance_type = "t3.micro"
  subnet_id = aws_subnet.private.id
  associate_public_ip_address = true
}
resource "aws_instance" "optout" {
  ami = "ami-0123456789abcdef0"
  instance_type = "t3.micro"
  subnet_id = aws_subnet.app_a.id
  associate_public_ip_address = false
}
resource "aws_instance" "private" {
  ami = "ami-0123456789abcdef0"
  instance_type = "t3.micro"
  subnet_id = aws_subnet.private.id
}
resource "aws_lb" "web" {
  name = "web"
  load_balancer_type = "application"
  subnets = [aws_subnet.app_a.id, aws_subnet.private.id]
}
resource "aws_lb" "internal" {
  name = "internal"
  internal = true
  subnets = [aws_subnet.app_a.id, aws_subnet.private.id]
}
resource "aws_lb" "gwlb" {
  name = "gwlb"
  load_balancer_type = "gateway"
  subnets = [aws_subnet.private.id]
}
resource "aws_eip" "nlb_a" { domain = "vpc" }
resource "aws_lb" "nlb" {
  name = "nlb"
  load_balancer_type = "network"
  subnet_mapping {
    subnet_id = aws_subnet.app_a.id
    allocation_id = aws_eip.nlb_a.id
  }
  subnet_mapping {
    subnet_id = aws_subnet.private.id
  }
}
data "aws_subnets" "found" {
  filter {
    name = "vpc-id"
    values = [aws_vpc.main.id]
  }
}
resource "aws_lb" "unknown_subnets" {
  name = "unknown"
  subnets = data.aws_subnets.found.ids
}
resource "aws_launch_template" "web" {
  name = "web"
  network_interfaces { associate_public_ip_address = true }
}
resource "aws_eip_association" "bastion" {
  allocation_id = aws_eip.bastion.id
  instance_id = aws_instance.private.id
}
module "edge" {
  source = "./modules/edge"
  count = 1
}
