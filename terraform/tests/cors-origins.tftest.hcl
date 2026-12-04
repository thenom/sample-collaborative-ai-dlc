# Plans the root module with mock providers: no AWS calls. Covers the CORS
# allowlist that the API and the artifacts bucket share (local.cors_origin_list),
# and the identity resources of user-credential file transfers, which reach the
# same bucket from the browser.
mock_provider "aws" {
  mock_data "aws_partition" { defaults = { partition = "aws", dns_suffix = "amazonaws.com" } }
  mock_data "aws_region" { defaults = { region = "us-east-1", name = "us-east-1" } }
  mock_data "aws_availability_zones" {
    defaults = {
      names    = ["us-east-1a", "us-east-1b", "us-east-1c"]
      zone_ids = ["use1-az1", "use1-az2", "use1-az3"]
    }
  }
  mock_data "aws_caller_identity" { defaults = { account_id = "123456789012" } }
}
mock_provider "aws" { alias = "us_east_1" }
mock_provider "aws" { alias = "dns" }
mock_provider "awscc" {}
mock_provider "random" {}
mock_provider "time" {}
mock_provider "docker" {}

# The CloudFront domain is only known after apply; the allowlist needs a value
# during plan.
override_resource {
  target          = module.frontend.aws_cloudfront_distribution.frontend
  override_during = plan
  values          = { domain_name = "d111111abcdef8.cloudfront.net" }
}

run "localhost_allowed_by_default" {
  command = plan

  assert {
    condition = (
      toset(one(aws_s3_bucket_cors_configuration.artifacts.cors_rule).allowed_origins) ==
      toset(["https://d111111abcdef8.cloudfront.net", "http://localhost:5173"])
    ) && local.cors_allowed_origins == "https://d111111abcdef8.cloudfront.net,http://localhost:5173"
    error_message = "By default the allowlist must contain the CloudFront origin and the frontend dev origin."
  }
}

run "localhost_removed_when_disabled" {
  command = plan

  variables {
    cors_allow_localhost = false
  }

  assert {
    condition = (
      toset(one(aws_s3_bucket_cors_configuration.artifacts.cors_rule).allowed_origins) ==
      toset(["https://d111111abcdef8.cloudfront.net"])
    ) && local.cors_allowed_origins == "https://d111111abcdef8.cloudfront.net"
    error_message = "With cors_allow_localhost = false the allowlist must contain only the deployment's own origins."
  }
}

run "file_transfers_presigned_by_default" {
  command = plan

  assert {
    condition = (
      length(aws_iam_openid_connect_provider.file_transfers) == 0 &&
      length(aws_iam_role.file_transfer) == 0 &&
      length(aws_iam_role_policy.file_transfer) == 0
    )
    error_message = "The default presigned mode must create no file transfer identity resources."
  }
}

run "user_credential_file_transfers" {
  command = plan

  variables {
    file_transfer_mode = "user-credentials"
  }

  # The source identity claim attaches the sign-in trigger without SSO.
  override_module {
    target = module.auth.module.sso_token_lambda[0]
    outputs = {
      lambda_function_name = "test-sso-token"
      lambda_function_arn  = "arn:aws:lambda:us-east-1:123456789012:function:test-sso-token"
    }
  }

  override_resource {
    target          = module.auth.aws_cognito_user_pool.main
    override_during = plan
    values          = { id = "us-east-1_Test123", arn = "arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_Test123" }
  }
  override_resource {
    target          = module.auth.aws_cognito_user_pool_client.main
    override_during = plan
    values          = { id = "testwebclient" }
  }
  override_resource {
    target          = module.s3.aws_s3_bucket.artifacts
    override_during = plan
    values          = { arn = "arn:aws:s3:::test-artifacts" }
  }
  override_resource {
    target          = aws_iam_openid_connect_provider.file_transfers
    override_during = plan
    values          = { arn = "arn:aws:iam::123456789012:oidc-provider/cognito-idp.us-east-1.amazonaws.com/us-east-1_Test123" }
  }

  assert {
    condition = (
      aws_iam_openid_connect_provider.file_transfers[0].url == "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test123" &&
      aws_iam_openid_connect_provider.file_transfers[0].client_id_list == toset(["testwebclient"])
    )
    error_message = "The OIDC provider must be the user pool issuer, with the web app client as its audience."
  }

  assert {
    condition = (
      aws_iam_role.file_transfer[0].name == "collaborative-ai-dlc-file-transfer-dev" &&
      aws_iam_role.file_transfer[0].path == var.iam_role_path
    )
    error_message = "The transfer role must follow the platform role naming and path."
  }

  assert {
    condition = jsondecode(aws_iam_role.file_transfer[0].assume_role_policy).Statement == [{
      Effect    = "Allow"
      Principal = { Federated = "arn:aws:iam::123456789012:oidc-provider/cognito-idp.us-east-1.amazonaws.com/us-east-1_Test123" }
      Action    = ["sts:AssumeRoleWithWebIdentity", "sts:SetSourceIdentity"]
      Condition = {
        StringEquals = { "cognito-idp.us-east-1.amazonaws.com/us-east-1_Test123:aud" = "testwebclient" }
        Null         = { "sts:SourceIdentity" = "false" }
      }
    }]
    error_message = "Only web app ID tokens that carry a source identity may assume the transfer role, and only through the user pool provider."
  }

  assert {
    condition = jsondecode(aws_iam_role_policy.file_transfer[0].policy).Statement == [
      {
        Sid    = "Upload"
        Effect = "Allow"
        Action = ["s3:PutObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"]
        Resource = [
          "arn:aws:s3:::test-artifacts/intent-attachments/staging/*",
          "arn:aws:s3:::test-artifacts/discussion-attachments/staging/*",
          "arn:aws:s3:::test-artifacts/custom-rules/*",
          "arn:aws:s3:::test-artifacts/compose-reports/*",
        ]
      },
      {
        Sid    = "Download"
        Effect = "Allow"
        Action = ["s3:GetObject", "s3:GetObjectVersion"]
        Resource = [
          "arn:aws:s3:::test-artifacts/workflow-exports/*",
          "arn:aws:s3:::test-artifacts/custom-rules/*",
          "arn:aws:s3:::test-artifacts/discussion-attachments/*",
          "arn:aws:s3:::test-artifacts/intent-attachments/*",
        ]
      },
    ]
    error_message = "The transfer role may write only upload prefixes and read only download prefixes, with no bucket listing."
  }
}
