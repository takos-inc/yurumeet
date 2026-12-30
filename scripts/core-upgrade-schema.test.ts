import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  CORE_UPGRADE_MIGRATIONS,
  CORE_UPGRADE_SCHEMA_QUERY,
  validateCoreUpgradeQueryResults,
} from "./core-upgrade-schema.mjs";

import { metadataRows } from "./core-upgrade-fixture.ts";
import {
  CORE_430_ISSUER_SCHEMA_QUERY,
  CORE_431_SCHEMA_QUERY,
  validateCore430IssuerSchemaResults,
  validateCore431SchemaResults,
} from "./core-issuer-schema-guard.mjs";

function response(rows: unknown[], meta: Record<string, unknown> = {}) {
  return [{ success: true, results: rows, meta }];
}

describe("Core 4.3.0 D1 upgrade readiness", () => {
  test("uses only fixed read-only metadata sources, not the stale platform ledger", () => {
    expect(CORE_UPGRADE_SCHEMA_QUERY).toContain("yurucommu_migrations");
    expect(CORE_UPGRADE_SCHEMA_QUERY).not.toContain("_cf_migrations");
    expect(CORE_UPGRADE_SCHEMA_QUERY).not.toMatch(
      /\b(?:INSERT|UPDATE|DELETE|CREATE|DROP|ALTER)\b/iu,
    );
  });

  test("accepts the bounded target metadata shape", () => {
    expect(CORE_UPGRADE_SCHEMA_QUERY.split("\nUNION ALL\n")).toHaveLength(5);
    expect(validateCoreUpgradeQueryResults(response(metadataRows()))).toEqual({
      kind: "yurumeet.core-upgrade-schema@v1",
      migrations: CORE_UPGRADE_MIGRATIONS,
      scope: "migration-0031-through-0041-prerequisites",
    });
  });

  test("rejects a missing part of the current schema even with a complete ledger", () => {
    const rows = metadataRows();
    for (const [kind, name] of [
      ["trigger", "talk_reads_member_epoch"],
      ["table", "inbound_object_deletions"],
      ["index", "inbound_note_update_event_object_sequence_idx"],
      ["column", "endpoint_recovery_pending"],
      ["trigger", "account_deletion_actor_call_sessions_delete"],
      ["migration", "0041_call_sessions_actor_scope.sql"],
    ]) {
      const incomplete = rows.filter(
        (row) => row.kind !== kind || row.name !== name,
      );
      expect(incomplete).toHaveLength(rows.length - 1);
      expect(() =>
        validateCoreUpgradeQueryResults(response(incomplete)),
      ).toThrow();
    }
  });

  test("requires owner-scoped call history and unique federation events", () => {
    const rows = metadataRows();
    for (const [kind, name, detail] of [
      [
        "table",
        "actor_call_sessions",
        "CREATE TABLE actor_call_sessions (id TEXT PRIMARY KEY)",
      ],
      [
        "index",
        "inbound_note_update_event_activity_idx",
        "CREATE INDEX inbound_note_update_event_activity_idx ON inbound_note_update_events(activity_ap_id)",
      ],
    ]) {
      const wrong = rows.map((row) =>
        row.kind === kind && row.name === name ? { ...row, detail } : row,
      );
      expect(() => validateCoreUpgradeQueryResults(response(wrong))).toThrow();
    }
  });

  test("rejects an old 0030-only database", () => {
    const db = new Database(":memory:");
    let rows: Record<string, unknown>[] = [];
    try {
      db.exec("CREATE TABLE yurucommu_migrations (name TEXT PRIMARY KEY)");
      db.exec(
        "INSERT INTO yurucommu_migrations(name) VALUES ('0030_media_blob_deletion_jobs.sql')",
      );
      db.exec(
        "CREATE TABLE media_blob_deletion_jobs (r2_key TEXT PRIMARY KEY, uploader_ap_id TEXT)",
      );
      db.exec(
        "CREATE INDEX media_blob_deletion_jobs_uploader_idx ON media_blob_deletion_jobs(uploader_ap_id)",
      );
      rows = db.query(CORE_UPGRADE_SCHEMA_QUERY).all() as Record<
        string,
        unknown
      >[];
    } finally {
      db.close();
    }
    expect(() => validateCoreUpgradeQueryResults(response(rows))).toThrow(
      "0031_account_deletion_reservations.sql",
    );
  });

  test("rejects a missing migration, column, index, or reservation trigger", () => {
    const cases = [
      ["migration", "0036_notification_push_actor_fk_repair.sql"],
      ["column", "dlq_pending"],
      ["index", "delivery_queue_reconcile_due_idx"],
      ["trigger", "account_deletion_notification_push_jobs_insert"],
    ];
    for (const [kind, name] of cases) {
      const rows = metadataRows().filter(
        (row) => row.kind !== kind || row.name !== name,
      );
      expect(() => validateCoreUpgradeQueryResults(response(rows))).toThrow();
    }
  });

  test("rejects duplicate ledger rows and altered index or reservation guards", () => {
    const rows = metadataRows();
    const migration = rows.find(
      (row) =>
        row.kind === "migration" && row.name === CORE_UPGRADE_MIGRATIONS[0],
    );
    expect(migration).toBeDefined();
    expect(() =>
      validateCoreUpgradeQueryResults(response([...rows, migration!])),
    ).toThrow(/duplicates/);

    const wrongIndex = rows.map((row) =>
      row.kind === "index-column" &&
      row.owner === "media_upload_lifetimes_due_idx" &&
      row.name === "expires_at"
        ? { ...row, name: "created_at" }
        : row,
    );
    expect(() => validateCoreUpgradeQueryResults(response(wrongIndex))).toThrow(
      /unexpected columns/,
    );

    const weakGuard = rows.map((row) =>
      row.kind === "trigger" &&
      row.name === "account_deletion_notification_pushers_insert"
        ? {
            ...row,
            detail:
              "CREATE TRIGGER account_deletion_notification_pushers_insert SELECT 1",
          }
        : row,
    );
    expect(() => validateCoreUpgradeQueryResults(response(weakGuard))).toThrow(
      /unexpected SQL/,
    );
  });

  test("rejects an actor foreign key in the final push table", () => {
    expect(() =>
      validateCoreUpgradeQueryResults(
        response(metadataRows({ actorForeignKey: true })),
      ),
    ).toThrow("still have foreign keys");
  });

  test("rejects denied, malformed, or write-reported query results", () => {
    const rows = metadataRows();
    for (const result of [
      null,
      [],
      [{ success: false, results: rows }],
      [{ success: true, results: null }],
      response(rows, { changed_db: true }),
      response(rows, { rows_written: 1 }),
      response(rows, { changes: 1 }),
      response(rows, { changes: "0" }),
      response(rows, { rows_written: "0" }),
    ]) {
      expect(() => validateCoreUpgradeQueryResults(result)).toThrow();
    }
  });
});

describe("Core 4.3.1 candidate schema and fresh issuer custody", () => {
  const newInsert = `CREATE TRIGGER media_staged_objects_insert AFTER INSERT ON objects
WHEN NEW.is_local = 1
BEGIN
  INSERT INTO media_staged_source_inputs(source_kind,source_id,payload,is_json)
    VALUES('object',NEW.ap_id,coalesce(NEW.attachments_json,'[]'),1);
END`;
  const newUpdate = `CREATE TRIGGER media_staged_objects_update AFTER UPDATE OF ap_id,attachments_json,is_local ON objects
WHEN NEW.ap_id IS NOT OLD.ap_id
  OR NEW.attachments_json IS NOT OLD.attachments_json
  OR NEW.is_local IS NOT OLD.is_local
BEGIN
  DELETE FROM media_staged_references WHERE source_kind='object' AND source_id=OLD.ap_id;
  DELETE FROM media_staged_ambiguity WHERE source_kind='object' AND source_id=OLD.ap_id;
  INSERT INTO media_staged_source_inputs(source_kind,source_id,payload,is_json)
    SELECT 'object',NEW.ap_id,coalesce(NEW.attachments_json,'[]'),1
    WHERE NEW.is_local = 1;
END`;
  const issuerTable = `CREATE TABLE takosumi_oidc_issuer (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  issuer TEXT NOT NULL CHECK (length(issuer) BETWEEN 1 AND 2048)
)`;
  const candidate = (): Array<{
    kind: string;
    name: string;
    detail: string;
  }> => [
    ...(metadataRows({}, CORE_430_ISSUER_SCHEMA_QUERY).map((row) => ({
      ...row,
      detail:
        row.name === "media_staged_objects_insert"
          ? newInsert
          : row.name === "media_staged_objects_update"
            ? newUpdate
            : row.detail,
    })) as Array<{ kind: string; name: string; detail: string }>),
    {
      kind: "migration",
      name: "0042_scoped_media_staged_references.sql",
      detail: "",
    },
    { kind: "migration", name: "0043_takosumi_oidc_issuer.sql", detail: "" },
    { kind: "schema", name: "takosumi_oidc_issuer", detail: issuerTable },
    { kind: "actor", name: "all", detail: "0" },
    { kind: "subject", name: "takosumi", detail: "0" },
    { kind: "issuer-row", name: "slot", detail: "0" },
    { kind: "remote-media", name: "references", detail: "0" },
    { kind: "remote-media", name: "ambiguity", detail: "0" },
  ];
  const result = (rows: unknown[], meta: Record<string, unknown> = {}) => [
    { success: true, results: rows, meta },
  ];

  test("uses a fixed read-only query and accepts only the complete fresh 0042/0043 shape", () => {
    expect(CORE_431_SCHEMA_QUERY).toContain("yurucommu_migrations");
    expect(CORE_431_SCHEMA_QUERY).toContain("takosumi_oidc_issuer");
    expect(CORE_431_SCHEMA_QUERY).toContain("takos_user_id");
    expect(CORE_431_SCHEMA_QUERY).not.toContain("_cf_migrations");
    expect(CORE_431_SCHEMA_QUERY).not.toMatch(
      /\b(?:INSERT|UPDATE|DELETE|CREATE|DROP|ALTER)\b/iu,
    );
    expect(validateCore431SchemaResults(result(candidate()))).toEqual({
      kind: "yurumeet.core-431-schema@v1",
      safeForCore431Fresh: true,
    });
  });

  test("rejects incomplete ledger/schema, prior subjects, remote references and uncertain readback", () => {
    const rows = candidate();
    for (const row of rows) {
      expect(() =>
        validateCore431SchemaResults(
          result(rows.filter((item) => item !== row)),
        ),
      ).toThrow(/4\.3\.1/);
    }
    expect(() =>
      validateCore431SchemaResults(
        result([
          ...rows,
          {
            kind: "migration",
            name: "0042_takosumi_oidc_issuer.sql",
            detail: "",
          },
        ]),
      ),
    ).toThrow(/4\.3\.1/);
    for (const name of ["all", "takosumi", "slot", "references", "ambiguity"]) {
      expect(() =>
        validateCore431SchemaResults(
          result(
            rows.map((row) =>
              row.name === name ? { ...row, detail: "1" } : row,
            ),
          ),
        ),
      ).toThrow(/4\.3\.1/);
    }
    expect(() =>
      validateCore431SchemaResults(
        result(
          rows.map((row) =>
            row.name === "media_staged_objects_insert"
              ? {
                  ...row,
                  detail: String(row.detail).replace("'object'", "'OBJECT'"),
                }
              : row,
          ),
        ),
      ),
    ).toThrow(/4\.3\.1/);
    expect(() =>
      validateCore431SchemaResults(result(rows, { rows_written: 1 })),
    ).toThrow(/4\.3\.1/);
    expect(() => validateCore431SchemaResults(null)).toThrow(/4\.3\.1/);
    expect(() =>
      validateCore431SchemaResults(result([...rows, ...rows])),
    ).toThrow(/4\.3\.1/);
  });
});

describe("Core 4.3.0 issuer custody exclusion", () => {
  const result = (rows: unknown[], meta: Record<string, unknown> = {}) => [
    { success: true, results: rows, meta },
  ];

  test("reads the actual schema and product ledger without writing", () => {
    expect(CORE_430_ISSUER_SCHEMA_QUERY).toContain("sqlite_schema");
    expect(CORE_430_ISSUER_SCHEMA_QUERY).toContain("yurucommu_migrations");
    expect(CORE_430_ISSUER_SCHEMA_QUERY).toContain(
      "0043_takosumi_oidc_issuer.sql",
    );
    expect(CORE_430_ISSUER_SCHEMA_QUERY).not.toContain("_cf_migrations");
    expect(CORE_430_ISSUER_SCHEMA_QUERY).not.toMatch(
      /\b(?:INSERT|UPDATE|DELETE|CREATE|DROP|ALTER)\b/iu,
    );
    const rows = metadataRows({}, CORE_430_ISSUER_SCHEMA_QUERY);
    expect(validateCore430IssuerSchemaResults(result(rows))).toEqual({
      kind: "yurumeet.core-430-issuer-schema@v1",
      safeForCore430: true,
    });
    for (const name of [
      "0042_scoped_media_staged_references.sql",
      "0042_takosumi_oidc_issuer.sql",
      "0043_takosumi_oidc_issuer.sql",
    ]) {
      expect(() =>
        validateCore430IssuerSchemaResults(
          result([...rows, { kind: "migration", name, detail: "" }]),
        ),
      ).toThrow(/issuer custody/);
    }
    expect(() =>
      validateCore430IssuerSchemaResults(
        result([
          ...rows,
          {
            kind: "schema",
            name: "TAKOSUMI_OIDC_ISSUER",
            detail: "CREATE TABLE x",
          },
        ]),
      ),
    ).toThrow(/issuer custody/);
  });

  test("rejects missing, changed or partially applied 0042 media triggers without a ledger", () => {
    const rows = metadataRows({}, CORE_430_ISSUER_SCHEMA_QUERY);
    for (const name of [
      "media_staged_objects_insert",
      "media_staged_objects_update",
    ]) {
      expect(() =>
        validateCore430IssuerSchemaResults(
          result(rows.filter((row) => row.name !== name)),
        ),
      ).toThrow(/issuer custody/);
      expect(() =>
        validateCore430IssuerSchemaResults(
          result(
            rows.map((row) =>
              row.name === name
                ? { ...row, detail: `${row.detail} WHEN NEW.is_local = 1` }
                : row,
            ),
          ),
        ),
      ).toThrow(/issuer custody/);
    }
    expect(() =>
      validateCore430IssuerSchemaResults(
        result(
          rows.map((row) =>
            row.name === "media_staged_objects_insert"
              ? {
                  ...row,
                  detail: String(row.detail).replace("'object'", "'OBJECT'"),
                }
              : row,
          ),
        ),
      ),
    ).toThrow(/issuer custody/);
  });

  test("unknown, partial, or write-reported readback cannot authorize old code", () => {
    for (const value of [
      null,
      [],
      [{ success: false, results: [] }],
      [{ success: true, results: null }],
      result([], { changed_db: true }),
      result([], { rows_written: 1 }),
      result([], { changes: 1 }),
      result([], { rows_written: "0" }),
    ]) {
      expect(() => validateCore430IssuerSchemaResults(value)).toThrow(
        /issuer custody/,
      );
    }
  });
});
