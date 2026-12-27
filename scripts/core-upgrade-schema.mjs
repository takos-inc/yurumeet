// A bounded, read-only readiness probe for the Core 4.3.0 schema. This checks
// release prerequisites, not migration contents, existing rows, or runtime behavior.
export const CORE_UPGRADE_MIGRATIONS = [
  "0031_account_deletion_reservations.sql",
  "0032_outbox_revocations.sql",
  "0033_delivery_reconciliation.sql",
  "0034_staged_media_retention.sql",
  "0035_published_media_deletion_claims.sql",
  "0036_notification_push_actor_fk_repair.sql",
  "0037_talk_observed_read.sql",
  "0038_inbound_object_deletions.sql",
  "0039_inbound_note_update_order.sql",
  "0040_delivery_endpoint_recovery.sql",
  "0041_call_sessions_actor_scope.sql",
];

const TABLE_COLUMNS = {
  actor_call_sessions: [
    "id",
    "local_actor_ap_id",
    "peer_actor_ap_id",
    "direction",
    "state",
    "media_audio",
    "media_video",
    "sfu_focus",
    "peer_signal_endpoint",
    "end_reason",
    "created_at",
    "updated_at",
    "connected_at",
    "ended_at",
  ],
  dm_archive_expansions: ["actor_ap_id", "conversation_id", "expanded_at"],
  dm_peer_archived_conversations: [
    "actor_ap_id",
    "target_ap_id",
    "conversation_id",
    "archived_at",
  ],
  inbound_note_update_events: [
    "sequence",
    "activity_ap_id",
    "actor_ap_id",
    "object_ap_id",
    "patch_json",
  ],
  inbound_note_update_heads: [
    "actor_ap_id",
    "object_ap_id",
    "applied_sequence",
    "creation_activity_ap_id",
  ],
  inbound_object_deletions: [
    "actor_ap_id",
    "object_ap_id",
    "delete_activity_ap_id",
    "deleted_at",
  ],
  talk_message_reads: [
    "actor_ap_id",
    "kind",
    "target_ap_id",
    "thread_id",
    "epoch",
    "object_ap_id",
    "read_at",
  ],
  talk_read_assertions: ["id", "valid"],
  talk_read_modes: [
    "actor_ap_id",
    "kind",
    "target_ap_id",
    "thread_id",
    "epoch",
    "started_at",
  ],
  account_deletions: [
    "id",
    "root_actor_ap_id",
    "root_public_key_pem",
    "worker_token",
    "lease_expires_at",
  ],
  account_deletion_targets: [
    "actor_ap_id",
    "operation_id",
    "public_key_pem",
    "cascade_complete",
  ],
  account_deletion_object_targets: ["object_ap_id", "operation_id"],
  media_upload_attempts: [
    "id",
    "r2_key",
    "uploader_ap_id",
    "public_key_pem",
    "phase",
  ],
  actor_write_assertions: ["id", "witness", "operation_id"],
  outbox_revocations: ["activity_ap_id"],
  delivery_queue: [
    "endpoint_recovery_generation",
    "endpoint_recovery_pending",
    "endpoint_recovery_cursor",
    "endpoint_recovery_processing_token",
    "endpoint_recovery_processing_started_at",
    "endpoint_recovery_next_attempt_at",
    "endpoint_recovery_attempts",
    "endpoint_recovery_error",
    "reconcile_attempt",
    "dlq_pending",
    "processing_token",
  ],
  media_upload_lifetimes: [
    "r2_key",
    "upload_id",
    "uploader_ap_id",
    "public_key_pem",
    "state",
    "created_at",
    "expires_at",
  ],
  media_staged_references: ["r2_key", "source_kind", "source_id"],
  media_staged_ambiguity: ["source_kind", "source_id"],
  media_staged_source_inputs: ["source_kind", "source_id", "payload"],
  media_staged_backfill: ["source_kind", "cursor", "complete"],
  media_blob_deletion_claims: [
    "r2_key",
    "uploader_ap_id",
    "upload_id",
    "created_at",
  ],
  notification_pushers: [
    "id",
    "actor_ap_id",
    "product",
    "kind",
    "app_id",
    "pushkey",
    "pushkey_hash",
    "gateway_url",
    "data_json",
    "last_seen_at",
  ],
  notification_push_jobs: [
    "id",
    "actor_ap_id",
    "activity_ap_id",
    "product",
    "status",
    "processing_token",
    "pending_pusher_ids_json",
    "next_attempt_at",
  ],
};

const INDEX_COLUMNS = {
  actor_call_sessions_local_created_idx: ["local_actor_ap_id", "created_at"],
  actor_call_sessions_state_idx: ["state"],
  delivery_queue_endpoint_recovery_due_idx: [
    "endpoint_recovery_pending",
    "endpoint_recovery_next_attempt_at",
    "id",
  ],
  inbound_note_update_event_activity_idx: ["activity_ap_id"],
  inbound_note_update_event_object_sequence_idx: [
    "actor_ap_id",
    "object_ap_id",
    "sequence",
  ],
  talk_message_reads_object_idx: ["object_ap_id"],
  account_deletions_root_idx: ["root_actor_ap_id"],
  delivery_queue_reconcile_due_idx: ["next_attempt_at"],
  media_upload_lifetimes_due_idx: ["state", "expires_at", "r2_key"],
  media_blob_deletion_jobs_uploader_idx: ["uploader_ap_id"],
  notification_pushers_actor_product_idx: ["actor_ap_id", "product"],
  notification_push_jobs_actor_activity_idx: ["actor_ap_id", "activity_ap_id"],
};

const INDEX_TABLES = {
  actor_call_sessions_local_created_idx: "actor_call_sessions",
  actor_call_sessions_state_idx: "actor_call_sessions",
  delivery_queue_endpoint_recovery_due_idx: "delivery_queue",
  inbound_note_update_event_activity_idx: "inbound_note_update_events",
  inbound_note_update_event_object_sequence_idx: "inbound_note_update_events",
  talk_message_reads_object_idx: "talk_message_reads",
  account_deletions_root_idx: "account_deletions",
  delivery_queue_reconcile_due_idx: "delivery_queue",
  media_upload_lifetimes_due_idx: "media_upload_lifetimes",
  media_blob_deletion_jobs_uploader_idx: "media_blob_deletion_jobs",
  notification_pushers_actor_product_idx: "notification_pushers",
  notification_push_jobs_actor_activity_idx: "notification_push_jobs",
};

const TRIGGERS = {
  account_deletion_actor_call_sessions_delete: "actor_call_sessions",
  account_deletion_actor_call_sessions_insert: "actor_call_sessions",
  account_deletion_actor_call_sessions_update: "actor_call_sessions",
  account_deletion_dm_archive_expansions_delete: "dm_archive_expansions",
  account_deletion_dm_archive_expansions_insert: "dm_archive_expansions",
  account_deletion_dm_archive_expansions_update: "dm_archive_expansions",
  account_deletion_dm_peer_archived_conversations_delete:
    "dm_peer_archived_conversations",
  account_deletion_dm_peer_archived_conversations_insert:
    "dm_peer_archived_conversations",
  account_deletion_dm_peer_archived_conversations_update:
    "dm_peer_archived_conversations",
  account_deletion_talk_message_reads_delete: "talk_message_reads",
  account_deletion_talk_message_reads_insert: "talk_message_reads",
  account_deletion_talk_message_reads_update: "talk_message_reads",
  account_deletion_talk_read_modes_delete: "talk_read_modes",
  account_deletion_talk_read_modes_insert: "talk_read_modes",
  account_deletion_talk_read_modes_update: "talk_read_modes",
  talk_peer_archives_actor_delete: "actors",
  talk_reads_actor_delete: "actors",
  talk_reads_community_delete: "communities",
  talk_reads_member_delete: "community_members",
  talk_reads_member_epoch: "community_members",
  talk_reads_object_delete: "objects",
  talk_reads_object_tombstone: "objects",
  media_upload_attempts_insert: "media_upload_attempts",
  account_deletion_actors_insert: "actors",
  outbox_revocations_after_object_delete: "objects",
  outbox_revocations_after_activity_delete: "activities",
  media_staged_lifetime_admission: "media_upload_lifetimes",
  media_staged_claim_proof: "media_upload_lifetimes",
  media_blob_claim_admission: "media_blob_deletion_claims",
  media_blob_account_target_release: "account_deletion_targets",
  account_deletion_notification_pushers_insert: "notification_pushers",
  account_deletion_notification_pushers_update: "notification_pushers",
  account_deletion_notification_push_jobs_insert: "notification_push_jobs",
};

const VIEWS = ["media_staged_normalized", "media_blob_deletion_claimable"];
const OBJECT_NAMES = [
  ...Object.keys(TABLE_COLUMNS),
  ...Object.keys(INDEX_COLUMNS),
  ...Object.keys(TRIGGERS),
  ...VIEWS,
];
const quote = (value) => `'${value.replaceAll("'", "''")}'`;
const literalList = (values) => values.map(quote).join(",");

// One snapshot with five SELECT terms. Limit all catalog reads to known
// product objects even when an installation has unrelated tables or indexes.
export const CORE_UPGRADE_SCHEMA_QUERY = [
  `SELECT 'migration' AS kind, '' AS owner, name, '' AS detail
   FROM yurucommu_migrations WHERE name IN (${literalList(CORE_UPGRADE_MIGRATIONS)})`,
  `SELECT type AS kind, tbl_name AS owner, name, sql AS detail
   FROM sqlite_schema WHERE name IN (${literalList(OBJECT_NAMES)})`,
  `SELECT 'column' AS kind, m.name AS owner, c.name, c.type AS detail
   FROM sqlite_schema AS m CROSS JOIN pragma_table_info(m.name) AS c
   WHERE m.type='table' AND m.name IN (${literalList(Object.keys(TABLE_COLUMNS))})`,
  `SELECT 'index-column' AS kind, m.name AS owner, c.name, CAST(c.seqno AS TEXT) AS detail
   FROM sqlite_schema AS m CROSS JOIN pragma_index_info(m.name) AS c
   WHERE m.type='index' AND m.name IN (${literalList(Object.keys(INDEX_COLUMNS))})`,
  `SELECT 'foreign-key' AS kind, m.name AS owner, f."table" AS name, f."from" AS detail
   FROM sqlite_schema AS m CROSS JOIN pragma_foreign_key_list(m.name) AS f
   WHERE m.type='table' AND m.name IN ('notification_pushers','notification_push_jobs')`,
].join("\nUNION ALL\n");

function fail(message) {
  throw new Error(`Core 4.3.0 D1 preflight failed: ${message}`);
}

export function validateCoreUpgradeQueryResults(queryResults) {
  if (!Array.isArray(queryResults) || queryResults.length !== 1) {
    fail("D1 API must return exactly one query result");
  }
  const result = queryResults[0];
  if (
    !result ||
    typeof result !== "object" ||
    Array.isArray(result) ||
    result.success !== true ||
    !Array.isArray(result.results) ||
    (result.meta !== undefined &&
      (!result.meta ||
        typeof result.meta !== "object" ||
        Array.isArray(result.meta)))
  ) {
    fail("D1 API returned an unsuccessful or malformed query result");
  }
  if (
    (result.meta?.changed_db !== undefined &&
      typeof result.meta.changed_db !== "boolean") ||
    (result.meta?.rows_written !== undefined &&
      (!Number.isInteger(result.meta.rows_written) ||
        result.meta.rows_written < 0))
  ) {
    fail("D1 query returned malformed write metadata");
  }
  if (
    result.meta?.changes !== undefined &&
    (!Number.isInteger(result.meta.changes) || result.meta.changes < 0)
  ) {
    fail("D1 query returned malformed write metadata");
  }
  if (
    result.meta?.changed_db === true ||
    result.meta?.rows_written > 0 ||
    result.meta?.changes > 0
  ) {
    fail("D1 metadata query reported a database write");
  }

  const rows = result.results;
  const kinds = new Set([
    "migration",
    "table",
    "index",
    "trigger",
    "view",
    "column",
    "index-column",
    "foreign-key",
  ]);
  if (
    rows.some(
      (row) =>
        !row ||
        typeof row !== "object" ||
        Array.isArray(row) ||
        Object.keys(row).sort().join(",") !== "detail,kind,name,owner" ||
        !kinds.has(row.kind) ||
        !["kind", "owner", "name"].every(
          (key) => typeof row[key] === "string",
        ) ||
        !["string", "null"].includes(
          row.detail === null ? "null" : typeof row.detail,
        ),
    )
  ) {
    fail("D1 metadata row is malformed");
  }
  const find = (kind, owner, name) =>
    rows.filter(
      (row) => row.kind === kind && row.owner === owner && row.name === name,
    );
  for (const name of CORE_UPGRADE_MIGRATIONS) {
    if (find("migration", "", name).length !== 1) {
      fail(`migration ledger is missing or duplicates ${name}`);
    }
  }
  for (const [table, columns] of Object.entries(TABLE_COLUMNS)) {
    if (find("table", table, table).length !== 1) {
      fail(`required table ${table} is missing`);
    }
    for (const column of columns) {
      if (find("column", table, column).length !== 1) {
        fail(`required column ${table}.${column} is missing`);
      }
    }
  }
  for (const [index, columns] of Object.entries(INDEX_COLUMNS)) {
    if (find("index", INDEX_TABLES[index], index).length !== 1) {
      fail(`required index ${index} is missing`);
    }
    const actual = rows
      .filter((row) => row.kind === "index-column" && row.owner === index)
      .sort((a, b) => Number(a.detail) - Number(b.detail));
    if (
      actual.length !== columns.length ||
      actual.some(
        (row, ordinal) =>
          row.detail !== String(ordinal) || row.name !== columns[ordinal],
      )
    ) {
      fail(`required index ${index} has unexpected columns`);
    }
  }
  for (const [trigger, table] of Object.entries(TRIGGERS)) {
    if (find("trigger", table, trigger).length !== 1) {
      fail(`required trigger ${trigger} is missing`);
    }
  }
  for (const view of VIEWS) {
    if (find("view", view, view).length !== 1) {
      fail(`required view ${view} is missing`);
    }
  }
  if (rows.some((row) => row.kind === "foreign-key")) {
    fail("repaired notification push tables still have foreign keys");
  }
  for (const trigger of [
    "account_deletion_notification_pushers_insert",
    "account_deletion_notification_pushers_update",
    "account_deletion_notification_push_jobs_insert",
  ]) {
    const sql = find("trigger", TRIGGERS[trigger], trigger)[0].detail;
    if (
      typeof sql !== "string" ||
      !sql.includes("account_deletion_targets") ||
      !sql.includes("actor_write_assertions") ||
      !sql.includes("RAISE(ABORT")
    ) {
      fail(`repaired push reservation trigger ${trigger} has unexpected SQL`);
    }
  }
  const activity = find(
    "index",
    "inbound_note_update_events",
    "inbound_note_update_event_activity_idx",
  )[0]?.detail;
  if (
    typeof activity !== "string" ||
    !/^CREATE\s+UNIQUE\s+INDEX\b/iu.test(activity)
  ) {
    fail("inbound update activity index must be unique");
  }
  const ownerHistory = find(
    "table",
    "actor_call_sessions",
    "actor_call_sessions",
  )[0]?.detail;
  if (
    typeof ownerHistory !== "string" ||
    !/PRIMARY\s+KEY\s*\(\s*local_actor_ap_id\s*,\s*id\s*\)/iu.test(ownerHistory)
  ) {
    fail("call history must be scoped to each local actor");
  }
  const due = find(
    "index",
    "delivery_queue",
    "delivery_queue_reconcile_due_idx",
  )[0]?.detail;
  if (
    typeof due !== "string" ||
    !/WHERE\s+status\s*=\s*'dead_letter'\s+AND\s+dlq_pending\s*=\s*1/iu.test(
      due,
    )
  ) {
    fail("delivery reconciliation due index has unexpected predicate");
  }
  return {
    kind: "yurumeet.core-upgrade-schema@v1",
    migrations: [...CORE_UPGRADE_MIGRATIONS],
    scope: "migration-0031-through-0041-prerequisites",
  };
}
