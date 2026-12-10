terraform {
  required_version = ">= 1.11.0"

  required_providers {
    edge = {
      source  = "registry.opentofu.org/takos-inc/edge"
      version = "~> 1.0"
    }
    random = {
      source  = "registry.opentofu.org/hashicorp/random"
      version = "= 3.9.0"
    }
  }
}

locals {
  worker_artifact = {
    url    = var.worker_manifest_url
    sha256 = var.worker_manifest_sha256
  }
  schema_artifact = {
    url    = var.schema_manifest_url
    sha256 = var.schema_manifest_sha256
  }

  delivery_queue_name = "${var.project_name}-delivery"
  delivery_dlq_name   = "${var.project_name}-delivery-dlq"

  has_oidc                 = var.takosumi_accounts_issuer_url != "" && var.takosumi_accounts_client_id != ""
  effective_oidc_owner_sub = var.takosumi_accounts_owner_sub != "" ? var.takosumi_accounts_owner_sub : var.oidc_owner_sub
  push_gateway_host        = try(regex("^https://([^/:?#]+)", var.notification_push_gateway_url)[0], "")

  # Only boolean presence flags (never secret bytes) are unwrapped with
  # nonsensitive() so resource counts, required_sensitive_vars, and version
  # naming stay known without leaking secret values.
  has_encryption_key_var = nonsensitive(var.encryption_key != "")
  has_session_salt_var   = nonsensitive(var.session_hash_salt != "")
  has_auth_password      = nonsensitive(var.auth_password_hash != "")
  has_push_gateway_token = nonsensitive(var.notification_push_gateway_token != "")

  encryption_key    = local.has_encryption_key_var ? var.encryption_key : random_bytes.encryption_key[0].hex
  session_hash_salt = local.has_session_salt_var ? var.session_hash_salt : random_bytes.session_hash_salt[0].hex

  worker_handlers = ["fetch", "queue", "scheduled"]

  # APP_URL is intentionally omitted unless explicitly supplied by var.app_url:
  # WorkerEndpoint/1.0.0 requires an active WorkerDeployment before creation,
  # and Yurumeet establishes and pins its public origin on the first request.
  worker_vars = merge(
    {
      YURUCOMMU_RUNTIME_LANE = "portable"
      DELIVERY_QUEUE_NAME    = local.delivery_queue_name
      DELIVERY_DLQ_NAME      = local.delivery_dlq_name
    },
    var.app_url != "" ? { APP_URL = var.app_url } : {},
    local.has_oidc ? {
      TAKOSUMI_ACCOUNTS_ISSUER_URL = var.takosumi_accounts_issuer_url
      TAKOSUMI_ACCOUNTS_CLIENT_ID  = var.takosumi_accounts_client_id
    } : {},
    local.has_oidc && var.takosumi_accounts_redirect_uri != "" ? {
      TAKOSUMI_ACCOUNTS_REDIRECT_URI = var.takosumi_accounts_redirect_uri
    } : {},
    local.effective_oidc_owner_sub != "" ? { OIDC_OWNER_SUB = local.effective_oidc_owner_sub } : {},
    var.oidc_allowed_subs != "" ? { OIDC_ALLOWED_SUBS = var.oidc_allowed_subs } : {},
    local.effective_oidc_owner_sub == "" && var.allow_unpinned_owner_claim ? { ALLOW_UNPINNED_OWNER_CLAIM = "true" } : {},
    var.notification_push_gateway_url != "" ? {
      YURUCOMMU_NOTIFICATION_PUSH_GATEWAY_URL           = var.notification_push_gateway_url
      YURUCOMMU_NOTIFICATION_PUSH_GATEWAY_ALLOWED_HOSTS = local.push_gateway_host
    } : {},
  )

  worker_private_names = sort(concat(
    ["ENCRYPTION_KEY", "YURUCOMMU_SESSION_HASH_SALT"],
    local.has_auth_password ? ["AUTH_PASSWORD_HASH"] : [],
    local.has_push_gateway_token ? ["YURUCOMMU_NOTIFICATION_PUSH_GATEWAY_TOKEN"] : [],
  ))

  worker_private_inputs = merge(
    {
      ENCRYPTION_KEY              = local.encryption_key
      YURUCOMMU_SESSION_HASH_SALT = local.session_hash_salt
    },
    local.has_auth_password ? {
      AUTH_PASSWORD_HASH = var.auth_password_hash
    } : {},
    local.has_push_gateway_token ? {
      YURUCOMMU_NOTIFICATION_PUSH_GATEWAY_TOKEN = var.notification_push_gateway_token
    } : {},
  )

  bindings = {
    sqlite = { DB = "${var.project_name}-db" }
    kv     = { KV = "${var.project_name}-kv" }
    bucket = { MEDIA = "${var.project_name}-media" }
    queue = {
      DELIVERY_QUEUE = local.delivery_queue_name
      DELIVERY_DLQ   = local.delivery_dlq_name
    }
  }

  worker_bundle_revision = substr(sha256(jsonencode(local.worker_artifact)), 0, 16)
  schema_revision        = substr(sha256(jsonencode(local.schema_artifact)), 0, 16)

  # Version name is content-addressed, known before Apply, and capped well
  # under the 128-character Edge Resource name limit so create_before_destroy
  # rotations never collide.
  worker_version_name = "${var.project_name}-ver-${substr(sha256(jsonencode({
    bundle                 = local.worker_bundle_revision
    schema                 = local.schema_revision
    handlers               = local.worker_handlers
    vars                   = local.worker_vars
    private_names          = local.worker_private_names
    private_inputs_version = var.private_inputs_version
    bindings               = local.bindings
  })), 0, 16)}"
}

# Only created when encryption_key / session_hash_salt are not supplied
# externally. Supply both variables to keep every secret out of OpenTofu state.
resource "random_bytes" "encryption_key" {
  count  = local.has_encryption_key_var ? 0 : 1
  length = 32
}

resource "random_bytes" "session_hash_salt" {
  count  = local.has_session_salt_var ? 0 : 1
  length = 32
}

resource "edge_module_worker" "worker" {
  name = var.project_name
}

resource "edge_sqlite_database" "database" {
  name = local.bindings.sqlite.DB
}

resource "edge_sqlite_migration_set" "schema" {
  name = "${var.project_name}-schema-${local.schema_revision}"
  spec = {
    artifact = local.schema_artifact
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "edge_sqlite_migration_application" "schema" {
  name = "${var.project_name}-apply-${local.schema_revision}"
  spec = {
    database = {
      resource_uid = edge_sqlite_database.database.id
    }
    migration_set = {
      resource_uid = edge_sqlite_migration_set.schema.id
    }
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "edge_kv_namespace" "kv" {
  name = local.bindings.kv.KV
}

resource "edge_object_bucket" "media" {
  name = local.bindings.bucket.MEDIA
}

resource "edge_at_least_once_queue" "delivery" {
  name = local.delivery_queue_name
  spec = {
    message_retention_seconds = 345600
  }
}

resource "edge_at_least_once_queue" "delivery_dlq" {
  name = local.delivery_dlq_name
  spec = {
    message_retention_seconds = 1209600
  }
}

resource "edge_worker_bundle" "worker" {
  name = "${var.project_name}-bundle-${local.worker_bundle_revision}"
  spec = {
    artifact = local.worker_artifact
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "edge_worker_version" "worker" {
  name                      = local.worker_version_name
  private_inputs_wo         = local.worker_private_inputs
  private_inputs_wo_version = var.private_inputs_version

  spec = {
    worker = {
      resource_uid = edge_module_worker.worker.id
    }
    bundle = {
      resource_uid = edge_worker_bundle.worker.id
    }
    handlers                = local.worker_handlers
    vars_json               = jsonencode(local.worker_vars)
    required_sensitive_vars = local.worker_private_names
    sqlite_bindings = [{
      name     = "DB"
      resource = { resource_uid = edge_sqlite_database.database.id }
    }]
    kv_bindings = [{
      name     = "KV"
      resource = { resource_uid = edge_kv_namespace.kv.id }
    }]
    bucket_bindings = [{
      name     = "MEDIA"
      resource = { resource_uid = edge_object_bucket.media.id }
    }]
    queue_producer_bindings = [
      {
        name     = "DELIVERY_QUEUE"
        resource = { resource_uid = edge_at_least_once_queue.delivery.id }
      },
      {
        name     = "DELIVERY_DLQ"
        resource = { resource_uid = edge_at_least_once_queue.delivery_dlq.id }
      },
    ]
  }

  depends_on = [edge_sqlite_migration_application.schema]

  lifecycle {
    create_before_destroy = true

    precondition {
      condition     = local.has_auth_password || local.has_oidc
      error_message = "Yurumeet needs a sign-in method: auth_password_hash, or both takosumi_accounts_issuer_url and takosumi_accounts_client_id."
    }

    precondition {
      condition     = !local.has_push_gateway_token || var.notification_push_gateway_url != ""
      error_message = "notification_push_gateway_token requires notification_push_gateway_url."
    }

    precondition {
      condition     = var.takosumi_accounts_owner_sub == "" || var.oidc_owner_sub == "" || var.takosumi_accounts_owner_sub == var.oidc_owner_sub
      error_message = "takosumi_accounts_owner_sub and oidc_owner_sub cannot conflict when both are set."
    }

    precondition {
      condition     = var.takosumi_accounts_redirect_uri == "" || var.app_url == "" || var.takosumi_accounts_redirect_uri == "${var.app_url}/api/auth/callback/takos"
      error_message = "takosumi_accounts_redirect_uri must equal <app_url>/api/auth/callback/takos when app_url is set."
    }
  }
}

resource "edge_worker_deployment" "worker" {
  name = "${var.project_name}-deployment"
  spec = {
    worker = {
      resource_uid = edge_module_worker.worker.id
    }
    versions = [{
      worker_version = {
        resource_uid = edge_worker_version.worker.id
      }
      weight = 10000
    }]
  }
}

# WorkerEndpoint/1.0.0 requires an active confirmed WorkerDeployment on this
# ModuleWorker before creation and must be destroyed before the deployment.
resource "edge_worker_endpoint" "worker" {
  name = "${var.project_name}-endpoint"
  spec = {
    worker = {
      resource_uid = edge_module_worker.worker.id
    }
  }

  depends_on = [edge_worker_deployment.worker]
}

resource "edge_queue_consumer" "delivery" {
  name = "${var.project_name}-delivery-consumer"
  spec = {
    queue = {
      resource_uid = edge_at_least_once_queue.delivery.id
    }
    worker = {
      resource_uid = edge_module_worker.worker.id
    }
    max_batch_size            = 10
    max_batch_timeout_seconds = 1
    max_retries               = 3
    retry_delay_seconds       = 60
    dead_letter_queue = {
      resource_uid = edge_at_least_once_queue.delivery_dlq.id
    }
    max_concurrency = 4
  }

  depends_on = [edge_worker_deployment.worker]
}

resource "edge_queue_consumer" "delivery_dlq" {
  name = "${var.project_name}-delivery-dlq-consumer"
  spec = {
    queue = {
      resource_uid = edge_at_least_once_queue.delivery_dlq.id
    }
    worker = {
      resource_uid = edge_module_worker.worker.id
    }
    max_batch_size            = 10
    max_batch_timeout_seconds = 60
    max_retries               = 1
    retry_delay_seconds       = 300
    max_concurrency           = 1
  }

  depends_on = [edge_worker_deployment.worker]
}

resource "edge_worker_cron_trigger" "retention" {
  name = "${var.project_name}-retention"
  spec = {
    worker = {
      resource_uid = edge_module_worker.worker.id
    }
    cron = "0 * * * *"
  }

  depends_on = [edge_worker_deployment.worker]
}
