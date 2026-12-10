variable "project_name" {
  description = "Unique resource-name prefix for this Yurumeet installation in the target Edge Space."
  type        = string
  default     = "yurumeet"
  nullable    = false

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,50}[a-z0-9]$", var.project_name))
    error_message = "project_name must be 3-52 lowercase letters, numbers, or hyphens, starting with a letter and ending with a letter or number."
  }
}

variable "app_url" {
  description = "Optional explicit canonical public origin (https://... without trailing slash). Leave empty to let Yurumeet pin its assigned WorkerEndpoint origin on the first request."
  type        = string
  default     = ""
  nullable    = false

  validation {
    condition     = var.app_url == "" || can(regex("^https://[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$", var.app_url))
    error_message = "app_url must be empty or a lowercase https origin with no port, path, query, fragment, or trailing slash."
  }
}

# ---------------------------------------------------------------------------
# Immutable WorkerBundle/1.0.0 and SQLiteMigrationSet/1.0.0 artifact manifests
#
# Production Takoserver fetches both the manifest JSON and every referenced
# file anonymously with `redirect: "manual"` and `accept-encoding: identity`.
# Every URL MUST return direct HTTP 200 with zero redirects and no compressed
# transfer encoding.
# ---------------------------------------------------------------------------

variable "worker_manifest_url" {
  description = "Public HTTPS URL of the WorkerBundle/1.0.0 strict JSON manifest (direct HTTP 200, zero redirects, identity encoding)."
  type        = string
  default     = "https://raw.githubusercontent.com/takos-inc/yurumeet/232a5f68ab44d4f894440a979de217e2e028b861/deploy/takoform-edge-v1/artifacts/worker-manifest.json"
  nullable    = false

  validation {
    condition = (
      length(var.worker_manifest_url) <= 8192 &&
      can(regex("^https://[A-Za-z0-9][A-Za-z0-9.-]*\\.[A-Za-z0-9-]+(/[^?#[:space:]]*)?$", var.worker_manifest_url)) &&
      !can(regex("^https://[0-9]+(\\.[0-9]+){3}(/|$)", var.worker_manifest_url)) &&
      !can(regex("^https://[^/:?#]+\\.(localhost|local|internal|lan|home\\.arpa|test|invalid|example)(/|$)", lower(var.worker_manifest_url)))
    )
    error_message = "worker_manifest_url must be a public-DNS https URL with no port, credentials, query, or fragment."
  }
}

variable "worker_manifest_sha256" {
  description = "Lowercase 64-hex SHA-256 digest of the WorkerBundle/1.0.0 JSON manifest bytes."
  type        = string
  default     = "f88bb216380468871c4c211b5dbdb38f8495318ace9743700c5927709186a708"
  nullable    = false

  validation {
    condition     = can(regex("^[0-9a-f]{64}$", var.worker_manifest_sha256))
    error_message = "worker_manifest_sha256 must be a 64-character lowercase hexadecimal SHA-256 digest."
  }
}

variable "schema_manifest_url" {
  description = "Public HTTPS URL of the SQLiteMigrationSet/1.0.0 strict JSON manifest (direct HTTP 200, zero redirects, identity encoding)."
  type        = string
  default     = "https://raw.githubusercontent.com/takos-inc/yurumeet/232a5f68ab44d4f894440a979de217e2e028b861/deploy/takoform-edge-v1/artifacts/schema-manifest.json"
  nullable    = false

  validation {
    condition = (
      length(var.schema_manifest_url) <= 8192 &&
      can(regex("^https://[A-Za-z0-9][A-Za-z0-9.-]*\\.[A-Za-z0-9-]+(/[^?#[:space:]]*)?$", var.schema_manifest_url)) &&
      !can(regex("^https://[0-9]+(\\.[0-9]+){3}(/|$)", var.schema_manifest_url)) &&
      !can(regex("^https://[^/:?#]+\\.(localhost|local|internal|lan|home\\.arpa|test|invalid|example)(/|$)", lower(var.schema_manifest_url)))
    )
    error_message = "schema_manifest_url must be a public-DNS https URL with no port, credentials, query, or fragment."
  }
}

variable "schema_manifest_sha256" {
  description = "Lowercase 64-hex SHA-256 digest of the SQLiteMigrationSet/1.0.0 JSON manifest bytes."
  type        = string
  default     = "c464c1aad2595fcd576835dc763dbdaa8077297e134c690465aa36bbacfc2ae5"
  nullable    = false

  validation {
    condition     = can(regex("^[0-9a-f]{64}$", var.schema_manifest_sha256))
    error_message = "schema_manifest_sha256 must be a 64-character lowercase hexadecimal SHA-256 digest."
  }
}

# ---------------------------------------------------------------------------
# Sign-in and write-only runtime secrets
#
# All secrets are sent exclusively via `edge_worker_version.private_inputs_wo`
# so they are never persisted on the `edge_worker_version` state resource.
# Supply `encryption_key` and `session_hash_salt` explicitly from an external
# secret store for zero-secret OpenTofu state; leaving them empty generates
# stable 32-byte random keys once for one-click installs.
# ---------------------------------------------------------------------------

variable "auth_password_hash" {
  description = "Optional CLI sign-in password or PBKDF2 salt:hash credential. Delivered write-only as AUTH_PASSWORD_HASH (never stored in edge_worker_version state); required unless OIDC is configured."
  type        = string
  default     = ""
  sensitive   = true
  nullable    = false

  validation {
    condition     = var.auth_password_hash == trimspace(var.auth_password_hash) && (var.auth_password_hash == "" || length(var.auth_password_hash) >= 8)
    error_message = "auth_password_hash must be empty (when OIDC is configured) or at least 8 characters with no leading or trailing whitespace."
  }
}

variable "encryption_key" {
  description = "Optional 64-character lowercase hex ENCRYPTION_KEY. Leave empty to generate once via random_bytes; supply explicitly to keep all keys out of OpenTofu state."
  type        = string
  default     = ""
  sensitive   = true
  nullable    = false

  validation {
    condition     = var.encryption_key == "" || can(regex("^[a-f0-9]{64}$", var.encryption_key))
    error_message = "encryption_key must be empty or a 64-character lowercase hex key."
  }
}

variable "session_hash_salt" {
  description = "Optional YURUCOMMU_SESSION_HASH_SALT. Leave empty to generate a 32-byte hex salt once via random_bytes; supply explicitly to keep all keys out of OpenTofu state."
  type        = string
  default     = ""
  sensitive   = true
  nullable    = false

  validation {
    condition     = var.session_hash_salt == "" || trimspace(var.session_hash_salt) != ""
    error_message = "session_hash_salt must be empty or a non-blank string."
  }
}

variable "private_inputs_version" {
  description = "Opaque version string bound to edge_worker_version.private_inputs_wo_version. Bump whenever rotating any write-only secret so OpenTofu creates and deploys a replacement WorkerVersion."
  type        = string
  default     = "1"
  nullable    = false

  validation {
    condition     = trimspace(var.private_inputs_version) != "" && length(var.private_inputs_version) <= 128
    error_message = "private_inputs_version must be a non-empty string of at most 128 characters."
  }
}

# ---------------------------------------------------------------------------
# Optional OIDC configuration
# ---------------------------------------------------------------------------

variable "takosumi_accounts_issuer_url" {
  description = "Optional Takosumi Accounts OIDC issuer URL."
  type        = string
  default     = ""
  nullable    = false

  validation {
    condition     = var.takosumi_accounts_issuer_url == "" || can(regex("^https://[^[:space:]]+$", var.takosumi_accounts_issuer_url))
    error_message = "takosumi_accounts_issuer_url must be empty or an https URL."
  }
}

variable "takosumi_accounts_client_id" {
  description = "Optional Takosumi Accounts public OIDC client ID registered for this instance."
  type        = string
  default     = ""
  nullable    = false
}

variable "takosumi_accounts_owner_sub" {
  description = "Optional Takosumi Accounts subject pinned to the owner slot (forwarded as OIDC_OWNER_SUB)."
  type        = string
  default     = ""
  nullable    = false
}

variable "takosumi_accounts_redirect_uri" {
  description = "Optional OIDC redirect URI registered at the issuer (<app_url>/api/auth/callback/takos)."
  type        = string
  default     = ""
  nullable    = false

  validation {
    condition     = var.takosumi_accounts_redirect_uri == "" || can(regex("^https://[^[:space:]]+$", var.takosumi_accounts_redirect_uri))
    error_message = "takosumi_accounts_redirect_uri must be empty or an https URL."
  }
}

variable "oidc_owner_sub" {
  description = "Optional OIDC subject pinned to the owner slot."
  type        = string
  default     = ""
  nullable    = false
}

variable "oidc_allowed_subs" {
  description = "Optional comma-separated OIDC subjects allowed to auto-provision member accounts."
  type        = string
  default     = ""
  nullable    = false
}

variable "allow_unpinned_owner_claim" {
  description = "CLI escape hatch for an OIDC issuer without Takosumi app_role grants: lets the first OIDC sign-in claim the owner slot when oidc_owner_sub is empty."
  type        = bool
  default     = false
  nullable    = false
}

# ---------------------------------------------------------------------------
# Optional native push gateway
# ---------------------------------------------------------------------------

variable "notification_push_gateway_url" {
  description = "Optional public HTTPS notify endpoint for native app pushers. Browser Web Push uses built-in VAPID keys and needs no gateway."
  type        = string
  default     = ""
  nullable    = false

  validation {
    condition = var.notification_push_gateway_url == "" || (
      can(regex("^https://[A-Za-z0-9][A-Za-z0-9.-]*\\.[A-Za-z0-9-]+(:443)?(/[^[:space:]#]*)?(\\?[^[:space:]#]*)?$", var.notification_push_gateway_url)) &&
      !can(regex("^https://[0-9]+(\\.[0-9]+){3}(:443)?(/|$)", var.notification_push_gateway_url)) &&
      !can(regex("^https://[^/:?#]+\\.(localhost|local|internal|home|lan)(:443)?(/|$)", lower(var.notification_push_gateway_url)))
    )
    error_message = "notification_push_gateway_url must be empty or a public-DNS https URL using the default/443 port."
  }
}

variable "notification_push_gateway_token" {
  description = "Optional bearer token sent only to notification_push_gateway_url. Delivered write-only as YURUCOMMU_NOTIFICATION_PUSH_GATEWAY_TOKEN."
  type        = string
  default     = ""
  sensitive   = true
  nullable    = false
}
