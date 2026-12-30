// Core 4.3.0 does not enforce the issuer pinned by migration 0043. Never
// activate that Worker on a database where the issuer custody table or its
// migration record is present. The earlier unpublished 0042 candidate used
// the same table, so its ledger name also makes an old Worker unsafe.
export const CORE_430_ISSUER_SCHEMA_QUERY = `
SELECT 'schema' AS kind, name, sql AS detail
FROM sqlite_schema WHERE name COLLATE NOCASE IN
  ('takosumi_oidc_issuer', 'media_staged_objects_insert', 'media_staged_objects_update')
UNION ALL
SELECT 'migration' AS kind, name, '' AS detail
FROM yurucommu_migrations
WHERE name COLLATE NOCASE IN ('0042_scoped_media_staged_references.sql',
  '0042_takosumi_oidc_issuer.sql', '0043_takosumi_oidc_issuer.sql')`;

// This query is deliberately distinct: its extra SELECTs require the 0043
// table and verify that the 0042 cleanup and first-issuer bootstrap are still
// fresh. Prior Takosumi subjects require trusted historical issuer custody and
// remain unsupported by this release path.
export const CORE_431_SCHEMA_QUERY = `${CORE_430_ISSUER_SCHEMA_QUERY}
UNION ALL
SELECT 'actor' AS kind, 'all' AS name, CAST(count(*) AS TEXT) AS detail
FROM actors
UNION ALL
SELECT 'subject' AS kind, 'takosumi' AS name, CAST(count(*) AS TEXT) AS detail
FROM actors WHERE takos_user_id >= 'takos:' AND takos_user_id < 'takos;'
UNION ALL
SELECT 'issuer-row' AS kind, 'slot' AS name, CAST(count(*) AS TEXT) AS detail
FROM takosumi_oidc_issuer
UNION ALL
SELECT 'remote-media' AS kind, 'references' AS name, CAST(count(*) AS TEXT) AS detail
FROM media_staged_references AS r JOIN objects AS o ON o.ap_id = r.source_id
WHERE r.source_kind = 'object' AND o.is_local = 0
UNION ALL
SELECT 'remote-media' AS kind, 'ambiguity' AS name, CAST(count(*) AS TEXT) AS detail
FROM media_staged_ambiguity AS a JOIN objects AS o ON o.ap_id = a.source_id
WHERE a.source_kind = 'object' AND o.is_local = 0`;

// Exact 0034 trigger bodies from the published Core 4.3.0 package. A 0042
// attempt can drop/recreate either trigger before its filename reaches the
// product ledger, so absence of the ledger alone is insufficient.
const OLD_INSERT = `CREATE TRIGGER media_staged_objects_insert AFTER INSERT ON objects
BEGIN INSERT INTO media_staged_source_inputs(source_kind,source_id,payload,is_json)
    VALUES('object',NEW.ap_id,coalesce(NEW.attachments_json,'[]'),1); END`;
const OLD_UPDATE = `CREATE TRIGGER media_staged_objects_update AFTER UPDATE OF ap_id,attachments_json ON objects
WHEN NEW.ap_id IS NOT OLD.ap_id OR NEW.attachments_json IS NOT OLD.attachments_json
BEGIN
  DELETE FROM media_staged_references WHERE source_kind='object' AND source_id=OLD.ap_id;
  DELETE FROM media_staged_ambiguity WHERE source_kind='object' AND source_id=OLD.ap_id;
  INSERT INTO media_staged_source_inputs(source_kind,source_id,payload,is_json)
    VALUES('object',NEW.ap_id,coalesce(NEW.attachments_json,'[]'),1);
END`;
const NEW_INSERT = `CREATE TRIGGER media_staged_objects_insert AFTER INSERT ON objects
WHEN NEW.is_local = 1
BEGIN
  INSERT INTO media_staged_source_inputs(source_kind,source_id,payload,is_json)
    VALUES('object',NEW.ap_id,coalesce(NEW.attachments_json,'[]'),1);
END`;
const NEW_UPDATE = `CREATE TRIGGER media_staged_objects_update AFTER UPDATE OF ap_id,attachments_json,is_local ON objects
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
const ISSUER_TABLE = `CREATE TABLE takosumi_oidc_issuer (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  issuer TEXT NOT NULL CHECK (length(issuer) BETWEEN 1 AND 2048)
)`;
const normalizeSql = (sql) =>
  sql.replace(/;\s*$/u, "").replace(/\s+/gu, " ").trim();

function refuse() {
  throw new Error(
    "Core 4.3.0 cannot serve a database with media migration or Takosumi OIDC issuer custody; use a matching newer Worker or forward repair",
  );
}

function refuse431() {
  throw new Error(
    "Core 4.3.1 D1 schema or prior Takosumi issuer custody is incomplete; verify original issuer history and repair forward",
  );
}

/** A positive answer requires one successful, read-only query of the bound
 * database. Any schema or ledger evidence, even a partial migration, blocks. */
export function validateCore430IssuerSchemaResults(queryResults) {
  if (!Array.isArray(queryResults) || queryResults.length !== 1) refuse();
  const result = queryResults[0];
  if (
    !result ||
    result.success !== true ||
    !Array.isArray(result.results) ||
    result.results.length !== 2 ||
    result.results.some(
      (row) =>
        !row ||
        typeof row !== "object" ||
        Array.isArray(row) ||
        Object.keys(row).sort().join(",") !== "detail,kind,name" ||
        !["schema", "migration"].includes(row.kind) ||
        typeof row.name !== "string" ||
        typeof row.detail !== "string",
    ) ||
    (result.meta !== undefined &&
      (!result.meta ||
        typeof result.meta !== "object" ||
        Array.isArray(result.meta))) ||
    (result.meta?.changed_db !== undefined &&
      typeof result.meta.changed_db !== "boolean") ||
    (result.meta?.rows_written !== undefined &&
      (!Number.isSafeInteger(result.meta.rows_written) ||
        result.meta.rows_written < 0)) ||
    (result.meta?.changes !== undefined &&
      (!Number.isSafeInteger(result.meta.changes) ||
        result.meta.changes < 0)) ||
    result.meta?.changed_db === true ||
    result.meta?.rows_written > 0 ||
    result.meta?.changes > 0
  )
    refuse();
  const rows = result.results;
  const find = (kind, name) =>
    rows.filter((row) => row.kind === kind && row.name.toLowerCase() === name);
  if (
    rows.some(
      (row) =>
        row.kind === "migration" ||
        row.name.toLowerCase() === "takosumi_oidc_issuer",
    ) ||
    find("schema", "media_staged_objects_insert").length !== 1 ||
    find("schema", "media_staged_objects_update").length !== 1 ||
    normalizeSql(find("schema", "media_staged_objects_insert")[0].detail) !==
      normalizeSql(OLD_INSERT) ||
    normalizeSql(find("schema", "media_staged_objects_update")[0].detail) !==
      normalizeSql(OLD_UPDATE)
  )
    refuse();
  return { kind: "yurumeet.core-430-issuer-schema@v1", safeForCore430: true };
}

export function validateCore431SchemaResults(queryResults) {
  if (!Array.isArray(queryResults) || queryResults.length !== 1) refuse431();
  const result = queryResults[0];
  if (
    !result ||
    result.success !== true ||
    !Array.isArray(result.results) ||
    (result.meta !== undefined &&
      (!result.meta ||
        typeof result.meta !== "object" ||
        Array.isArray(result.meta))) ||
    (result.meta?.changed_db !== undefined &&
      typeof result.meta.changed_db !== "boolean") ||
    (result.meta?.rows_written !== undefined &&
      (!Number.isSafeInteger(result.meta.rows_written) ||
        result.meta.rows_written < 0)) ||
    (result.meta?.changes !== undefined &&
      (!Number.isSafeInteger(result.meta.changes) ||
        result.meta.changes < 0)) ||
    result.meta?.changed_db === true ||
    result.meta?.rows_written > 0 ||
    result.meta?.changes > 0 ||
    result.results.some(
      (row) =>
        !row ||
        typeof row !== "object" ||
        Array.isArray(row) ||
        Object.keys(row).sort().join(",") !== "detail,kind,name" ||
        typeof row.kind !== "string" ||
        typeof row.name !== "string" ||
        typeof row.detail !== "string",
    )
  )
    refuse431();
  const rows = result.results;
  const find = (kind, name) =>
    rows.filter((row) => row.kind === kind && row.name.toLowerCase() === name);
  for (const [kind, name] of [
    ["migration", "0042_scoped_media_staged_references.sql"],
    ["migration", "0043_takosumi_oidc_issuer.sql"],
  ])
    if (find(kind, name).length !== 1) refuse431();
  if (find("migration", "0042_takosumi_oidc_issuer.sql").length !== 0)
    refuse431();
  for (const [name, sql] of [
    ["media_staged_objects_insert", NEW_INSERT],
    ["media_staged_objects_update", NEW_UPDATE],
    ["takosumi_oidc_issuer", ISSUER_TABLE],
  ]) {
    const found = find("schema", name);
    if (
      found.length !== 1 ||
      normalizeSql(found[0].detail) !== normalizeSql(sql)
    )
      refuse431();
  }
  for (const [kind, name] of [
    ["actor", "all"],
    ["subject", "takosumi"],
    ["issuer-row", "slot"],
    ["remote-media", "references"],
    ["remote-media", "ambiguity"],
  ]) {
    const found = find(kind, name);
    if (found.length !== 1 || found[0].detail !== "0") refuse431();
  }
  if (rows.length !== 10) refuse431();
  return { kind: "yurumeet.core-431-schema@v1", safeForCore431Fresh: true };
}
