import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import {
  CORE_UPGRADE_MIGRATIONS,
  CORE_UPGRADE_SCHEMA_QUERY,
} from "./core-upgrade-schema.mjs";

// Read exactly the product SQL used for installation. Do not construct an
// approximation from the requirements of the preflight under test.
export function metadataRows(options: { actorForeignKey?: boolean } = {}) {
  const bundle = JSON.parse(
    readFileSync(
      new URL(
        "../deploy/takoform/migrations/schema-bundle.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as { entries: Array<{ name: string; sql: string }> };
  const names = bundle.entries.map((entry) => entry.name);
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
    for (const entry of bundle.entries)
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
    return db.query(CORE_UPGRADE_SCHEMA_QUERY).all() as Record<
      string,
      unknown
    >[];
  } finally {
    db.close();
  }
}
