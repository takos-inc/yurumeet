export const CORE_430_ISSUER_SCHEMA_QUERY: string;

export function validateCore430IssuerSchemaResults(queryResults: unknown): {
  kind: "yurumeet.core-430-issuer-schema@v1";
  safeForCore430: true;
};
