# Pure plan assertions: providers and packaged Lambda modules are mocked.
mock_provider "aws" {
  mock_data "aws_partition" { defaults = { partition = "aws", dns_suffix = "amazonaws.com" } }
  mock_data "aws_region" { defaults = { region = "us-east-1" } }
  mock_data "aws_caller_identity" { defaults = { account_id = "123456789012" } }
}

variables {
  aws_sdk_ua_app_id                        = "test"
  project_name                             = "test"
  environment                              = "test"
  powertools_service_name                  = "test"
  powertools_log_level                     = "INFO"
  powertools_log_event                     = false
  application_url                          = "https://example.test"
  vpc_id                                   = "vpc-test"
  private_subnet_ids                       = ["subnet-test"]
  lambda_vpc_scope                         = "neptune"
  neptune_endpoint                         = "test"
  neptune_cluster_resource_id              = "test"
  dynamodb_table_arns                      = []
  artifacts_bucket_name                    = "test"
  artifacts_bucket_arn                     = "test"
  blocks_table_name                        = "test"
  blocks_table_arn                         = "test"
  aidlc_repo_ref                           = "test"
  cognito_user_pool_id                     = "us-east-1_test"
  cognito_user_pool_arn                    = "arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_test"
  realtime_doc_secret_param_arn            = "test"
  realtime_doc_secret_param_name           = "test"
  agent_credential_grant_secret_param_arn  = "test"
  agent_credential_grant_secret_param_name = "test"
  discussion_locks_table_name              = "test"
  discussion_locks_table_arn               = "test"
  discussion_read_state_table_name         = "test"
  discussion_read_state_table_arn          = "test"
  connections_table_name                   = "test"
  connections_table_arn                    = "test"
  websocket_api_endpoint_https             = "test"
  websocket_execution_arn                  = "test"
  v2_executions_table_name                 = "test"
  v2_executions_table_arn                  = "test"
  yjs_documents_table_name                 = "test"
  yjs_documents_table_arn                  = "test"
  agentcore_runtime_arn                    = "test"
  environment_registry_table_name          = "test"
  environment_registry_table_arn           = "test"
  core_image_digest                        = "test"
  core_runtime_version                     = "test"
  runtime_compatibility_version            = "test"
  access_table_name                        = "test"
  access_table_arn                         = "arn:aws:dynamodb:us-east-1:123456789012:table/access"
  audit_table_name                         = "test"
  audit_table_arn                          = "arn:aws:dynamodb:us-east-1:123456789012:table/audit"
  source_control_bindings_table_arn        = "arn:aws:dynamodb:us-east-1:123456789012:table/bindings"
}

override_module {
  target = module.discussions_lambda
  outputs = {
    lambda_function_arn              = "arn:aws:lambda:us-east-1:123456789012:function:discussions"
    lambda_function_name             = "discussions"
    lambda_cloudwatch_log_group_name = "/aws/lambda/discussions"
  }
}

run "discussion_file_permissions_and_cleanup" {
  command = plan
  module { source = "./modules/api/lambda" }
  plan_options {
    target = [
      aws_iam_role_policy.discussion_attachments,
      aws_iam_role_policy.discussion_attachment_deletion,
      aws_cloudwatch_event_target.discussion_attachment_cleanup,
      aws_cloudwatch_log_metric_filter.discussion_attachment_cleanup_completed,
      aws_cloudwatch_metric_alarm.discussion_attachment_cleanup_errors,
      aws_cloudwatch_metric_alarm.discussion_attachment_cleanup_missed,
    ]
  }
  assert {
    condition = alltrue([for action in [
      "dynamodb:ConditionCheckItem", "dynamodb:PutItem",
      "s3:PutObjectTagging", "s3:PutObjectVersionTagging", "s3:GetObjectVersion",
    ] : contains(flatten([for statement in jsondecode(aws_iam_role_policy.discussion_attachments.policy).Statement : statement.Action]), action)])
    error_message = "Discussion uploads need atomic ownership checks, tagged copies and exact-version reads and retention."
  }
  assert {
    condition = alltrue([for policy in aws_iam_role_policy.discussion_attachment_deletion :
      contains(flatten([for statement in jsondecode(policy.policy).Statement : statement.Action]), "s3:DeleteObjectVersion")
    ])
    error_message = "Both intent and project deletion must purge historical discussion object versions."
  }
  assert {
    condition = alltrue([for statement in jsondecode(aws_iam_role_policy.discussion_attachments.policy).Statement :
      try(
        statement.Resource == "${var.v2_executions_table_arn}/index/GSI3" &&
        statement.Condition["ForAllValues:StringEquals"]["dynamodb:LeadingKeys"] == ["DISCUSSION_ATTACHMENTS"] &&
        statement.Condition.Null["dynamodb:LeadingKeys"] == "false",
        false
      ) if contains(statement.Action, "dynamodb:Query")
    ])
    error_message = "Cleanup must query only the discussion attachment GSI3 partition, not execution or delivery work."
  }
  assert {
    condition = (
      aws_cloudwatch_event_rule.discussion_attachment_cleanup.schedule_expression == "rate(15 minutes)" &&
      jsondecode(aws_cloudwatch_event_target.discussion_attachment_cleanup.input).source == "discussion-attachment-cleanup"
    )
    error_message = "The attachment cleanup dispatcher must receive its scheduled event every fifteen minutes."
  }
  assert {
    condition = (
      aws_cloudwatch_event_target.discussion_attachment_cleanup.retry_policy[0].maximum_retry_attempts == 2 &&
      aws_cloudwatch_metric_alarm.discussion_attachment_cleanup_errors.metric_name == "Errors" &&
      aws_cloudwatch_metric_alarm.discussion_attachment_cleanup_errors.threshold == 1
    )
    error_message = "Failed cleanup deliveries must retry and Lambda failures must trigger an alarm."
  }
  assert {
    condition = (
      aws_cloudwatch_log_metric_filter.discussion_attachment_cleanup_completed.pattern == "{ $.event = \"DiscussionAttachmentCleanupCompleted\" }" &&
      aws_cloudwatch_metric_alarm.discussion_attachment_cleanup_missed.metric_name == "Completed" &&
      aws_cloudwatch_metric_alarm.discussion_attachment_cleanup_missed.evaluation_periods == 2 &&
      aws_cloudwatch_metric_alarm.discussion_attachment_cleanup_missed.period == 900 &&
      aws_cloudwatch_metric_alarm.discussion_attachment_cleanup_missed.treat_missing_data == "breaching"
    )
    error_message = "Ordinary discussion traffic must not hide missing cleanup runs."
  }
}

# The transfer Lambdas and the functions their environments name.
override_module {
  target  = module.source_control_methodology_alias
  outputs = { lambda_alias_arn = "arn:aws:lambda:us-east-1:123456789012:function:source-control:methodology" }
}
override_module {
  target  = module.intents_lambda
  outputs = { lambda_function_name = "intents" }
}
override_module {
  target  = module.projects_lambda
  outputs = { lambda_function_name = "projects" }
}
override_module {
  target  = module.source_control_lambda
  outputs = { lambda_function_name = "source-control" }
}
override_module {
  target  = module.trackers_lambda
  outputs = { lambda_function_name = "trackers" }
}
override_module {
  target  = module.v2_orchestrator_lambda
  outputs = { lambda_function_name = "v2-orchestrator" }
}
override_module {
  target  = module.v2_orchestrator_alias
  outputs = { lambda_alias_name = "live" }
}

# file_transfer_mode: the default presigned mode adds no environment and no
# grant; user-credentials tells the three transfer Lambdas which role to assume
# and lets the trackers and source-control Lambdas write staged imports themselves.
run "presigned_file_transfers_add_nothing" {
  command = plan
  module { source = "./modules/api/lambda" }
  plan_options {
    target = [
      aws_iam_role_policy.trackers_file_transfer,
      module.intents_lambda,
      module.projects_lambda,
      module.discussions_lambda,
    ]
  }
  assert {
    condition = alltrue([for environment in [local.intents_environment, local.projects_environment, local.discussions_environment] :
      !contains(keys(environment), "FILE_TRANSFER_MODE") && !contains(keys(environment), "FILE_TRANSFER_ROLE_ARN")
    ])
    error_message = "Presigned mode must leave the Lambda environments unchanged."
  }
  assert {
    condition     = length(aws_iam_role_policy.trackers_file_transfer) == 0
    error_message = "Presigned mode must not grant the tracker import Lambdas S3 writes."
  }
}

run "user_credential_file_transfers_configure_lambdas" {
  command = plan
  module { source = "./modules/api/lambda" }
  variables {
    file_transfer_mode     = "user-credentials"
    file_transfer_role_arn = "arn:aws:iam::123456789012:role/test-file-transfer-test"
    artifacts_bucket_arn   = "arn:aws:s3:::test-artifacts"
  }
  plan_options {
    target = [
      aws_iam_role_policy.trackers_file_transfer,
      module.intents_lambda,
      module.projects_lambda,
      module.discussions_lambda,
    ]
  }
  assert {
    condition = alltrue([for environment in [local.intents_environment, local.projects_environment, local.discussions_environment] :
      environment.FILE_TRANSFER_MODE == "user-credentials" &&
      environment.FILE_TRANSFER_ROLE_ARN == "arn:aws:iam::123456789012:role/test-file-transfer-test"
    ])
    error_message = "The intents, projects and discussions Lambdas must receive the mode and the transfer role."
  }
  assert {
    condition = keys(aws_iam_role_policy.trackers_file_transfer) == ["source_control", "trackers"] && alltrue([
      for grant in values(aws_iam_role_policy.trackers_file_transfer) : jsondecode(grant.policy).Statement == [{
        Effect   = "Allow"
        Action   = ["s3:PutObject"]
        Resource = "arn:aws:s3:::test-artifacts/intent-attachments/staging/*"
      }]
    ])
    error_message = "The trackers and source-control Lambdas may write only staged intent attachments."
  }
}
