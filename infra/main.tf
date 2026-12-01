terraform {
  required_version = ">= 1.5"
  required_providers {
    aws     = { source = "hashicorp/aws", version = "~> 5.70" }
    random  = { source = "hashicorp/random", version = "~> 3.6" }
    archive = { source = "hashicorp/archive", version = "~> 2.6" }
  }
}

provider "aws" {
  region = var.region
  default_tags {
    tags = merge({ Project = var.name }, var.tags)
  }
}

data "aws_caller_identity" "me" {}

resource "random_id" "suffix" {
  byte_length = 3
}

resource "random_password" "session" {
  length  = 48
  special = false
}

resource "random_password" "origin" {
  length  = 32
  special = false
}

locals {
  id         = "${var.name}-${random_id.suffix.hex}"
  ssm_prefix = "/${var.name}/"
  public_url = "https://${aws_cloudfront_distribution.app.domain_name}"
}

# ---------------- storage: uploads (expire) and deploy bundles ----------------

resource "aws_s3_bucket" "media" {
  bucket        = local.id
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "media" {
  bucket                  = aws_s3_bucket.media.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_lifecycle_configuration" "media" {
  bucket = aws_s3_bucket.media.id
  rule {
    id     = "expire-uploads"
    status = "Enabled"
    filter { prefix = "uploads/" }
    expiration { days = var.upload_retention_days }
    abort_incomplete_multipart_upload { days_after_initiation = 2 }
  }
}

resource "aws_s3_bucket_cors_configuration" "media" {
  bucket = aws_s3_bucket.media.id
  cors_rule {
    allowed_methods = ["PUT"]
    allowed_origins = [local.public_url]
    allowed_headers = ["*"]
    expose_headers  = ["ETag"]
    max_age_seconds = 3600
  }
}

# ---------------- GPU server ----------------

data "aws_vpc" "default" {
  default = true
}

data "aws_subnet" "az" {
  vpc_id            = data.aws_vpc.default.id
  availability_zone = var.availability_zone
  default_for_az    = true
}

data "aws_ssm_parameter" "ami" {
  name = "/aws/service/deeplearning/ami/x86_64/base-oss-nvidia-driver-gpu-ubuntu-24.04/latest/ami-id"
}

data "aws_ec2_managed_prefix_list" "cloudfront" {
  name = "com.amazonaws.global.cloudfront.origin-facing"
}

resource "aws_security_group" "server" {
  name        = "${local.id}-server"
  description = "amilooking: HTTP from CloudFront only"
  vpc_id      = data.aws_vpc.default.id
  ingress {
    description     = "CloudFront"
    from_port       = 80
    to_port         = 80
    protocol        = "tcp"
    prefix_list_ids = [data.aws_ec2_managed_prefix_list.cloudfront.id]
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_iam_role" "server" {
  name = "${local.id}-server"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "ec2.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy_attachment" "ssm_core" {
  role       = aws_iam_role.server.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_role_policy" "server" {
  role = aws_iam_role.server.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"],
      Resource = "${aws_s3_bucket.media.arn}/*" },
      { Effect = "Allow", Action = ["s3:ListBucket"], Resource = aws_s3_bucket.media.arn },
      { Effect = "Allow", Action = ["ssm:GetParameters", "ssm:GetParameter"],
      Resource = "arn:aws:ssm:${var.region}:${data.aws_caller_identity.me.account_id}:parameter${local.ssm_prefix}*" },
    ]
  })
}

resource "aws_iam_instance_profile" "server" {
  name = "${local.id}-server"
  role = aws_iam_role.server.name
}

resource "aws_instance" "server" {
  ami                                  = data.aws_ssm_parameter.ami.value
  instance_type                        = var.instance_type
  subnet_id                            = data.aws_subnet.az.id
  vpc_security_group_ids               = [aws_security_group.server.id]
  iam_instance_profile                 = aws_iam_instance_profile.server.name
  instance_initiated_shutdown_behavior = "stop"
  user_data = templatefile("${path.module}/user_data.sh", {
    bucket       = aws_s3_bucket.media.bucket, region = var.region, ssm_prefix = local.ssm_prefix,
    idle_minutes = var.idle_minutes, max_hours = var.max_uptime_hours
  })
  root_block_device {
    volume_type = "gp3"
    volume_size = var.disk_gb
    encrypted   = true
  }
  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 2
  }
  tags = { Name = local.id }
  lifecycle {
    # user_data only runs on first boot; changing it shouldn't restart a running server.
    ignore_changes = [ami, user_data]
  }
}

resource "aws_eip" "server" {
  instance = aws_instance.server.id
  domain   = "vpc"
}

# ---------------- wake-up Lambda (CloudFront fallback while the server is stopped) ----------------

data "archive_file" "wake" {
  type        = "zip"
  output_path = "${path.module}/.build/wake.zip"
  source {
    content  = file("${path.module}/lambda/wake.py")
    filename = "wake.py"
  }
  source {
    content  = file("${path.module}/../cloud_auth.py")
    filename = "cloud_auth.py"
  }
}

resource "aws_iam_role" "wake" {
  name = "${local.id}-wake"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "lambda.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy_attachment" "wake_logs" {
  role       = aws_iam_role.wake.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "wake" {
  role = aws_iam_role.wake.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "ec2:StartInstances", Resource = aws_instance.server.arn },
      { Effect = "Allow", Action = "ec2:DescribeInstances", Resource = "*" },
      { Effect = "Allow", Action = ["ssm:GetParameters"],
      Resource = "arn:aws:ssm:${var.region}:${data.aws_caller_identity.me.account_id}:parameter${local.ssm_prefix}*" },
    ]
  })
}

resource "aws_lambda_function" "wake" {
  function_name    = "${local.id}-wake"
  role             = aws_iam_role.wake.arn
  runtime          = "python3.12"
  handler          = "wake.handler"
  filename         = data.archive_file.wake.output_path
  source_code_hash = data.archive_file.wake.output_base64sha256
  timeout          = 15
  memory_size      = 256
  environment {
    variables = { AMILOOKING_SSM_PREFIX = local.ssm_prefix }
  }
}

# An HTTP API rather than a Lambda function URL: some AWS organizations deny function URLs by policy.
# Payload format 2.0 is the same event shape a function URL sends.
resource "aws_apigatewayv2_api" "wake" {
  name          = "${local.id}-wake"
  protocol_type = "HTTP"
}

resource "aws_apigatewayv2_integration" "wake" {
  api_id                 = aws_apigatewayv2_api.wake.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.wake.invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_route" "wake" {
  api_id    = aws_apigatewayv2_api.wake.id
  route_key = "$default"
  target    = "integrations/${aws_apigatewayv2_integration.wake.id}"
}

resource "aws_apigatewayv2_stage" "wake" {
  api_id      = aws_apigatewayv2_api.wake.id
  name        = "$default"
  auto_deploy = true
}

resource "aws_lambda_permission" "wake" {
  statement_id  = "apigw"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.wake.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.wake.execution_arn}/*/*"
}

# ---------------- CloudFront ----------------

locals {
  caching_disabled       = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"
  all_viewer_except_host = "b689b0a8-53d0-40ab-baf2-68738e2966ac"
  wake_domain            = replace(aws_apigatewayv2_api.wake.api_endpoint, "https://", "")
}

resource "aws_cloudfront_distribution" "app" {
  enabled         = true
  comment         = "amilooking"
  price_class     = "PriceClass_100"
  is_ipv6_enabled = true

  origin {
    origin_id           = "server"
    domain_name         = aws_eip.server.public_dns
    connection_attempts = 1
    connection_timeout  = 3
    custom_origin_config {
      http_port                = 80
      https_port               = 443
      origin_protocol_policy   = "http-only"
      origin_ssl_protocols     = ["TLSv1.2"]
      origin_read_timeout      = 60
      origin_keepalive_timeout = 30
    }
    custom_header {
      name  = "X-Origin-Secret"
      value = random_password.origin.result
    }
  }

  origin {
    origin_id   = "wake"
    domain_name = local.wake_domain
    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
    custom_header {
      name  = "X-Origin-Secret"
      value = random_password.origin.result
    }
  }

  origin_group {
    origin_id = "server-or-wake"
    failover_criteria {
      status_codes = [500, 502, 503, 504]
    }
    member { origin_id = "server" }
    member { origin_id = "wake" }
  }

  # Origin groups only allow GET/HEAD/OPTIONS, so API writes go straight to the server; the web app treats a
  # gateway error there as "asleep" and reloads into the wake page.
  ordered_cache_behavior {
    path_pattern             = "/api/*"
    target_origin_id         = "server"
    viewer_protocol_policy   = "redirect-to-https"
    allowed_methods          = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods           = ["GET", "HEAD"]
    cache_policy_id          = local.caching_disabled
    origin_request_policy_id = local.all_viewer_except_host
    compress                 = true
  }

  default_cache_behavior {
    target_origin_id         = "server-or-wake"
    viewer_protocol_policy   = "redirect-to-https"
    allowed_methods          = ["GET", "HEAD", "OPTIONS"]
    cached_methods           = ["GET", "HEAD"]
    cache_policy_id          = local.caching_disabled
    origin_request_policy_id = local.all_viewer_except_host
    compress                 = true
  }

  dynamic "custom_error_response" {
    for_each = [500, 502, 503, 504]
    content {
      error_code            = custom_error_response.value
      error_caching_min_ttl = 0
    }
  }

  restrictions {
    geo_restriction { restriction_type = "none" }
  }

  viewer_certificate {
    cloudfront_default_certificate = true
  }
}

# ---------------- Cognito ----------------

resource "aws_cognito_user_pool" "team" {
  name                     = local.id
  username_attributes      = ["email"]
  auto_verified_attributes = ["email"]
  admin_create_user_config {
    allow_admin_create_user_only = true
    invite_message_template {
      email_subject = "Your amilooking account"
      email_message = "You've been invited to amilooking, the take-review tool. Sign in at ${local.public_url} with your email {username} and the temporary password {####} (you'll choose a new one)."
      sms_message   = "amilooking: user {username}, temporary password {####}"
    }
  }
  password_policy {
    minimum_length                   = 12
    require_lowercase                = true
    require_uppercase                = false
    require_numbers                  = true
    require_symbols                  = false
    temporary_password_validity_days = 7
  }
  account_recovery_setting {
    recovery_mechanism {
      name     = "verified_email"
      priority = 1
    }
  }
}

resource "aws_cognito_user_pool_domain" "team" {
  domain       = local.id
  user_pool_id = aws_cognito_user_pool.team.id
}

resource "aws_cognito_user_pool_client" "app" {
  name                                 = "amilooking"
  user_pool_id                         = aws_cognito_user_pool.team.id
  generate_secret                      = true
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["openid", "email"]
  supported_identity_providers         = ["COGNITO"]
  callback_urls                        = ["${local.public_url}/auth/callback"]
  logout_urls                          = ["${local.public_url}/auth/signed-out"]
  explicit_auth_flows                  = ["ALLOW_REFRESH_TOKEN_AUTH", "ALLOW_USER_SRP_AUTH"]
}

# ---------------- runtime settings, read by the server and the Lambda ----------------

locals {
  params = {
    public_url     = local.public_url
    cognito_domain = "${aws_cognito_user_pool_domain.team.domain}.auth.${var.region}.amazoncognito.com"
    client_id      = aws_cognito_user_pool_client.app.id
    client_secret  = aws_cognito_user_pool_client.app.client_secret
    session_secret = random_password.session.result
    origin_secret  = random_password.origin.result
    media_bucket   = aws_s3_bucket.media.bucket
    instance_id    = aws_instance.server.id
  }
}

resource "aws_ssm_parameter" "cfg" {
  for_each = local.params
  name     = "${local.ssm_prefix}${each.key}"
  type     = "SecureString"
  value    = each.value
}
