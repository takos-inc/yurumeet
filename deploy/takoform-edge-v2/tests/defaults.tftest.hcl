mock_provider "edge" {
  mock_resource "edge_worker" {
    defaults = {
      hostname = "v2-mockworker.apps.takoserver.com"
      url      = "https://v2-mockworker.apps.takoserver.com/"
    }
  }

  mock_resource "edge_queue" {
    defaults = {
      output_json = "{\"queueId\":\"mock-queue\",\"queueName\":\"q_mock\"}"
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
    condition     = edge_worker.worker.name == "yurumeet"
    error_message = "Default project_name must be yurumeet."
  }

  assert {
    condition = (
      can(regex("^https://raw[.]githubusercontent[.]com/takos-inc/yurumeet/[0-9a-f]{40}/deploy/takoform-edge-v2/artifacts/worker-manifest[.]json$", edge_worker.worker.spec.code.manifest.url)) &&
      edge_worker.worker.spec.code.manifest.sha256 == filesha256("${path.module}/artifacts/worker-manifest.json")
    )
    error_message = "Default worker_manifest_url must point to the pinned Edge 2.0.0 manifest URL."
  }

  assert {
    condition = (
      edge_sqlite_migration.schema.spec.manifest.url == replace(edge_worker.worker.spec.code.manifest.url, "worker-manifest.json", "schema-manifest.json") &&
      edge_sqlite_migration.schema.spec.manifest.sha256 == filesha256("${path.module}/artifacts/schema-manifest.json")
    )
    error_message = "Default schema_manifest_url must point to the pinned Edge 2.0.0 schema manifest URL."
  }
}
