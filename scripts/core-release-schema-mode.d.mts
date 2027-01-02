export const CORE_431_CANDIDATE_MIGRATION_SHA256: Record<string, string>;
export const CORE_435_CANDIDATE_MIGRATION_SHA256: Record<string, string>;
export function candidateMigrationSha256(
  version: string,
): Record<string, string>;

export function selectCoreReleaseSchemaMode(input: {
  packageJson: { dependencies?: Record<string, string> };
  lock: {
    workspaces?: Record<string, { dependencies?: Record<string, string> }>;
    packages?: Record<string, [string, string, unknown, string]>;
  };
  installed: Record<string, string | undefined>;
  migrations: string[];
  migrationDigests?: Record<string, string>;
}):
  | "4.3.0"
  | "4.3.1"
  | "4.3.2"
  | "4.3.4"
  | "4.3.5"
  | "4.3.6"
  | "4.3.7"
  | "4.3.8"
  | "4.3.9";

export function currentCoreReleaseSchemaMode(
  repo: string,
):
  | "4.3.0"
  | "4.3.1"
  | "4.3.2"
  | "4.3.4"
  | "4.3.5"
  | "4.3.6"
  | "4.3.7"
  | "4.3.8"
  | "4.3.9";
export function requireCodeOnlyWriterBoundary(
  mode:
    | "4.3.0"
    | "4.3.1"
    | "4.3.2"
    | "4.3.4"
    | "4.3.5"
    | "4.3.6"
    | "4.3.7"
    | "4.3.8"
    | "4.3.9",
): void;
