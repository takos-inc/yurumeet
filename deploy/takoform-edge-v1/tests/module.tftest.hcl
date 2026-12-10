mock_provider "edge" {
  mock_resource "edge_worker_endpoint" {
    defaults = {
      hostname = "v1-mockendpoint.apps.takoserver.com"
      url      = "https://v1-mockendpoint.apps.takoserver.com/"
    }
  }
}

mock_provider "random" {
  mock_resource "random_bytes" {
    defaults = {
      hex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    }
  }
}

variables {
  project_name           = "demo-talk"
  worker_manifest_url    = "https://artifacts.example.com/yurumeet/worker-manifest.json"
  worker_manifest_sha256 = "1111111111111111111111111111111111111111111111111111111111111111"
  schema_manifest_url    = "https://artifacts.example.com/yurumeet/schema-manifest.json"
  schema_manifest_sha256 = "2222222222222222222222222222222222222222222222222222222222222222"
}

run "oidc_install_orders_endpoint_after_deployment_and_omits_app_url" {
  command = apply

  variables {
    takosumi_accounts_issuer_url = "https://accounts.example.com"
    takosumi_accounts_client_id  = "yurumeet-public-client"
    takosumi_accounts_owner_sub  = "owner-subject-123"
  }

  assert {
    condition     = edge_module_worker.worker.name == "demo-talk"
    error_message = "ModuleWorker name must match project_name."
  }

  assert {
    condition     = length(random_bytes.encryption_key) == 1 && length(random_bytes.session_hash_salt) == 1
    error_message = "Omitting encryption_key and session_hash_salt should allocate one random_bytes resource each."
  }

  assert {
    condition     = edge_worker_version.worker.private_inputs_wo_version == "1"
    error_message = "Default private_inputs_wo_version must be 1."
  }

  assert {
    condition     = toset(edge_worker_version.worker.spec.required_sensitive_vars) == toset(["ENCRYPTION_KEY", "YURUCOMMU_SESSION_HASH_SALT"])
    error_message = "OIDC-only install must omit AUTH_PASSWORD_HASH from required_sensitive_vars."
  }

  assert {
    condition     = !contains(keys(jsondecode(edge_worker_version.worker.spec.vars_json)), "APP_URL")
    error_message = "APP_URL must not be wired from edge_worker_endpoint into WorkerVersion; Yurumeet pins origin on first request unless var.app_url is set."
  }

  assert {
    condition = (
      jsondecode(edge_worker_version.worker.spec.vars_json).YURUCOMMU_RUNTIME_LANE == "portable" &&
      jsondecode(edge_worker_version.worker.spec.vars_json).DELIVERY_QUEUE_NAME == "demo-talk-delivery" &&
      jsondecode(edge_worker_version.worker.spec.vars_json).DELIVERY_DLQ_NAME == "demo-talk-delivery-dlq" &&
      jsondecode(edge_worker_version.worker.spec.vars_json).TAKOSUMI_ACCOUNTS_ISSUER_URL == "https://accounts.example.com" &&
      jsondecode(edge_worker_version.worker.spec.vars_json).TAKOSUMI_ACCOUNTS_CLIENT_ID == "yurumeet-public-client" &&
      jsondecode(edge_worker_version.worker.spec.vars_json).OIDC_OWNER_SUB == "owner-subject-123"
    )
    error_message = "Portable lane, queue identities, and Takosumi Accounts OIDC variables must be wired into vars_json."
  }

  assert {
    condition     = output.launch_url == "https://v1-mockendpoint.apps.takoserver.com/"
    error_message = "launch_url must expose edge_worker_endpoint.worker.url."
  }

  assert {
    condition     = output.app_url == "https://v1-mockendpoint.apps.takoserver.com" && output.api_url == "https://v1-mockendpoint.apps.takoserver.com/api"
    error_message = "app_url and api_url must derive from edge_worker_endpoint.worker.url when var.app_url is empty."
  }

  assert {
    condition     = length(edge_worker_version.worker.name) <= 128
    error_message = "WorkerVersion resource name must stay within the 128-character Edge limit."
  }

  assert {
    condition = (
      length(output.edge_resource_ids) == 15 &&
      output.edge_resource_ids.worker == edge_module_worker.worker.id &&
      output.edge_resource_ids.worker_endpoint == edge_worker_endpoint.worker.id &&
      output.edge_resource_ids.database == edge_sqlite_database.database.id &&
      edge_worker_endpoint.worker.spec.worker.resource_uid == edge_module_worker.worker.id &&
      one(edge_worker_deployment.worker.spec.versions).worker_version.resource_uid == edge_worker_version.worker.id &&
      one(edge_worker_deployment.worker.spec.versions).weight == 10000 &&
      edge_worker_version.worker.spec.bundle.resource_uid == edge_worker_bundle.worker.id &&
      one(edge_worker_version.worker.spec.sqlite_bindings).resource.resource_uid == edge_sqlite_database.database.id &&
      edge_sqlite_migration_application.schema.spec.database.resource_uid == edge_sqlite_database.database.id &&
      edge_sqlite_migration_application.schema.spec.migration_set.resource_uid == edge_sqlite_migration_set.schema.id &&
      edge_queue_consumer.delivery.spec.dead_letter_queue.resource_uid == edge_at_least_once_queue.delivery_dlq.id &&
      edge_queue_consumer.delivery_dlq.spec.queue.resource_uid == edge_at_least_once_queue.delivery_dlq.id &&
      edge_worker_cron_trigger.retention.spec.cron == "0 * * * *"
    )
    error_message = "All 15 Edge 1.0.0 resources must wire their Host-assigned .id values and deployment weights."
  }
}

run "cli_password_install_supports_explicit_secrets_and_optional_app_url" {
  command = plan

  variables {
    app_url            = "https://talk.example.com"
    auth_password_hash = "correct-horse-battery-staple"
    encryption_key     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    session_hash_salt  = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  }

  assert {
    condition     = length(random_bytes.encryption_key) == 0 && length(random_bytes.session_hash_salt) == 0
    error_message = "Explicit encryption_key and session_hash_salt must not create random_bytes resources in state."
  }

  assert {
    condition     = toset(edge_worker_version.worker.spec.required_sensitive_vars) == toset(["AUTH_PASSWORD_HASH", "ENCRYPTION_KEY", "YURUCOMMU_SESSION_HASH_SALT"])
    error_message = "CLI password install must declare AUTH_PASSWORD_HASH in required_sensitive_vars."
  }

  assert {
    condition     = jsondecode(edge_worker_version.worker.spec.vars_json).APP_URL == "https://talk.example.com"
    error_message = "Explicit var.app_url must be forwarded into APP_URL."
  }
}

run "rotating_private_inputs_version_changes_worker_version_name" {
  command = plan

  variables {
    auth_password_hash     = "correct-horse-battery-staple"
    private_inputs_version = "2"
  }

  assert {
    condition     = edge_worker_version.worker.private_inputs_wo_version == "2"
    error_message = "private_inputs_wo_version must reflect var.private_inputs_version."
  }

  assert {
    condition     = startswith(edge_worker_version.worker.name, "demo-talk-ver-") && length(edge_worker_version.worker.name) <= 128 && edge_worker_version.worker.name != "demo-talk-ver-${substr(sha256(jsonencode({ bindings = { bucket = { MEDIA = "demo-talk-media" }, kv = { KV = "demo-talk-kv" }, queue = { DELIVERY_DLQ = "demo-talk-delivery-dlq", DELIVERY_QUEUE = "demo-talk-delivery" }, sqlite = { DB = "demo-talk-db" } }, bundle = substr(sha256(jsonencode({ sha256 = var.worker_manifest_sha256, url = var.worker_manifest_url })), 0, 16), handlers = ["fetch", "queue", "scheduled"], private_inputs_version = "1", private_names = ["AUTH_PASSWORD_HASH", "ENCRYPTION_KEY", "YURUCOMMU_SESSION_HASH_SALT"], schema = substr(sha256(jsonencode({ sha256 = var.schema_manifest_sha256, url = var.schema_manifest_url })), 0, 16), vars = { DELIVERY_DLQ_NAME = "demo-talk-delivery-dlq", DELIVERY_QUEUE_NAME = "demo-talk-delivery", YURUCOMMU_RUNTIME_LANE = "portable" } })), 0, 16)}"
    error_message = "Bumping private_inputs_version must produce a distinct WorkerVersion name for create_before_destroy rotation."
  }
}

run "rejects_install_without_sign_in_method" {
  command = plan

  expect_failures = [
    edge_worker_version.worker,
  ]
}

run "rejects_private_or_redirect_unsafe_artifact_url" {
  command = plan

  variables {
    auth_password_hash  = "correct-horse-battery-staple"
    worker_manifest_url = "https://artifacts.localhost/worker-manifest.json"
  }

  expect_failures = [
    var.worker_manifest_url,
  ]
}
