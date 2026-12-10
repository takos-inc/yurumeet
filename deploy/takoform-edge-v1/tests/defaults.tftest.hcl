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

run "one_tap_oidc_install_uses_pinned_manifest_defaults" {
  command = plan

  variables {
    takosumi_accounts_issuer_url = "https://accounts.example.com"
    takosumi_accounts_client_id  = "yurumeet-public-client"
    takosumi_accounts_owner_sub  = "owner-subject-123"
  }

  assert {
    condition     = edge_module_worker.worker.name == "yurumeet"
    error_message = "Default project_name must be yurumeet."
  }

  assert {
    condition     = startswith(edge_worker_bundle.worker.spec.artifact.url, "https://raw.githubusercontent.com/takos-inc/yurumeet/")
    error_message = "Default worker_manifest_url must point to pinned raw.githubusercontent.com artifact."
  }

  assert {
    condition     = startswith(edge_sqlite_migration_set.schema.spec.artifact.url, "https://raw.githubusercontent.com/takos-inc/yurumeet/")
    error_message = "Default schema_manifest_url must point to pinned raw.githubusercontent.com artifact."
  }
}
