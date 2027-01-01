terraform {
  required_version = ">= 1.11.0"

  required_providers {
    edge = {
      source  = "registry.opentofu.org/takos-inc/edge"
      version = "~> 2.0"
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

  # The Host chooses the name that a batch carries: `batch.queue` equals the
  # Queue's `output.queueName`, not the Resource name given below. The Worker
  # refuses a batch whose queue matches neither variable, so both values have to
  # come from the Host's own output.
  delivery_queue_name = jsondecode(edge_queue.delivery.output_json).queueName
  delivery_dlq_name   = jsondecode(edge_queue.delivery_dlq.output_json).queueName

  has_oidc                 = var.takosumi_accounts_issuer_url != "" && var.takosumi_accounts_client_id != ""
  effective_oidc_owner_sub = var.takosumi_accounts_owner_sub != "" ? var.takosumi_accounts_owner_sub : var.oidc_owner_sub
  push_gateway_host        = try(regex("^https://([^/:?#]+)", var.notification_push_gateway_url)[0], "")

  # Unwrap only boolean presence flags (never secret bytes) with nonsensitive()
  # so resource counts and required_secrets stay known without leaking secrets.
  has_encryption_key_var = nonsensitive(var.encryption_key != "")
  has_session_salt_var   = nonsensitive(var.session_hash_salt != "")
  has_auth_password      = nonsensitive(var.auth_password_hash != "")
  has_push_gateway_token = nonsensitive(var.notification_push_gateway_token != "")

  encryption_key    = local.has_encryption_key_var ? var.encryption_key : random_bytes.encryption_key[0].hex
  session_hash_salt = local.has_session_salt_var ? var.session_hash_salt : random_bytes.session_hash_salt[0].hex

  # Edge Forms 2.0.0 injects native Cloudflare Workers bindings (D1Database,
  # KVNamespace, R2Bucket, Queue, MessageBatch), so Yurumeet runs its native
  # Worker directly on the "cloudflare" runtime lane without an Edge v1 shim.
  # APP_URL is omitted unless explicitly set by var.app_url; Yurumeet pins its
  # assigned origin on the first request.
  worker_vars = merge(
    {
      YURUCOMMU_RUNTIME_LANE = "cloudflare"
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

resource "edge_sqlite_database" "database" {
  name = "${var.project_name}-db"
  spec = {}
}

resource "edge_sqlite_migration" "schema" {
  name = "${var.project_name}-schema"
  spec = {
    database = {
      resource_uid = edge_sqlite_database.database.id
    }
    manifest = local.schema_artifact
  }
}

resource "edge_kv_namespace" "kv" {
  name = "${var.project_name}-kv"
}

resource "edge_object_bucket" "media" {
  name = "${var.project_name}-media"
  spec = {}
}

resource "edge_queue" "delivery" {
  name = "${var.project_name}-delivery"
  spec = {
    message_retention_seconds = 345600
  }
}

resource "edge_queue" "delivery_dlq" {
  name = "${var.project_name}-delivery-dlq"
  spec = {
    message_retention_seconds = 1209600
  }
}

resource "edge_worker" "worker" {
  name                      = var.project_name
  private_inputs_wo         = local.worker_private_inputs
  private_inputs_wo_version = var.private_inputs_version

  spec = {
    compatibility_date  = "2026-07-16"
    compatibility_flags = ["global_fetch_strictly_public", "nodejs_compat"]
    code = {
      manifest = local.worker_artifact
    }
    vars             = local.worker_vars
    required_secrets = local.worker_private_names
    bindings = {
      sqlite = {
        DB = { resource_uid = edge_sqlite_database.database.id }
      }
      kv = {
        KV = { resource_uid = edge_kv_namespace.kv.id }
      }
      buckets = {
        MEDIA = { resource_uid = edge_object_bucket.media.id }
      }
      queues = {
        DELIVERY_QUEUE = { resource_uid = edge_queue.delivery.id }
        DELIVERY_DLQ   = { resource_uid = edge_queue.delivery_dlq.id }
      }
    }
  }

  depends_on = [edge_sqlite_migration.schema]

  lifecycle {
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

resource "edge_queue_consumer" "delivery" {
  name = "${var.project_name}-delivery-consumer"
  spec = {
    queue = {
      resource_uid = edge_queue.delivery.id
    }
    worker = {
      resource_uid = edge_worker.worker.id
    }
    max_batch_size            = 10
    max_batch_timeout_seconds = 1
    max_retries               = 3
    retry_delay_seconds       = 60
    dead_letter_queue = {
      resource_uid = edge_queue.delivery_dlq.id
    }
    max_concurrency = 4
  }
}

resource "edge_queue_consumer" "delivery_dlq" {
  name = "${var.project_name}-delivery-dlq-consumer"
  spec = {
    queue = {
      resource_uid = edge_queue.delivery_dlq.id
    }
    worker = {
      resource_uid = edge_worker.worker.id
    }
    max_batch_size            = 10
    max_batch_timeout_seconds = 60
    max_retries               = 1
    retry_delay_seconds       = 300
    max_concurrency           = 1
  }
}

resource "edge_cron_trigger" "retention" {
  name = "${var.project_name}-retention"
  spec = {
    worker = {
      resource_uid = edge_worker.worker.id
    }
    cron = "0 * * * *"
  }
}
