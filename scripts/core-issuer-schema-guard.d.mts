export const CORE_430_ISSUER_SCHEMA_QUERY: string;
export const CORE_431_SCHEMA_QUERY: string;

export function validateCore430IssuerSchemaResults(queryResults: unknown): {
  kind: "yurumeet.core-430-issuer-schema@v1";
  safeForCore430: true;
};

export function validateCore431SchemaResults(queryResults: unknown): {
  kind: "yurumeet.core-431-schema@v1";
  safeForCore431Fresh: true;
};
