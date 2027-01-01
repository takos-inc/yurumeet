# The Host chooses the queue names and reports each one as `queueName` in the
# Queue's output. These names deliberately share nothing with the Resource
# names. scripts/takoform-edge-v2-queue.test.ts also applies this file and runs
# the published Worker with the result.
mock_provider "edge" {
  override_resource {
    target = edge_queue.delivery
    values = {
      output_json = "{\"queueId\":\"queue-a\",\"queueName\":\"q_6f1d0c5e8b7a49320c1d\"}"
    }
  }

  override_resource {
    target = edge_queue.delivery_dlq
    values = {
      output_json = "{\"queueId\":\"queue-b\",\"queueName\":\"q_b3e9a7420d5c81f6e2a4\"}"
    }
  }
}

mock_provider "random" {}

run "worker_receives_the_queue_names_that_the_host_chose" {
  command = apply

  variables {
    project_name       = "demo-talk"
    auth_password_hash = "correct-horse-battery-staple"
  }

  assert {
    condition     = edge_queue.delivery.name == "demo-talk-delivery" && edge_queue.delivery_dlq.name == "demo-talk-delivery-dlq"
    error_message = "The Queue Resource names must stay stable: renaming them would replace the queues of an existing install."
  }

  assert {
    condition     = edge_worker.worker.spec.vars.DELIVERY_QUEUE_NAME == "q_6f1d0c5e8b7a49320c1d"
    error_message = "DELIVERY_QUEUE_NAME must be output.queueName of the delivery Queue."
  }

  assert {
    condition     = edge_worker.worker.spec.vars.DELIVERY_DLQ_NAME == "q_b3e9a7420d5c81f6e2a4"
    error_message = "DELIVERY_DLQ_NAME must be output.queueName of the dead-letter Queue."
  }
}
