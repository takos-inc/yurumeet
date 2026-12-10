output "worker_name" {
  description = "Portable Edge ModuleWorker name."
  value       = edge_module_worker.worker.name
}

output "worker_version_name" {
  description = "Content-addressed Edge WorkerVersion resource name."
  value       = local.worker_version_name
}

output "launch_url" {
  description = "Canonical HTTPS address assigned by the Edge WorkerEndpoint."
  value       = edge_worker_endpoint.worker.url
}

output "app_url" {
  description = "Canonical Yurumeet APP_URL origin (explicit var.app_url when set, otherwise WorkerEndpoint origin without trailing slash)."
  value       = var.app_url != "" ? var.app_url : trimsuffix(edge_worker_endpoint.worker.url, "/")
}

output "api_url" {
  description = "Primary Yurumeet social API endpoint."
  value       = "${var.app_url != "" ? var.app_url : trimsuffix(edge_worker_endpoint.worker.url, "/")}/api"
}

output "edge_resource_ids" {
  description = "Host-assigned Edge 1.0.0 Resource UIDs created for this Yurumeet instance."
  value = {
    worker                = edge_module_worker.worker.id
    worker_bundle         = edge_worker_bundle.worker.id
    worker_version        = edge_worker_version.worker.id
    worker_deployment     = edge_worker_deployment.worker.id
    worker_endpoint       = edge_worker_endpoint.worker.id
    database              = edge_sqlite_database.database.id
    migration_set         = edge_sqlite_migration_set.schema.id
    migration_application = edge_sqlite_migration_application.schema.id
    kv                    = edge_kv_namespace.kv.id
    media                 = edge_object_bucket.media.id
    delivery              = edge_at_least_once_queue.delivery.id
    delivery_dlq          = edge_at_least_once_queue.delivery_dlq.id
    delivery_consumer     = edge_queue_consumer.delivery.id
    delivery_dlq_consumer = edge_queue_consumer.delivery_dlq.id
    retention             = edge_worker_cron_trigger.retention.id
  }
}
