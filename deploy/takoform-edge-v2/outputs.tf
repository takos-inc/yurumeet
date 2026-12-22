output "worker_name" {
  description = "Edge Worker Resource name."
  value       = edge_worker.worker.name
}

output "worker_hostname" {
  description = "Host-assigned DNS hostname serving this Worker."
  value       = edge_worker.worker.hostname
}

output "launch_url" {
  description = "Canonical HTTPS address assigned by the Edge Worker Resource."
  value       = edge_worker.worker.url
}

output "app_url" {
  description = "Canonical Yurumeet APP_URL origin (explicit var.app_url when set, otherwise Worker origin without trailing slash)."
  value       = var.app_url != "" ? var.app_url : trimsuffix(edge_worker.worker.url, "/")
}

output "api_url" {
  description = "Primary Yurumeet social API endpoint."
  value       = "${var.app_url != "" ? var.app_url : trimsuffix(edge_worker.worker.url, "/")}/api"
}

output "edge_resource_ids" {
  description = "Host-assigned Edge 2.0.0 Resource UIDs created for this Yurumeet instance."
  value = {
    worker                = edge_worker.worker.id
    database              = edge_sqlite_database.database.id
    migration             = edge_sqlite_migration.schema.id
    kv                    = edge_kv_namespace.kv.id
    media                 = edge_object_bucket.media.id
    delivery              = edge_queue.delivery.id
    delivery_dlq          = edge_queue.delivery_dlq.id
    delivery_consumer     = edge_queue_consumer.delivery.id
    delivery_dlq_consumer = edge_queue_consumer.delivery_dlq.id
    retention             = edge_cron_trigger.retention.id
  }
}
