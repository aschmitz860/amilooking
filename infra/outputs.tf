output "url" {
  value = local.public_url
}

output "instance_id" {
  value = aws_instance.server.id
}

output "bucket" {
  value = aws_s3_bucket.media.bucket
}

output "user_pool_id" {
  value = aws_cognito_user_pool.team.id
}

output "region" {
  value = var.region
}
