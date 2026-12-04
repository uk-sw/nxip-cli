terraform {
  required_providers {
    aws = { source = "hashicorp/aws" }
  }
}
variable "vpc_id" { type = string }
variable "public" { type = bool }
variable "cidr" { type = string }
resource "aws_subnet" "this" {
  vpc_id                  = var.vpc_id
  cidr_block              = var.cidr
  map_public_ip_on_launch = var.public
}
resource "aws_instance" "this" {
  ami           = "ami-0123456789abcdef0"
  instance_type = "t3.micro"
  subnet_id     = aws_subnet.this.id
}
