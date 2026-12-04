terraform {
  required_providers {
    aws = { source = "hashicorp/aws" }
  }
}
variable "vpc_id" { type = string }
variable "index" { type = number }
resource "aws_subnet" "a" {
  vpc_id     = var.vpc_id
  cidr_block = "10.0.${20 + var.index * 2}.0/24"
}
resource "aws_subnet" "b" {
  vpc_id     = var.vpc_id
  cidr_block = "10.0.${21 + var.index * 2}.0/24"
}
resource "aws_lb" "web" {
  name    = "edge-${var.index}"
  subnets = [aws_subnet.a.id, aws_subnet.b.id]
}
