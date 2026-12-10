# Every provider is mocked and every run is plan-only. These checks never
# contact Cloudflare or mutate cloud resources. They read the built Worker
# bundle at ../../dist/takos-worker.js produced by `bun run build:takos-worker`.
mock_provider "cloudflare" {}
mock_provider "random" {}

variables {
  cloudflare_account_id        = "00000000000000000000000000000000"
  cloudflare_workers_subdomain = "example-sub"
  project_name                 = "ym-test"
  app_url                      = "https://ym-test.example-sub.workers.dev"
  auth_password_hash           = "test-only-bootstrap-credential"
}

run "workers_dev_install_with_password" {
  command = plan

  assert {
    condition     = output.launch_url == "https://ym-test.example-sub.workers.dev"
    error_message = "launch_url must match app_url."
  }

  assert {
    condition     = output.api_url == "https://ym-test.example-sub.workers.dev/api"
    error_message = "api_url must equal launch_url + /api."
  }

  assert {
    condition = {
      for binding in cloudflare_workers_script.worker.bindings :
      binding.name => binding.text if binding.type == "plain_text"
      } == {
      APP_URL                = "https://ym-test.example-sub.workers.dev"
      DELIVERY_QUEUE_NAME    = "ym-test-delivery"
      DELIVERY_DLQ_NAME      = "ym-test-delivery-dlq"
      YURUCOMMU_RUNTIME_LANE = "cloudflare"
    }
    error_message = "A password install must declare the cloudflare lane, URL, and queue identities as plain variables."
  }

  assert {
    condition = sort([
      for binding in cloudflare_workers_script.worker.bindings :
      binding.name if binding.type == "secret_text"
    ]) == tolist(["AUTH_PASSWORD_HASH", "ENCRYPTION_KEY", "YURUCOMMU_SESSION_HASH_SALT"])
    error_message = "The encryption key, session salt, and password must be bound as secret_text."
  }

  assert {
    condition = {
      for binding in cloudflare_workers_script.worker.bindings :
      binding.name => binding.type
      if contains(["DB", "KV", "MEDIA", "DELIVERY_QUEUE", "DELIVERY_DLQ"], binding.name)
      } == {
      DB             = "d1"
      KV             = "kv_namespace"
      MEDIA          = "r2_bucket"
      DELIVERY_QUEUE = "queue"
      DELIVERY_DLQ   = "queue"
    }
    error_message = "Runtime bindings must match the Cloudflare resource contract."
  }

  assert {
    condition = (
      cloudflare_d1_database.database.name == "ym-test-db" &&
      cloudflare_workers_kv_namespace.kv.title == "ym-test-kv" &&
      cloudflare_r2_bucket.media.name == "ym-test-media" &&
      cloudflare_queue.delivery.queue_name == "ym-test-delivery" &&
      cloudflare_queue.delivery_dlq.queue_name == "ym-test-delivery-dlq" &&
      cloudflare_workers_script.worker.script_name == "ym-test"
    )
    error_message = "Every resource name must derive from project_name."
  }

  assert {
    condition     = cloudflare_queue_consumer.delivery.dead_letter_queue == "ym-test-delivery-dlq" && cloudflare_queue_consumer.delivery.settings.max_retries == 3
    error_message = "The delivery consumer must dead-letter into the DLQ after three retries."
  }

  assert {
    condition     = cloudflare_queue_consumer.delivery_dlq.dead_letter_queue == null && cloudflare_queue_consumer.delivery_dlq.settings.max_retries == 1
    error_message = "The DLQ consumer must have no further dead-letter queue."
  }

  assert {
    condition     = [for schedule in cloudflare_workers_cron_trigger.retention.schedules : schedule.cron] == ["0 * * * *"]
    error_message = "The retention sweep must run hourly."
  }

  assert {
    condition     = cloudflare_workers_script_subdomain.worker.enabled == true && length(cloudflare_workers_custom_domain.app) == 0
    error_message = "A workers.dev install must enable workers.dev and attach no custom domain."
  }

  assert {
    condition     = cloudflare_workers_script.worker.compatibility_date == "2026-07-16" && cloudflare_workers_script.worker.compatibility_flags == toset(["nodejs_compat", "global_fetch_strictly_public"])
    error_message = "The runtime must match wrangler.jsonc."
  }

  assert {
    condition     = cloudflare_workers_script.worker.main_module == "takos-worker.js" && cloudflare_workers_script.worker.content_sha256 == filesha256("../../dist/takos-worker.js")
    error_message = "The module must upload the built dist/takos-worker.js bundle."
  }
}

run "custom_domain_is_attached" {
  command = plan
  variables {
    app_url            = "https://talk.example.com"
    cloudflare_zone_id = "11111111111111111111111111111111"
  }

  assert {
    condition     = cloudflare_workers_custom_domain.app[0].hostname == "talk.example.com" && cloudflare_workers_custom_domain.app[0].zone_id == "11111111111111111111111111111111"
    error_message = "A custom app_url host must be attached as a Workers Custom Domain."
  }

  assert {
    condition     = cloudflare_workers_script_subdomain.worker.enabled == false
    error_message = "A custom-domain instance must disable workers.dev."
  }
}

run "oidc_only_install_is_accepted" {
  command = plan
  variables {
    auth_password_hash             = ""
    takosumi_accounts_url          = "https://accounts.example.test"
    takosumi_accounts_issuer_url   = "https://accounts.example.test"
    takosumi_accounts_client_id    = "client-test"
    takosumi_accounts_redirect_uri = "https://ym-test.example-sub.workers.dev/api/auth/callback/takos"
  }

  assert {
    condition = {
      for binding in cloudflare_workers_script.worker.bindings :
      binding.name => binding.text
      if contains(["TAKOSUMI_ACCOUNTS_ISSUER_URL", "TAKOSUMI_ACCOUNTS_CLIENT_ID"], binding.name)
      } == {
      TAKOSUMI_ACCOUNTS_ISSUER_URL = "https://accounts.example.test"
      TAKOSUMI_ACCOUNTS_CLIENT_ID  = "client-test"
    }
    error_message = "OIDC delivery must reach the Worker."
  }
}

run "no_sign_in_method_is_refused" {
  command = plan
  variables {
    auth_password_hash = ""
  }
  expect_failures = [cloudflare_workers_script.worker]
}

run "custom_domain_needs_a_zone" {
  command = plan
  variables {
    app_url = "https://talk.example.com"
  }
  expect_failures = [cloudflare_workers_script.worker]
}

run "push_gateway_token_requires_url" {
  command = plan
  variables {
    notification_push_gateway_token = "test-only-token"
  }
  expect_failures = [cloudflare_workers_script.worker]
}
