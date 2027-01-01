import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CORE_UPGRADE_MIGRATIONS,
  CORE_UPGRADE_SCHEMA_QUERY,
} from "./core-upgrade-schema.mjs";
import {
  candidateMigrationSha256,
  currentCoreReleaseSchemaMode,
} from "./core-release-schema-mode.mjs";
import { native430Fixture } from "./native-430-fixture.ts";

type BundleEntry = { name: string; sha256: string; sql: string };

const applicationRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const native430FixtureRoot = await native430Fixture(applicationRoot);
const native430Bundle = JSON.parse(
  readFileSync(
    join(native430FixtureRoot, "deploy/takoform/migrations/schema-bundle.json"),
    "utf8",
  ),
) as { entries: BundleEntry[] };
const currentBundle = JSON.parse(
  readFileSync(
    join(applicationRoot, "deploy/takoform/migrations/schema-bundle.json"),
    "utf8",
  ),
) as { entries: BundleEntry[] };

function digest(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

function exactHistoricalEntries() {
  if (
    native430Bundle.entries.length !== 40 ||
    native430Bundle.entries[0]?.name !== "0001_init.sql" ||
    native430Bundle.entries
      .slice(-2)
      .map((entry) => entry.name)
      .join() !==
      "0040_delivery_endpoint_recovery.sql,0041_call_sessions_actor_scope.sql"
  )
    throw new Error("unexpected pinned Core 4.3.0 migration fixture");

  const mode = currentCoreReleaseSchemaMode(applicationRoot);
  if (mode === "4.3.0") {
    if (
      JSON.stringify(currentBundle.entries) !==
      JSON.stringify(native430Bundle.entries)
    )
      throw new Error(
        "checked-in Core 4.3.0 bundle differs from its pinned fixture",
      );
    return native430Bundle.entries;
  }

  const suffixDigests = candidateMigrationSha256(mode);
  const suffixNames = Object.keys(suffixDigests);
  if (
    currentBundle.entries.length !== 40 + suffixNames.length ||
    JSON.stringify(
      currentBundle.entries.slice(0, 40).map((entry) => entry.name),
    ) !== JSON.stringify(native430Bundle.entries.map((entry) => entry.name)) ||
    JSON.stringify(currentBundle.entries.slice(0, 40)) !==
      JSON.stringify(native430Bundle.entries)
  )
    throw new Error(
      `Core ${mode} bundle does not retain the pinned 40-file Core 4.3.0 prefix`,
    );

  const migrationDirectory = join(
    applicationRoot,
    "node_modules/@takosjp/yurucommu-core/migrations",
  );
  for (const [index, name] of suffixNames.entries()) {
    const expected = suffixDigests[name];
    const entry = currentBundle.entries[40 + index];
    const source = readFileSync(join(migrationDirectory, name));
    if (
      entry?.name !== name ||
      entry.sha256 !== `sha256:${expected}` ||
      digest(Buffer.from(entry.sql, "utf8")) !== expected ||
      digest(source) !== expected ||
      !source.equals(Buffer.from(entry.sql, "utf8"))
    )
      throw new Error(
        `Core ${mode} migration bytes differ from the pinned candidate: ${name}`,
      );
  }
  return native430Bundle.entries;
}

const historicalCore430Entries = exactHistoricalEntries();

export function verifiedCore430BundleEntries() {
  return historicalCore430Entries;
}

// Read exactly the product SQL used for installation. Do not construct an
// approximation from the requirements of the preflight under test.
export function metadataRows(
  options: { actorForeignKey?: boolean } = {},
  query = CORE_UPGRADE_SCHEMA_QUERY,
) {
  const bundleEntries = verifiedCore430BundleEntries();
  const names = bundleEntries.map((entry) => entry.name);
  if (
    names.length !== 40 ||
    names[0] !== "0001_init.sql" ||
    names.slice(-CORE_UPGRADE_MIGRATIONS.length).join() !==
      CORE_UPGRADE_MIGRATIONS.join()
  )
    throw new Error("unexpected Core 4.3.0 migration sequence");
  const db = new Database(":memory:");
  try {
    db.exec("PRAGMA foreign_keys = ON");
    for (const entry of bundleEntries)
      db.transaction(() => db.exec(entry.sql)).immediate();
    db.exec(
      "CREATE TABLE yurucommu_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, applied_at TEXT)",
    );
    const record = db.query(
      "INSERT INTO yurucommu_migrations (name, applied_at) VALUES (?, ?)",
    );
    for (const name of names) record.run(name, "portable-schema-fixture");
    if (db.query("PRAGMA foreign_key_check").all().length)
      throw new Error("inconsistent schema fixture");
    if (options.actorForeignKey)
      db.exec(
        "ALTER TABLE notification_pushers ADD COLUMN stale_actor TEXT REFERENCES actors(ap_id) ON DELETE CASCADE",
      );
    return db.query(query).all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
}
