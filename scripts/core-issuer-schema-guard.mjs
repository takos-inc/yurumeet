// Core 4.3.0 does not enforce the issuer pinned by migration 0043. Never
// activate that Worker on a database where the issuer custody table or its
// migration record is present. The earlier unpublished 0042 candidate used
// the same table, so its ledger name also makes an old Worker unsafe.
export const CORE_430_ISSUER_SCHEMA_QUERY = `
SELECT 'schema' AS kind, name
FROM sqlite_schema WHERE name = 'takosumi_oidc_issuer' COLLATE NOCASE
UNION ALL
SELECT 'migration' AS kind, name
FROM yurucommu_migrations
WHERE name COLLATE NOCASE IN ('0042_takosumi_oidc_issuer.sql', '0043_takosumi_oidc_issuer.sql')`;

function refuse() {
  throw new Error(
    "Core 4.3.0 cannot serve a database with Takosumi OIDC issuer custody; use a matching newer Worker or forward repair",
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
    result.results.length !== 0 ||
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
  return { kind: "yurumeet.core-430-issuer-schema@v1", safeForCore430: true };
}
