import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  currentCoreReleaseSchemaMode,
  requireCodeOnlyWriterBoundary,
  CORE_435_CANDIDATE_MIGRATION_SHA256,
  candidateMigrationSha256,
  selectCoreReleaseSchemaMode,
} from "./core-release-schema-mode.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const packageJson = JSON.parse(readFileSync(`${repo}/package.json`, "utf8"));
const lock = Bun.JSONC.parse(readFileSync(`${repo}/bun.lock`, "utf8")) as {
  workspaces: Record<string, { dependencies: Record<string, string> }>;
  packages: Record<string, [string, string, unknown, string]>;
};
const migrations = readdirSync(
  `${repo}/node_modules/@takosjp/yurucommu-core/migrations`,
)
  .filter((name) => /^\d{4}_.+\.sql$/u.test(name))
  .sort();
const packages = ["@takosjp/yurucommu-core", "@takosjp/yurucommu-api"];

// The installed pair may already be the next release. Keep the two synthetic
// inputs independent and check the real manifest and lock separately below.
function input(
  version:
    | "4.3.0"
    | "4.3.1"
    | "4.3.2"
    | "4.3.4"
    | "4.3.5"
    | "4.3.6"
    | "4.3.7"
    | "4.3.8"
    | "4.3.9",
) {
  const fixture = {
    packageJson: structuredClone(packageJson),
    lock: structuredClone(lock),
    installed: {} as Record<string, string>,
    migrations: migrations.filter(
      (name) => !Object.hasOwn(CORE_435_CANDIDATE_MIGRATION_SHA256, name),
    ),
    migrationDigests: {} as Record<string, string>,
  };
  for (const name of packages) {
    fixture.packageJson.dependencies[name] = `^${version}`;
    fixture.lock.workspaces[""].dependencies[name] = `^${version}`;
    fixture.lock.packages[name][0] = `${name}@${version}`;
    fixture.installed[name] = version;
  }
  return fixture;
}

test("checks the actual frozen Core/API release and the exact installed migration count", () => {
  const [core, api] = packages.map(
    (name) =>
      JSON.parse(
        readFileSync(`${repo}/node_modules/${name}/package.json`, "utf8"),
      ).version,
  );
  expect([
    "4.3.0",
    "4.3.1",
    "4.3.2",
    "4.3.4",
    "4.3.5",
    "4.3.6",
    "4.3.7",
    "4.3.8",
    "4.3.9",
  ]).toContain(core);
  expect(api).toBe(core);
  expect(currentCoreReleaseSchemaMode(repo)).toBe(core);
  expect(migrations).toHaveLength(
    40 + Object.keys(candidateMigrationSha256(core)).length,
  );
});

test("accepts only the 40-migration sequence for a frozen 4.3.0 pair", () => {
  const previous = input("4.3.0");
  expect(selectCoreReleaseSchemaMode(previous)).toBe("4.3.0");
  previous.migrations.push("0042_scoped_media_staged_references.sql");
  expect(() => selectCoreReleaseSchemaMode(previous)).toThrow();
});

test.each([
  "4.3.1",
  "4.3.2",
  "4.3.4",
  "4.3.5",
  "4.3.6",
  "4.3.7",
  "4.3.8",
  "4.3.9",
] as const)(
  "recognizes only an exact paired %s candidate with every numbered migration",
  (version) => {
    const candidate = input(version);
    candidate.migrations.push(
      "0042_scoped_media_staged_references.sql",
      "0043_takosumi_oidc_issuer.sql",
      ...(["4.3.5", "4.3.6", "4.3.7", "4.3.8", "4.3.9"].includes(version)
        ? ["0044_former_recipient_names.sql"]
        : []),
    );
    candidate.migrationDigests = { ...candidateMigrationSha256(version) };
    expect(selectCoreReleaseSchemaMode(candidate)).toBe(version);
    for (const mutate of [
      (copy: typeof candidate) => {
        copy.installed["@takosjp/yurucommu-api"] = "4.3.0";
      },
      (copy: typeof candidate) => {
        copy.lock.packages["@takosjp/yurucommu-core"][0] =
          "@takosjp/yurucommu-core@4.3.0";
      },
      (copy: typeof candidate) => {
        copy.lock.workspaces[""].dependencies["@takosjp/yurucommu-api"] =
          "^4.3.0";
      },
      (copy: typeof candidate) => {
        copy.migrations.pop();
      },
      (copy: typeof candidate) => {
        copy.migrations[40] = "0042_takosumi_oidc_issuer.sql";
      },
      (copy: typeof candidate) => {
        copy.migrationDigests["0042_scoped_media_staged_references.sql"] =
          "0".repeat(64);
      },
      (copy: typeof candidate) => {
        copy.migrationDigests[copy.migrations.at(-1)!] = "0".repeat(64);
      },
      (copy: typeof candidate) => {
        copy.migrations.push("0045_unreviewed.sql");
      },
    ]) {
      const changed = structuredClone(candidate);
      mutate(changed);
      expect(() => selectCoreReleaseSchemaMode(changed)).toThrow();
    }
  },
);

test("blocks first code-only promotion after 4.3.0 without trusted prior-writer stop proof", () => {
  expect(requireCodeOnlyWriterBoundary("4.3.0")).toBeUndefined();
  for (const mode of [
    "4.3.1",
    "4.3.2",
    "4.3.4",
    "4.3.5",
    "4.3.6",
    "4.3.7",
    "4.3.8",
    "4.3.9",
  ] as const) {
    expect(() => requireCodeOnlyWriterBoundary(mode)).toThrow(
      /prior 4\.3\.0 writer was stopped/,
    );
  }
});
