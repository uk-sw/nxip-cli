terraform {
  required_providers {
    aws = { source = "hashicorp/aws" }
  }
}
resource "aws_vpc" "edge" { cidr_block = "10.9.0.0/16" }
resource "aws_subnet" "public" {
  vpc_id = aws_vpc.edge.id
  cidr_block = "10.9.1.0/24"
  map_public_ip_on_launch = true
}
resource "aws_eip" "edge" { domain = "vpc" }
resource "aws_instance" "edge" {
  ami = "ami-0123456789abcdef0"
  instance_type = "t3.micro"
  subnet_id = aws_subnet.public.id
}
