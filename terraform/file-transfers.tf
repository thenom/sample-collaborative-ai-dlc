# =============================================================================
# User-credential file transfers (file_transfer_mode = "user-credentials")
#
# For each upload or download, the API Lambda exchanges the caller's own Cognito
# ID token for temporary credentials with AssumeRoleWithWebIdentity, passing a
# session policy for the one object. The browser signs the S3 request itself
# (SigV4 Authorization header), and STS sets the session's source identity from
# the token's https://aws.amazon.com/source_identity claim (added by the
# pre-token-generation trigger), so S3 data events name the user.
#
# Nothing here exists in the default presigned mode.
# =============================================================================

locals {
  user_credential_file_transfers = var.file_transfer_mode == "user-credentials"

  # The user pool's OIDC issuer without the scheme: the IAM provider name, and
  # the prefix of its condition keys.
  file_transfer_token_issuer = "cognito-idp.${var.aws_region}.${local.dns_suffix}/${module.auth.user_pool_id}"

  file_transfer_upload_prefixes = [
    "intent-attachments/staging/*",
    "discussion-attachments/staging/*",
    "custom-rules/*",
    "compose-reports/*",
  ]
  file_transfer_download_prefixes = [
    "workflow-exports/*",
    "custom-rules/*",
    "discussion-attachments/*",
    "intent-attachments/*",
  ]
}

resource "aws_iam_openid_connect_provider" "file_transfers" {
  count = local.user_credential_file_transfers ? 1 : 0

  url = "https://${local.file_transfer_token_issuer}"
  # The aud claim of the ID tokens the web application sends.
  client_id_list = [module.auth.user_pool_client_id]
}

resource "aws_iam_role" "file_transfer" {
  count = local.user_credential_file_transfers ? 1 : 0

  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-file-transfer-${var.environment}"

  # Only the web app client's ID tokens (access tokens carry no aud claim), and
  # only with a source identity, so every session names its user.
  # sts:SetSourceIdentity is required because the token carries the claim.
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Federated = aws_iam_openid_connect_provider.file_transfers[0].arn }
      Action    = ["sts:AssumeRoleWithWebIdentity", "sts:SetSourceIdentity"]
      Condition = {
        StringEquals = { "${local.file_transfer_token_issuer}:aud" = module.auth.user_pool_client_id }
        Null         = { "sts:SourceIdentity" = "false" }
      }
    }]
  })
}

# The ceiling for every transfer. Each session is narrowed further to one object
# by the session policy the Lambda passes after authorizing the caller.
resource "aws_iam_role_policy" "file_transfer" {
  count = local.user_credential_file_transfers ? 1 : 0

  name = "artifact-file-transfers"
  role = aws_iam_role.file_transfer[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "Upload"
        Effect   = "Allow"
        Action   = ["s3:PutObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"]
        Resource = [for prefix in local.file_transfer_upload_prefixes : "${module.s3.artifacts_bucket_arn}/${prefix}"]
      },
      {
        Sid      = "Download"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:GetObjectVersion"]
        Resource = [for prefix in local.file_transfer_download_prefixes : "${module.s3.artifacts_bucket_arn}/${prefix}"]
      },
    ]
  })
}
