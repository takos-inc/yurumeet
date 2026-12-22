mock_provider "edge" {
  mock_resource "edge_worker" {
    defaults = {
      hostname = "v2-mockworker.apps.takoserver.com"
      url      = "https://v2-mockworker.apps.takoserver.com/"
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

run "oidc_install_wires_native_edge_v2_resources_and_omits_app_url" {
  command = apply

  variables {
    takosumi_accounts_issuer_url = "https://accounts.example.com"
    takosumi_accounts_client_id  = "yurumeet-public-client"
    takosumi_accounts_owner_sub  = "owner-subject-123"
  }

  assert {
    condition     = edge_worker.worker.name == "demo-talk"
    error_message = "Worker name must match project_name."
  }

  assert {
    condition     = length(random_bytes.encryption_key) == 1 && length(random_bytes.session_hash_salt) == 1
    error_message = "Omitting encryption_key and session_hash_salt should allocate one random_bytes resource each."
  }

  assert {
    condition     = edge_worker.worker.private_inputs_wo_version == "1"
    error_message = "Default private_inputs_wo_version must be 1."
  }

  assert {
    condition     = toset(edge_worker.worker.spec.required_secrets) == toset(["ENCRYPTION_KEY", "YURUCOMMU_SESSION_HASH_SALT"])
    error_message = "OIDC-only install must omit AUTH_PASSWORD_HASH from required_secrets."
  }

  assert {
    condition     = !contains(keys(edge_worker.worker.spec.vars), "APP_URL")
    error_message = "APP_URL must be omitted unless var.app_url is set; Yurumeet pins its origin on the first request."
  }

  assert {
    condition = (
      edge_worker.worker.spec.compatibility_date == "2026-07-16" &&
      toset(edge_worker.worker.spec.compatibility_flags) == toset(["global_fetch_strictly_public", "nodejs_compat"]) &&
      edge_worker.worker.spec.vars.YURUCOMMU_RUNTIME_LANE == "cloudflare" &&
      edge_worker.worker.spec.vars.DELIVERY_QUEUE_NAME == "demo-talk-delivery" &&
      edge_worker.worker.spec.vars.DELIVERY_DLQ_NAME == "demo-talk-delivery-dlq" &&
      edge_worker.worker.spec.vars.TAKOSUMI_ACCOUNTS_ISSUER_URL == "https://accounts.example.com" &&
      edge_worker.worker.spec.vars.TAKOSUMI_ACCOUNTS_CLIENT_ID == "yurumeet-public-client" &&
      edge_worker.worker.spec.vars.OIDC_OWNER_SUB == "owner-subject-123"
    )
    error_message = "Native cloudflare lane, queue identities, and Takosumi Accounts OIDC variables must be wired into spec.vars."
  }

  assert {
    condition     = output.launch_url == "https://v2-mockworker.apps.takoserver.com/"
    error_message = "launch_url must expose edge_worker.worker.url."
  }

  assert {
    condition     = output.worker_hostname == "v2-mockworker.apps.takoserver.com"
    error_message = "worker_hostname must expose edge_worker.worker.hostname."
  }

  assert {
    condition     = output.app_url == "https://v2-mockworker.apps.takoserver.com" && output.api_url == "https://v2-mockworker.apps.takoserver.com/api"
    error_message = "app_url and api_url must derive from edge_worker.worker.url when var.app_url is empty."
  }

  assert {
    condition = (
      length(output.edge_resource_ids) == 10 &&
      output.edge_resource_ids.worker == edge_worker.worker.id &&
      output.edge_resource_ids.database == edge_sqlite_database.database.id &&
      output.edge_resource_ids.migration == edge_sqlite_migration.schema.id &&
      edge_worker.worker.spec.bindings.sqlite.DB.resource_uid == edge_sqlite_database.database.id &&
      edge_worker.worker.spec.bindings.kv.KV.resource_uid == edge_kv_namespace.kv.id &&
      edge_worker.worker.spec.bindings.buckets.MEDIA.resource_uid == edge_object_bucket.media.id &&
      edge_worker.worker.spec.bindings.queues.DELIVERY_QUEUE.resource_uid == edge_queue.delivery.id &&
      edge_worker.worker.spec.bindings.queues.DELIVERY_DLQ.resource_uid == edge_queue.delivery_dlq.id &&
      edge_sqlite_migration.schema.spec.database.resource_uid == edge_sqlite_database.database.id &&
      edge_queue_consumer.delivery.spec.worker.resource_uid == edge_worker.worker.id &&
      edge_queue_consumer.delivery.spec.dead_letter_queue.resource_uid == edge_queue.delivery_dlq.id &&
      edge_queue_consumer.delivery_dlq.spec.queue.resource_uid == edge_queue.delivery_dlq.id &&
      edge_cron_trigger.retention.spec.worker.resource_uid == edge_worker.worker.id &&
      edge_cron_trigger.retention.spec.cron == "0 * * * *"
    )
    error_message = "All 10 Edge 2.0.0 resources must wire their Host-assigned .id values."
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
    condition     = toset(edge_worker.worker.spec.required_secrets) == toset(["AUTH_PASSWORD_HASH", "ENCRYPTION_KEY", "YURUCOMMU_SESSION_HASH_SALT"])
    error_message = "CLI password install must declare AUTH_PASSWORD_HASH in required_secrets."
  }

  assert {
    condition     = edge_worker.worker.spec.vars.APP_URL == "https://talk.example.com"
    error_message = "Explicit var.app_url must be forwarded into APP_URL."
  }
}

run "rotating_private_inputs_version_updates_worker_in_place" {
  command = plan

  variables {
    auth_password_hash     = "correct-horse-battery-staple"
    private_inputs_version = "2"
  }

  assert {
    condition     = edge_worker.worker.private_inputs_wo_version == "2"
    error_message = "private_inputs_wo_version must reflect var.private_inputs_version."
  }

  assert {
    condition     = edge_worker.worker.name == "demo-talk"
    error_message = "Worker/2.0.0 rotates secrets in place without changing the Resource name."
  }
}

run "rejects_install_without_sign_in_method" {
  command = plan

  expect_failures = [
    edge_worker.worker,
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
