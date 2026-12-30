import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { build, stop } from "esbuild";

import { contentTypeFor, createEntrySource } from "./build-takos-worker.ts";
import {
  bindingTestScratchRoot,
  bindingTestPersistence,
  newBindingTestDirectory,
} from "./binding-test-scratch.ts";
import { currentCoreReleaseSchemaMode } from "./core-release-schema-mode.mjs";
import { PRODUCT_WIRE_IDENTITY } from "../src/product-identity.ts";
import {
  assertClosedD1SeedUnchanged,
  assertClosedStoreInventoriesEqual,
  cloneClosedD1Seed,
  cloneClosedStores,
  dataSnapshot,
  inventoryClosedStores,
  qualifyStorageRestore,
} from "./release-storage-restore.mjs";
import type {
  ClosedD1Seed,
  SnapshotBatchResult,
  SnapshotStatement,
} from "./release-storage-restore.mjs";

const repo = new URL("../", import.meta.url).pathname;
const coreVersion = currentCoreReleaseSchemaMode(repo);
const expectedMigrationCount = coreVersion === "4.3.0" ? 40 : 42;
const expectedSchemaHash =
  coreVersion === "4.3.0"
    ? "d466743c90ee8cfd34432ed3318c9b6f57030ae6121b348a7f98cd524181bc7b"
    : "771c4e64109b641cb269192687fd187550a79fcf752e59f3c2bfa2f0ff45987d";
const temporaryDirectories: string[] = [];
const smokeChildDeadlineMs = 30_000;
// The normal smoke prepares one closed D1 seed and runs five
// native stages. Let its 120s supervisor finish process-group termination and
// pipe draining before the outer Bun timeout.
const qualifyingSmokeChildDeadlineMs = 120_000 + 5_000;
const fixtureOrigin = "https://release-smoke.yurumeet.invalid";
const smokeHtml =
  '<!doctype html><html><head><title>Yurumeet</title></head><body><div id="root"></div></body></html>';

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

function entrySource() {
  return createEntrySource({
    "index.html": {
      contentType: "text/html; charset=utf-8",
      body: Buffer.from(smokeHtml).toString("base64"),
    },
    // The real manifest and one of its icons, so the artifact smoke's
    // web-app-manifest check sees what the build embeds from public/.
    ...Object.fromEntries(
      ["manifest.webmanifest", "icons/yurumeet-192.png"].map((path) => [
        path,
        {
          contentType: contentTypeFor(path),
          body: readFileSync(join(repo, "public", path)).toString("base64"),
        },
      ]),
    ),
  });
}

async function generatedArtifact(directory: string, source = entrySource()) {
  const artifactPath = join(directory, "yurumeet-worker.js");
  try {
    await build({
      stdin: {
        contents: source,
        resolveDir: join(repo, "scripts"),
        sourcefile: "takos-entry.generated.ts",
        loader: "ts",
      },
      outfile: artifactPath,
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2022",
      conditions: ["workerd", "worker", "browser"],
      external: ["cloudflare:*", "node:*"],
    });
  } finally {
    stop();
  }
  return artifactPath;
}

async function smoke(
  artifactPath: string,
  deadlineMs = smokeChildDeadlineMs,
  childScript = "scripts/smoke-release-worker.mjs",
) {
  const bytes = await Bun.file(artifactPath).bytes();
  const digest = createHash("sha256").update(bytes).digest("hex");
  // Only the child creates disposable native-binding stores. Keep artifact
  // generation, the parent and the release CLI on their normal filesystem.
  const fixtureRoot = bindingTestScratchRoot();
  let fixture: string | undefined;
  if (fixtureRoot !== undefined) {
    fixture = await mkdtemp(join(fixtureRoot, "yurumeet-native-test-"));
    temporaryDirectories.push(fixture);
  }
  const started = performance.now();
  const result = Bun.spawnSync(
    ["node", childScript, artifactPath, `sha256:${digest}`],
    {
      cwd: repo,
      ...(fixture
        ? {
            env: {
              ...process.env,
              TMPDIR: fixture,
              YURUMEET_TEST_BINDINGS_TMPDIR: fixture,
            },
          }
        : {}),
      stdout: "pipe",
      stderr: "pipe",
      timeout: deadlineMs,
    },
  );
  return requireSmokeProcessExit(
    result,
    Math.round(performance.now() - started),
    deadlineMs,
  );
}

function requireSmokeProcessExit(
  result: Bun.ReadableSyncSubprocess,
  elapsedMs: number,
  deadlineMs = smokeChildDeadlineMs,
) {
  if (
    result.exitCode === null ||
    result.signalCode != null ||
    elapsedMs >= deadlineMs
  ) {
    throw new Error(
      `Native smoke child did not complete after ${elapsedMs}ms: exit=${result.exitCode}, signal=${result.signalCode ?? "none"}; ${result.stderr.toString()}`,
    );
  }
  return result;
}

async function closedFileFixture() {
  const directory = await mkdtemp(
    join(tmpdir(), "yurumeet-closed-store-test-"),
  );
  temporaryDirectories.push(directory);
  const paths = {
    d1: join(directory, "d1"),
    kv: join(directory, "kv"),
    r2: join(directory, "r2"),
  };
  for (const [name, path] of Object.entries(paths)) {
    await mkdir(path);
    await writeFile(join(path, "state"), `native-${name}-data`);
  }
  return { paths, cloneRoot: join(directory, "clone") };
}

describe("closed snapshot inventory validation", () => {
  test("accepts a byte-identical closed copy without changing its source", async () => {
    const { paths, cloneRoot } = await closedFileFixture();
    const expected = inventoryClosedStores(paths);
    const clone = cloneClosedStores(paths, cloneRoot, expected);
    expect(() =>
      assertClosedStoreInventoriesEqual(expected, clone.inventory),
    ).not.toThrow();
    expect(inventoryClosedStores(paths)).toEqual(expected);
  });

  test("refuses a clone missing the KV snapshot file", async () => {
    const { paths, cloneRoot } = await closedFileFixture();
    const expected = inventoryClosedStores(paths);
    const clone = cloneClosedStores(paths, cloneRoot, expected);
    await rm(join(clone.paths.kv, "state"));
    expect(() =>
      assertClosedStoreInventoriesEqual(
        expected,
        inventoryClosedStores(clone.paths),
      ),
    ).toThrow();
  });

  test("refuses changed KV bytes with the same filename and size", async () => {
    const { paths, cloneRoot } = await closedFileFixture();
    const expected = inventoryClosedStores(paths);
    const clone = cloneClosedStores(paths, cloneRoot, expected);
    await writeFile(join(clone.paths.kv, "state"), "broken-kv-data");
    expect(() =>
      assertClosedStoreInventoriesEqual(
        expected,
        inventoryClosedStores(clone.paths),
      ),
    ).toThrow();
  });

  test("refuses a signaled child even when it printed a success marker", () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        'console.log("storage-restore-marker"); process.kill(process.pid, "SIGTERM");',
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(result.stdout.toString()).toContain("storage-restore-marker");
    expect(() => requireSmokeProcessExit(result, 0)).toThrow(
      "did not complete",
    );
  });

  test("refuses a timed-out child even when it printed a success marker", () => {
    const deadlineMs = 100;
    const started = performance.now();
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        'console.log("storage-restore-marker"); setInterval(() => {}, 1000);',
      ],
      { stdout: "pipe", stderr: "pipe", timeout: deadlineMs },
    );
    const elapsedMs = Math.round(performance.now() - started);
    expect(result.stdout.toString()).toContain("storage-restore-marker");
    expect(() =>
      requireSmokeProcessExit(result, elapsedMs, deadlineMs),
    ).toThrow("did not complete");
  });
});

async function syntheticClosedD1SeedFixture() {
  const directory = await mkdtemp(join(tmpdir(), "yurumeet-d1-seed-test-"));
  temporaryDirectories.push(directory);
  const paths = {
    d1: join(directory, "d1"),
    kv: join(directory, "kv"),
    r2: join(directory, "r2"),
  };
  for (const [name, path] of Object.entries(paths)) {
    await mkdir(path, { recursive: true });
    await writeFile(join(path, `${name}.sqlite`), `native-${name}-seed-bytes`);
  }
  const inventory = inventoryClosedStores(paths).d1;
  const schemaSha256 = `sha256:${createHash("sha256")
    .update(
      readFileSync(join(repo, "deploy/takoform/migrations/schema-bundle.json")),
    )
    .digest("hex")}`;
  const zeroDigest = `sha256:${"a".repeat(64)}`;
  const seed: ClosedD1Seed = {
    rootDir: directory,
    d1Path: paths.d1,
    databaseId: "yurumeet-d1-seed-test-id",
    schemaSha256,
    migrationCount: expectedMigrationCount,
    schemaFingerprintSha256: zeroDigest,
    relationshipsFingerprintSha256: zeroDigest,
    dataFingerprintSha256: zeroDigest,
    inventory,
    dispose() {},
  };
  return { directory, seed };
}

test("release probes allocate independent stores without moving the supervisor or sources", async () => {
  const before = tmpdir();
  const parent = await mkdtemp(join(before, "yurumeet-scratch-case-"));
  temporaryDirectories.push(parent);
  const prior = process.env.YURUMEET_TEST_BINDINGS_TMPDIR;
  try {
    process.env.YURUMEET_TEST_BINDINGS_TMPDIR = "relative";
    expect(() => newBindingTestDirectory("seed-")).toThrow(
      "Native test scratch must be an absolute path",
    );
    process.env.YURUMEET_TEST_BINDINGS_TMPDIR = parent;
    const first = newBindingTestDirectory("seed-"),
      other = newBindingTestDirectory("seed-");
    expect(first).not.toBe(other);
    expect(first.startsWith(join(parent, "seed-"))).toBe(true);
    expect(bindingTestPersistence(first)).toEqual({
      defaultPersistRoot: join(first, "transient"),
    });
    expect(tmpdir()).toBe(before);
    delete process.env.YURUMEET_TEST_BINDINGS_TMPDIR;
    expect(bindingTestPersistence(first)).toEqual({});
  } finally {
    if (prior === undefined) delete process.env.YURUMEET_TEST_BINDINGS_TMPDIR;
    else process.env.YURUMEET_TEST_BINDINGS_TMPDIR = prior;
  }
});

describe("closed D1 schema seed", () => {
  test("pins the exact migration bundle to the installed Core/API pair", () => {
    const bytes = readFileSync(
      join(repo, "deploy/takoform/migrations/schema-bundle.json"),
    );
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(
      expectedSchemaHash,
    );
    expect(JSON.parse(bytes.toString("utf8")).entries).toHaveLength(
      expectedMigrationCount,
    );
  });

  test("clones a closed D1 seed byte-identically and isolates clone mutations", async () => {
    const { directory, seed } = await syntheticClosedD1SeedFixture();
    expect(() =>
      assertClosedD1SeedUnchanged({
        ...seed,
        migrationCount: expectedMigrationCount === 40 ? 42 : 40,
      }),
    ).toThrow("d1-seed-invalid");
    const first = cloneClosedD1Seed(seed, join(directory, "clone-1"));
    const second = cloneClosedD1Seed(seed, join(directory, "clone-2"));
    expect(first.databaseId).toBe(seed.databaseId);
    expect(first.inventory).toEqual(seed.inventory);
    expect(second.inventory).toEqual(seed.inventory);
    await writeFile(join(first.path, "d1.sqlite"), "mutated-clone-bytes");
    expect(() => assertClosedD1SeedUnchanged(seed)).not.toThrow();
    expect(await Bun.file(join(second.path, "d1.sqlite")).text()).toBe(
      "native-d1-seed-bytes",
    );
  });

  test("refuses drifted seeds, invalid metadata, existing clone targets, and mismatched schema digests", async () => {
    const { directory, seed } = await syntheticClosedD1SeedFixture();
    const existingTarget = join(directory, "already-exists");
    await mkdir(existingTarget);
    expect(() => cloneClosedD1Seed(seed, existingTarget)).toThrow(
      "d1-seed-clone-destination-exists",
    );
    expect(() =>
      assertClosedD1SeedUnchanged({ ...seed, migrationCount: 34 }),
    ).toThrow("d1-seed-invalid");

    const artifactPath = join(directory, "dummy-worker.js");
    await writeFile(artifactPath, "export default {};\n");
    const artifactSha256 = `sha256:${createHash("sha256")
      .update(await Bun.file(artifactPath).bytes())
      .digest("hex")}`;
    await expect(
      qualifyStorageRestore({
        artifactPath,
        artifactSha256,
        repoRoot: repo,
        wranglerConfig: {
          compatibility_date: "2026-01-01",
          compatibility_flags: ["nodejs_compat"],
        },
        d1Seed: { ...seed, schemaSha256: `sha256:${"0".repeat(64)}` },
      }),
    ).rejects.toThrow("d1-seed-schema-bundle-mismatch");

    await writeFile(join(seed.d1Path, "d1.sqlite"), "drifted-d1-seed-bytes");
    expect(() => assertClosedD1SeedUnchanged(seed)).toThrow(
      "d1-seed-closed-inventory-mismatch",
    );
    expect(() => cloneClosedD1Seed(seed, join(directory, "clone-3"))).toThrow(
      "d1-seed-closed-inventory-mismatch",
    );
  });

  test("refuses closed D1 seeds containing WAL/SHM/journal sidecars or missing sqlite files", async () => {
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      const { directory, seed } = await syntheticClosedD1SeedFixture();
      const sidecarDir = join(directory, `with${suffix}`);
      await mkdir(sidecarDir, { recursive: true });
      await writeFile(join(sidecarDir, "d1.sqlite"), "native-d1-seed-bytes");
      await writeFile(join(sidecarDir, `d1.sqlite${suffix}`), "sidecar");
      const sidecarInventory = inventoryClosedStores({
        d1: sidecarDir,
        kv: join(directory, "kv"),
        r2: join(directory, "r2"),
      }).d1;
      const sidecarSeed: ClosedD1Seed = {
        ...seed,
        d1Path: sidecarDir,
        inventory: sidecarInventory,
      };
      expect(() => assertClosedD1SeedUnchanged(sidecarSeed)).toThrow(
        "d1-seed-invalid",
      );
      expect(() =>
        cloneClosedD1Seed(sidecarSeed, join(directory, `clone${suffix}`)),
      ).toThrow("d1-seed-invalid");
    }

    const { directory, seed } = await syntheticClosedD1SeedFixture();
    const nonSqliteDir = join(directory, "no-sqlite");
    await mkdir(nonSqliteDir, { recursive: true });
    await writeFile(join(nonSqliteDir, "notes.txt"), "not-a-sqlite-db");
    const nonSqliteInventory = inventoryClosedStores({
      d1: nonSqliteDir,
      kv: join(directory, "kv"),
      r2: join(directory, "r2"),
    }).d1;
    const nonSqliteSeed: ClosedD1Seed = {
      ...seed,
      d1Path: nonSqliteDir,
      inventory: nonSqliteInventory,
    };
    expect(() => assertClosedD1SeedUnchanged(nonSqliteSeed)).toThrow(
      "d1-seed-invalid",
    );
    expect(() =>
      cloneClosedD1Seed(nonSqliteSeed, join(directory, "clone-no-sqlite")),
    ).toThrow("d1-seed-invalid");
  });

  test("builds a checkpointed closed D1 seed under Node, isolates clones, and rejects tampered fingerprints", async () => {
    const directory = await mkdtemp(
      join(tmpdir(), "yurumeet-d1-seed-native-test-"),
    );
    temporaryDirectories.push(directory);
    const dummyArtifactPath = join(directory, "dummy-worker.js");
    await writeFile(dummyArtifactPath, "export default {};\n");
    const dummyArtifactSha256 = `sha256:${createHash("sha256")
      .update(await Bun.file(dummyArtifactPath).bytes())
      .digest("hex")}`;
    const probePath = join(directory, "probe-d1-seed.mjs");
    await writeFile(
      probePath,
      `
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = ${JSON.stringify(repo)};
const workDir = ${JSON.stringify(directory)};
const artifactPath = ${JSON.stringify(dummyArtifactPath)};
const artifactSha256 = ${JSON.stringify(dummyArtifactSha256)};
const requireFromRepo = createRequire(join(repoRoot, "package.json"));
const { Miniflare } = await import(
  pathToFileURL(requireFromRepo.resolve("miniflare")).href
);
const { unstable_readConfig } = await import(
  pathToFileURL(requireFromRepo.resolve("wrangler")).href
);
const { createManagedNativeRuntime } = await import(
  pathToFileURL(join(repoRoot, "scripts/native-runtime-stdio.mjs")).href
);
const {
  assertClosedD1SeedUnchanged,
  cloneClosedD1Seed,
  createClosedD1Seed,
  dataSnapshot,
  qualifyStorageRestore,
} = await import(
  pathToFileURL(join(repoRoot, "scripts/release-storage-restore.mjs")).href
);

const wranglerConfig = unstable_readConfig(
  { config: resolve(repoRoot, "wrangler.jsonc") },
  { hideWarnings: true },
);
const seed = await createClosedD1Seed({ repoRoot, wranglerConfig });
let clone1Runtime;
let clone2Runtime;
let primaryFailed = false;
try {
  const clone1 = cloneClosedD1Seed(seed, join(workDir, "clone-1"));
  const clone2 = cloneClosedD1Seed(seed, join(workDir, "clone-2"));
  clone1Runtime = createManagedNativeRuntime(
    (handleRuntimeStdio) =>
      new Miniflare({
        modules: true,
        script: "export default {}",
        compatibilityDate: wranglerConfig.compatibility_date,
        compatibilityFlags: wranglerConfig.compatibility_flags,
        cf: false,
        d1Databases: { DB: { id: clone1.databaseId } },
        d1Persist: clone1.path,
        handleRuntimeStdio,
      }),
  );
  await clone1Runtime.worker.ready;
  const db1 = await clone1Runtime.worker.getD1Database("DB");
  const snap1 = await dataSnapshot(db1);
  if (
    snap1.schemaSha256 !== seed.schemaFingerprintSha256 ||
    snap1.relationshipsSha256 !== seed.relationshipsFingerprintSha256 ||
    snap1.dataSha256 !== seed.dataFingerprintSha256
  ) {
    throw new Error("clone1 snapshot diverged from seed");
  }
  await db1
    .prepare(
      "INSERT INTO actors (ap_id, preferred_username, inbox, outbox, followers_url, following_url, public_key_pem, private_key_pem) VALUES ('https://a.invalid/u/1','u1','https://a.invalid/i','https://a.invalid/o','https://a.invalid/f','https://a.invalid/g','pk','sk')",
    )
    .run();
  const closing1 = clone1Runtime;
  clone1Runtime = undefined;
  await closing1.dispose();

  assertClosedD1SeedUnchanged(seed);

  clone2Runtime = createManagedNativeRuntime(
    (handleRuntimeStdio) =>
      new Miniflare({
        modules: true,
        script: "export default {}",
        compatibilityDate: wranglerConfig.compatibility_date,
        compatibilityFlags: wranglerConfig.compatibility_flags,
        cf: false,
        d1Databases: { DB: { id: clone2.databaseId } },
        d1Persist: clone2.path,
        handleRuntimeStdio,
      }),
  );
  await clone2Runtime.worker.ready;
  const db2 = await clone2Runtime.worker.getD1Database("DB");
  const actors2 = await db2
    .prepare("SELECT COUNT(*) AS count FROM actors")
    .first();
  if (actors2?.count !== 0) {
    throw new Error("clone2 was not isolated from clone1 mutation");
  }
  const closing2 = clone2Runtime;
  clone2Runtime = undefined;
  await closing2.dispose();

  const tamperedDigest = "sha256:" + "f".repeat(64);
  const tamperedErrors = [];
  for (const field of ["dataFingerprintSha256", "schemaFingerprintSha256"]) {
    let caught;
    try {
      await qualifyStorageRestore({
        artifactPath,
        artifactSha256,
        repoRoot,
        wranglerConfig,
        d1Seed: { ...seed, [field]: tamperedDigest },
      });
    } catch (error) {
      caught = error instanceof Error ? error.message : String(error);
    }
    tamperedErrors.push({ field, caught });
  }

  const seedRoot = seed.rootDir;
  const hasWalSidecars = seed.inventory.files.some(
    (file) =>
      file.path.endsWith("-wal") ||
      file.path.endsWith("-shm") ||
      file.path.endsWith("-journal"),
  );
  seed.dispose();
  process.stdout.write(
    JSON.stringify({
      migrationCount: seed.migrationCount,
      fileCount: seed.inventory.fileCount,
      hasWalSidecars,
      disposedRemovedRoot: !existsSync(seedRoot),
      tamperedErrors,
    }) + "\\n",
  );
} catch (error) {
  primaryFailed = true;
  throw error;
} finally {
  let cleanupError;
  for (const runtime of [clone2Runtime, clone1Runtime]) {
    if (!runtime) continue;
    try {
      await runtime.dispose();
    } catch (error) {
      cleanupError ??= error;
    }
  }
  try {
    seed.dispose();
  } catch (error) {
    cleanupError ??= error;
  }
  if (cleanupError !== undefined) {
    if (!primaryFailed) throw cleanupError;
    process.stderr.write(\`d1-seed probe cleanup also failed: \${cleanupError}\\n\`);
  }
}
`,
    );
    const started = performance.now();
    const result = Bun.spawnSync(["node", probePath], {
      cwd: repo,
      stdout: "pipe",
      stderr: "pipe",
      timeout: smokeChildDeadlineMs,
    });
    requireSmokeProcessExit(
      result,
      Math.round(performance.now() - started),
      smokeChildDeadlineMs,
    );
    if (result.exitCode !== 0) {
      throw new Error(`D1 seed probe failed: ${result.stderr.toString()}`);
    }
    expect(JSON.parse(result.stdout.toString())).toEqual({
      migrationCount: expectedMigrationCount,
      fileCount: expect.any(Number),
      hasWalSidecars: false,
      disposedRemovedRoot: true,
      tamperedErrors: [
        {
          field: "dataFingerprintSha256",
          caught: "storage restore d1-seed-snapshot-mismatch",
        },
        {
          field: "schemaFingerprintSha256",
          caught: "storage restore d1-seed-snapshot-mismatch",
        },
      ],
    });
  }, 30_000);
});

async function applicationDatabaseFixture(complete = false) {
  const bundle = await Bun.file(
    join(repo, "deploy/takoform/migrations/schema-bundle.json"),
  ).json();
  const initial = bundle.entries.find(
    (entry: { name: string }) => entry.name === "0001_init.sql",
  );
  expect(initial).toBeDefined();
  const database = new Database(":memory:");
  database.exec(initial.sql);
  database.exec("PRAGMA foreign_keys = ON");
  if (complete) {
    for (const entry of bundle.entries.slice(1)) {
      database.transaction(() => database.exec(entry.sql)).immediate();
    }
  }
  const adapter = {
    prepare(sql: string) {
      return {
        async all() {
          return { results: database.query(sql).all() };
        },
      };
    },
  };
  return { database, adapter };
}

function sqliteAdapter(database: Database) {
  return {
    prepare(sql: string) {
      return {
        async all() {
          return { results: database.query(sql).all() };
        },
      };
    },
  };
}

function countedBatchedSqliteAdapter(database: Database) {
  const calls = { batches: 0, maximumStatements: 0, serial: 0 };
  const sqlByStatement = new WeakMap<SnapshotStatement, string>();
  return {
    calls,
    prepare(sql: string) {
      const statement = {
        async all() {
          calls.serial++;
          return { results: database.query(sql).all() };
        },
      };
      sqlByStatement.set(statement, sql);
      return statement;
    },
    async batch(statements: SnapshotStatement[]) {
      calls.batches++;
      calls.maximumStatements = Math.max(
        calls.maximumStatements,
        statements.length,
      );
      return statements.map((statement) => {
        const sql = sqlByStatement.get(statement);
        if (sql === undefined) throw new Error("unknown snapshot statement");
        expect(sql).toMatch(/^(?:SELECT\b|PRAGMA\b)/u);
        return { success: true as const, results: database.query(sql).all() };
      });
    },
  };
}

describe("complete application D1 snapshot", () => {
  test("batches the complete schema with serial-equivalent fingerprints and bounded calls", async () => {
    const { database, adapter } = await applicationDatabaseFixture(true);
    try {
      database.exec("CREATE TABLE restore_batch_probe (value BLOB)");
      database.exec(
        "INSERT INTO restore_batch_probe (value) VALUES (X'00FF'), (X'00FF')",
      );
      const serial = await dataSnapshot(adapter);
      const counted = countedBatchedSqliteAdapter(database);
      const batched = await dataSnapshot(counted);
      expect(batched).toEqual(serial);
      expect(batched.counts.restore_batch_probe).toBe(2);
      expect(batched.tableCoverage.applicationTableCount).toBeGreaterThan(40);
      expect(counted.calls.batches).toBeLessThanOrEqual(10);
      expect(counted.calls.maximumStatements).toBeLessThanOrEqual(50);
      expect(counted.calls.serial).toBe(0);
    } finally {
      database.close();
    }
  });

  test("refuses truncated, unsuccessful, malformed and thrown batches without serial fallback", async () => {
    const { database } = await applicationDatabaseFixture();
    try {
      const validSchemaRows = database
        .query(
          "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name",
        )
        .all();
      const corruptBatches: Array<() => unknown> = [
        () => [],
        () => [{ success: false, results: [] }],
        () => [{ success: true, results: null }],
        () => [{ results: validSchemaRows }],
        () => [{ success: null, results: validSchemaRows }],
        () => [{ success: 0, results: validSchemaRows }],
        () => [{ success: "false", results: validSchemaRows }],
      ];
      for (const corrupt of corruptBatches) {
        const counted = countedBatchedSqliteAdapter(database);
        const broken = {
          prepare: counted.prepare,
          async batch(
            _statements: Array<{ all(): Promise<{ results: unknown[] }> }>,
          ) {
            counted.calls.batches++;
            // Deliberately violate the native result contract to test runtime
            // rejection independently of TypeScript's adapter declaration.
            return corrupt() as SnapshotBatchResult[];
          },
        };
        await expect(dataSnapshot(broken)).rejects.toThrow();
        expect(counted.calls.serial).toBe(0);
      }
      const late = countedBatchedSqliteAdapter(database);
      const latePartial = {
        prepare: late.prepare,
        async batch(
          statements: Array<{ all(): Promise<{ results: unknown[] }> }>,
        ) {
          const results = await late.batch(statements);
          return late.calls.batches === 2 ? results.slice(0, -1) : results;
        },
      };
      await expect(dataSnapshot(latePartial)).rejects.toThrow(
        "snapshot-batch-result-count",
      );
      expect(late.calls.batches).toBe(2);
      expect(late.calls.serial).toBe(0);
      const counted = countedBatchedSqliteAdapter(database);
      const thrown = {
        prepare: counted.prepare,
        async batch(
          _statements: Array<{ all(): Promise<{ results: unknown[] }> }>,
        ) {
          throw new Error("native batch failed");
        },
      };
      await expect(dataSnapshot(thrown)).rejects.toThrow("native batch failed");
      expect(counted.calls.serial).toBe(0);
    } finally {
      database.close();
    }
  });

  test("detects a real delivery_queue row missed by the former five-table oracle", async () => {
    const { database, adapter } = await applicationDatabaseFixture();
    try {
      const legacyTables = [
        "actors",
        "sessions",
        "objects",
        "media_uploads",
        "activities",
      ];
      const oldProjection = () =>
        legacyTables.map((table) =>
          database.query(`SELECT * FROM "${table}"`).all(),
        );
      const oldBefore = oldProjection();
      const before = await dataSnapshot(adapter);
      database.exec(
        "INSERT INTO delivery_queue (id, activity_ap_id, inbox_url) VALUES ('job-1', 'activity-1', 'https://remote.invalid/inbox')",
      );
      const after = await dataSnapshot(adapter);
      expect(oldProjection()).toEqual(oldBefore);
      expect(after.schemaSha256).toBe(before.schemaSha256);
      expect(after.relationshipsSha256).toBe(before.relationshipsSha256);
      expect(after.dataSha256).not.toBe(before.dataSha256);
      expect(before.counts.delivery_queue).toBe(0);
      expect(after.counts.delivery_queue).toBe(1);
      expect(after.tableCoverage.snapshottedTables).toContain("delivery_queue");
    } finally {
      database.close();
    }
  });

  test("includes sqlite_sequence even when its application table rows are unchanged", async () => {
    const { database, adapter } = await applicationDatabaseFixture();
    try {
      database.exec(
        "CREATE TABLE restore_sequence_probe (id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT)",
      );
      database.exec(
        "INSERT INTO restore_sequence_probe (value) VALUES ('kept')",
      );
      const before = await dataSnapshot(adapter);
      database.exec(
        "UPDATE sqlite_sequence SET seq = seq + 1 WHERE name = 'restore_sequence_probe'",
      );
      const after = await dataSnapshot(adapter);
      expect(before.tableCoverage.sqliteSequencePresent).toBe(true);
      expect(before.counts.sqlite_sequence).toBe(1);
      expect(after.schemaSha256).toBe(before.schemaSha256);
      expect(after.counts).toEqual(before.counts);
      expect(after.dataSha256).not.toBe(before.dataSha256);
    } finally {
      database.close();
    }
  });

  test("ignores row order while preserving duplicate multiplicity", async () => {
    const { database, adapter } = await applicationDatabaseFixture();
    try {
      database.exec("CREATE TABLE restore_duplicate_probe (value TEXT)");
      database.exec(
        "INSERT INTO restore_duplicate_probe (value) VALUES ('a'), ('a'), ('b')",
      );
      const before = await dataSnapshot(adapter);
      database.exec("DELETE FROM restore_duplicate_probe");
      database.exec(
        "INSERT INTO restore_duplicate_probe (value) VALUES ('b'), ('a'), ('a')",
      );
      const reordered = await dataSnapshot(adapter);
      expect(reordered.dataSha256).toBe(before.dataSha256);
      database.exec("INSERT INTO restore_duplicate_probe (value) VALUES ('a')");
      const additional = await dataSnapshot(adapter);
      expect(additional.dataSha256).not.toBe(before.dataSha256);
      expect(additional.counts.restore_duplicate_probe).toBe(4);
    } finally {
      database.close();
    }
  });

  test("refuses lossy 64-bit integer readback while preserving distinct bigint values", async () => {
    const lossy = new Database(":memory:", { safeIntegers: false });
    const exact = new Database(":memory:", { safeIntegers: true });
    try {
      for (const database of [lossy, exact]) {
        database.exec("CREATE TABLE restore_integer_probe (value INTEGER)");
        database.exec(
          "INSERT INTO restore_integer_probe (value) VALUES (9007199254740992)",
        );
      }
      await expect(dataSnapshot(sqliteAdapter(lossy))).rejects.toThrow(
        "snapshot-unsafe-integer",
      );
      const before = await dataSnapshot(sqliteAdapter(exact));
      exact.exec("UPDATE restore_integer_probe SET value = 9007199254740993");
      const after = await dataSnapshot(sqliteAdapter(exact));
      expect(after.schemaSha256).toBe(before.schemaSha256);
      expect(after.dataSha256).not.toBe(before.dataSha256);
    } finally {
      lossy.close();
      exact.close();
    }
  });

  test("OIDC normalization hides only sessions and the fixture actor login timestamp", async () => {
    const { database, adapter } = await applicationDatabaseFixture();
    try {
      database.exec(`INSERT INTO actors (
        ap_id, preferred_username, inbox, outbox, followers_url,
        following_url, public_key_pem, private_key_pem, updated_at
      ) VALUES (
        'actor', 'actor', 'inbox', 'outbox', 'followers',
        'following', 'public', 'private', '2026-10-06 19:00:00.000'
      )`);
      database.exec(`INSERT INTO sessions
        (id, member_id, access_token, expires_at)
        VALUES ('first', 'actor', 'access-first', '2099-01-01')`);
      const before = await dataSnapshot(adapter, false, true);
      database.exec(
        "UPDATE actors SET updated_at = '2026-10-06 19:00:01.000' WHERE ap_id = 'actor'",
      );
      database.exec("DELETE FROM sessions");
      database.exec(`INSERT INTO sessions
        (id, member_id, access_token, expires_at)
        VALUES ('second', 'actor', 'access-second', '2099-01-01')`);
      const afterLogin = await dataSnapshot(adapter, false, true);
      expect(afterLogin.dataSha256).toBe(before.dataSha256);
      expect(afterLogin.actorUpdatedAt).not.toBe(before.actorUpdatedAt);
      expect(afterLogin.tableCoverage.excludedFromRowComparison).toEqual([
        "sessions",
      ]);
      expect(afterLogin.tableCoverage.normalizedColumns).toEqual([
        "actors.updated_at",
      ]);
      database.exec(
        "UPDATE actors SET name = 'unexpected' WHERE ap_id = 'actor'",
      );
      const unrelatedChange = await dataSnapshot(adapter, false, true);
      expect(unrelatedChange.dataSha256).not.toBe(before.dataSha256);
    } finally {
      database.close();
    }
  });

  test("refuses an orphaned foreign key and an unreadable unknown application table", async () => {
    const { database, adapter } = await applicationDatabaseFixture();
    try {
      database.exec("CREATE TABLE restore_fk_parent (id TEXT PRIMARY KEY)");
      database.exec(
        "CREATE TABLE restore_fk_child (id TEXT PRIMARY KEY, parent_id TEXT REFERENCES restore_fk_parent(id))",
      );
      database.exec("PRAGMA foreign_keys = OFF");
      database.exec(
        "INSERT INTO restore_fk_child (id, parent_id) VALUES ('child', 'missing')",
      );
      await expect(dataSnapshot(adapter)).rejects.toThrow(
        "snapshot-foreign-key-violation",
      );
      database.exec("DELETE FROM restore_fk_child");
      database.exec("CREATE TABLE unknown_app_table (value TEXT)");
      const unreadable = {
        prepare(sql: string) {
          if (sql.includes('FROM "unknown_app_table"')) {
            throw new Error("unknown application table query denied");
          }
          return adapter.prepare(sql);
        },
      };
      await expect(dataSnapshot(unreadable)).rejects.toThrow(
        "unknown application table query denied",
      );
    } finally {
      database.close();
    }
  });
});

function httpHealthyArtifact() {
  return `
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const native = typeof env.DB?.prepare === "function" && typeof env.KV?.get === "function" && typeof env.MEDIA?.put === "function";
    if (url.pathname === "/readyz") return Response.json({ status: native ? "ok" : "misconfigured", service: "yurucommu", missingBindings: native ? [] : ["DB", "KV", "MEDIA"] }, { status: native ? 200 : 503 });
    if (url.pathname === "/.well-known/yurucommu") return Response.json({ ...${JSON.stringify({ product: PRODUCT_WIRE_IDENTITY.product, name: PRODUCT_WIRE_IDENTITY.name, clients: PRODUCT_WIRE_IDENTITY.clients })}, server: { id: ${JSON.stringify(PRODUCT_WIRE_IDENTITY.serverId)}, name: ${JSON.stringify(PRODUCT_WIRE_IDENTITY.serverName)}, canonicalOrigin: env.APP_URL } });
    return new Response(${JSON.stringify(smokeHtml)}, { headers: { "content-type": "text/html; charset=utf-8" } });
  },
};
`;
}

async function writeHttpHealthyArtifact(directory: string) {
  const artifactPath = join(directory, "yurumeet-worker.js");
  await writeFile(artifactPath, httpHealthyArtifact());
  return artifactPath;
}

async function expectSmokeToRejectFakeWrite(
  handler: string,
  expected: string,
  oidcRestoreOnly = false,
) {
  const fetchAnchor = "    const bindings = wrapYurumeetWorkerBindings(env);";
  const source = entrySource();
  expect(source).toContain(fetchAnchor);
  const artifactSource = source.replace(
    fetchAnchor,
    `${handler}${fetchAnchor}`,
  );
  const directory = await mkdtemp(join(tmpdir(), "yurumeet-smoke-test-"));
  temporaryDirectories.push(directory);
  const artifactPath = await generatedArtifact(directory, artifactSource);
  const result = await smoke(
    artifactPath,
    smokeChildDeadlineMs,
    oidcRestoreOnly
      ? "scripts/release-worker-smoke-oidc-test-child.mjs"
      : "scripts/smoke-release-worker.mjs",
  );
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toContain(expected);
}

describe("release Worker smoke", () => {
  test("boots the generated entry and verifies native queue and scheduled effects", async () => {
    const directory = await mkdtemp(join(tmpdir(), "yurumeet-smoke-test-"));
    temporaryDirectories.push(directory);
    const artifactPath = await generatedArtifact(directory);
    const result = await smoke(artifactPath, qualifyingSmokeChildDeadlineMs);

    if (result.exitCode !== 0) {
      throw new Error(`Native smoke failed: ${result.stderr.toString()}`);
    }
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({
      kind: "yurumeet.release-worker-smoke@v1",
      artifact: "yurumeet-worker.js",
      runtime: "workerd",
      substrate: "runtime-native-bindings",
      checks: [
        "readyz",
        "discovery",
        "embedded-ui",
        "web-app-manifest",
        "main-queue-fanout",
        "dlq-exhaustion",
        "scheduled-story-retention",
        "scheduled-story-retention-idempotence",
        "password-login",
        "session-rotation",
        "invalid-password-refusal",
        "authenticated-dm",
        "dm-isolation",
        "media-upload",
        "media-readback",
        "private-media-read-refusal",
        "invalid-media-refusal",
        "unauthenticated-api-refusal",
        "post-write-refusal",
        "public-post-persistence",
        "public-post-readback",
        "public-post-media-visibility",
        "followers-post-persistence",
        "followers-post-readback",
        "followers-post-media-visibility",
        "public-post-activitypub",
        "followers-post-activitypub-refusal",
        "logout-revocation",
        "required-session-salt-valid-control",
        "required-session-salt-missing-refusal",
        "required-session-salt-blank-refusal",
        "required-session-salt-public-fallback-refusal",
        "native-persistent-storage-restore",
        "native-persistent-oidc-storage-restore",
      ],
      migrationCount: expect.any(Number),
      authentication: { passwordMethods: ["pbkdf2-sha256", "bootstrap"] },
      sessionSaltGuard: {
        status: "PASSED",
        migrationCount: expect.any(Number),
        validControl: "password-login-persisted-one-owner-and-salted-session",
        invalidCases: ["missing", "blank", "public-fallback"],
        guardClass: "required-nondevelopment-session-salt",
        guardSource: "native-fetch-thrown-error-message",
        identityRowsAfterRefusal: { actors: 0, sessions: 0 },
        externalWorkerFetches: {
          policy: "denied-locally-by-miniflare-outbound-service",
          observedBlockedFetches: 0,
        },
        checks: [
          "required-session-salt-valid-control",
          "required-session-salt-missing-refusal",
          "required-session-salt-blank-refusal",
          "required-session-salt-public-fallback-refusal",
        ],
      },
      storageRestore: {
        kind: "yurumeet.native-storage-restore@v1",
        status: "PASSED",
        artifactSha256: `sha256:${createHash("sha256")
          .update(await Bun.file(artifactPath).bytes())
          .digest("hex")}`,
        migrationCount: expectedMigrationCount,
        tableCoverage: {
          applicationTableCount: expect.any(Number),
          snapshottedTables: expect.arrayContaining([
            "actors",
            "sessions",
            "delivery_queue",
          ]),
          runtimeOwnedExcludedTables: ["_cf_METADATA"],
          normalizedColumns: [],
          foreignKeyViolationCount: 0,
        },
        checks: [
          "fixture-auth-post-media",
          "kv-origin-pin",
          "closed-store-inventories",
          "clone-byte-proof",
          "restored-ready",
          "restored-cookie",
          "restored-d1",
          "restored-post-media",
          "restored-kv",
          "original-closed-unchanged",
        ],
      },
      storageRestoreOidc: {
        kind: "yurumeet.native-storage-restore@v1",
        status: "PASSED",
        authentication: "oidc",
        artifactSha256: `sha256:${createHash("sha256")
          .update(await Bun.file(artifactPath).bytes())
          .digest("hex")}`,
        migrationCount: expectedMigrationCount,
        tableCoverage: {
          applicationTableCount: expect.any(Number),
          snapshottedTables: expect.arrayContaining([
            "actors",
            "sessions",
            "delivery_queue",
          ]),
          runtimeOwnedExcludedTables: ["_cf_METADATA"],
          normalizedColumns: [],
          foreignKeyViolationCount: 0,
        },
        checks: [
          "fixture-auth-post-media",
          "kv-origin-pin",
          "closed-store-inventories",
          "clone-byte-proof",
          "restored-ready",
          "restored-cookie",
          "restored-d1",
          "restored-post-media",
          "restored-kv",
          "original-closed-unchanged",
          "fixture-oidc-encrypted-access-refresh-and-recovery-controls",
          "restored-exact-oidc-ciphertext-and-recovery-controls",
          "restored-same-subject-reauth-rotates-session-and-bounds-actor-login-time",
          "restored-oidc-logout-removes-row-and-refuses-replay",
          "restored-oidc-relogin-recovers-identity-and-data",
        ],
        oidc: {
          issuer: { jwks: 3, token: 3, userinfo: 3, blocked: 0, logins: 3 },
          runtimeDiagnostics: {
            policy: "discard-without-retaining-or-forwarding-raw-output",
            observedBytes: expect.any(Number),
          },
        },
      },
      status: "PASSED",
    });
  }, 130_000);

  for (const [name, injected, error] of [
    [
      "OIDC callback losing encrypted refresh credentials",
      `    if (request.method === "GET" && new URL(request.url).pathname === "/api/auth/callback/takos") {
      const response = await backendApp.fetch(request, wrapYurumeetWorkerBindings(env) as Env, ctx);
      await env.DB.prepare("UPDATE sessions SET provider_refresh_token = NULL WHERE provider = 'takos'").run();
      return response;
    }
`,
      "restore-oidc-initial-refresh-format",
    ],
    [
      "post attachment followers ActivityPub leaked",
      `    if (request.method === "GET" && new URL(request.url).pathname.startsWith("/ap/objects/")) {
      const row = await env.DB.prepare("SELECT * FROM objects WHERE ap_id = ?").bind(env.APP_URL + new URL(request.url).pathname).first();
      if (row?.visibility === "followers") {
        const attachment = JSON.parse(row.attachments_json)[0];
        return Response.json({ id: row.ap_id, type: "Note", attributedTo: row.attributed_to, content: row.content, attachment: [{ type: "Document", mediaType: attachment.content_type, url: env.APP_URL + attachment.url, name: attachment.name }] }, { headers: { "content-type": "application/activity+json" } });
      }
    }
`,
      "followers-post-activitypub-refusal exposed",
    ],
    [
      "post attachment success without persistence",
      `    if (request.method === "POST" && new URL(request.url).pathname === "/api/posts" && request.headers.get("cookie")) {
      const body = await request.clone().json();
      const origin = env.APP_URL;
      return Response.json({ post: { ap_id: origin + "/ap/objects/no-write", type: "Note", author: { ap_id: origin + "/ap/users/release-smoke-sender" }, content: body.content, visibility: body.visibility || "public", attachments: body.attachments } });
    }
`,
      "post-persistence did not persist",
    ],
    [
      "post attachment missing durable fanout",
      `    if (request.method === "POST" && new URL(request.url).pathname === "/api/posts" && request.headers.get("cookie")) {
      const response = await backendApp.fetch(request, wrapYurumeetWorkerBindings(env) as Env, ctx);
      if (response.status === 200) {
        const body = await response.clone().json();
        await env.DB.prepare("DELETE FROM delivery_fanouts WHERE activity_ap_id IN (SELECT ap_id FROM activities WHERE object_ap_id = ?)").bind(body.post.ap_id).run();
      }
      return response;
    }
`,
      "post-fanout did not persist",
    ],
    [
      "post attachment readback losing attachments",
      `    if (request.method === "GET" && new URL(request.url).pathname.startsWith("/api/posts/")) {
      const id = decodeURIComponent(new URL(request.url).pathname.slice("/api/posts/".length));
      const row = await env.DB.prepare("SELECT * FROM objects WHERE ap_id = ?").bind(id).first();
      return Response.json({ post: { ap_id: row.ap_id, type: row.type, author: { ap_id: row.attributed_to }, content: row.content, visibility: row.visibility, attachments: [] } });
    }
`,
      "post-readback disagrees",
    ],
    [
      "post attachment public media bytes changed",
      `    if (request.method === "GET" && new URL(request.url).pathname.startsWith("/media/") && (await env.DB.prepare("SELECT COUNT(*) AS count FROM objects WHERE type = 'Note' AND visibility = 'public' AND instr(attachments_json, ?) > 0").bind(new URL(request.url).pathname).first()).count > 0) {
      return new Response(new Uint8Array([0]), { headers: { "content-type": "image/png", "cache-control": "public, max-age=31536000" } });
    }
`,
      "public-post-media-readback disagrees",
    ],
    [
      "post attachment followers media leaked",
      `    if (request.method === "GET" && new URL(request.url).pathname.startsWith("/media/") && !request.headers.get("cookie") && (await env.DB.prepare("SELECT COUNT(*) AS count FROM objects WHERE type = 'Note' AND visibility = 'followers' AND instr(attachments_json, ?) > 0").bind(new URL(request.url).pathname).first()).count > 0) {
      return new Response(Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mMQCDjxHwADxAIopPp9tgAAAABJRU5ErkJggg=="), (char) => char.charCodeAt(0)), { headers: { "content-type": "image/png", "cache-control": "public, max-age=31536000" } });
    }
`,
      "followers-post-media-refusal exposed",
    ],
    [
      "post attachment ActivityPub internal storage key leaked",
      `    if (request.method === "GET" && new URL(request.url).pathname.startsWith("/ap/objects/")) {
      const row = await env.DB.prepare("SELECT * FROM objects WHERE ap_id = ?").bind(env.APP_URL + new URL(request.url).pathname).first();
      const attachment = JSON.parse(row.attachments_json)[0];
      return Response.json({ id: row.ap_id, type: "Note", attributedTo: row.attributed_to, content: row.content, attachment: [{ type: "Document", mediaType: attachment.content_type, url: env.APP_URL + attachment.url, name: attachment.name, r2_key: attachment.r2_key }] }, { headers: { "content-type": "application/activity+json" } });
    }
`,
      "post-activitypub disagrees",
    ],
    [
      "post attachment accepted anonymous write",
      `    if (request.method === "POST" && new URL(request.url).pathname === "/api/posts" && !request.headers.get("cookie")) {
      return Response.json({ success: true });
    }
`,
      "post-write-refusal accepted",
    ],
    [
      "post attachment accepted revoked write",
      `    if (request.method === "POST" && new URL(request.url).pathname === "/api/posts" && request.headers.get("cookie") && (await env.DB.prepare("SELECT COUNT(*) AS count FROM sessions").first()).count === 2) {
      return Response.json({ success: true });
    }
`,
      "logout-revocation accepted a post write",
    ],
  ] as const) {
    test(`rejects ${name}`, async () => {
      await expectSmokeToRejectFakeWrite(
        injected,
        error,
        name === "OIDC callback losing encrypted refresh credentials",
      );
    }, 60_000);
  }

  test("rejects an artifact that does not embed the web app manifest", async () => {
    const source = entrySource();
    expect(source).toContain('"manifest.webmanifest": {');
    const directory = await mkdtemp(join(tmpdir(), "yurumeet-smoke-test-"));
    temporaryDirectories.push(directory);
    const artifactPath = await generatedArtifact(
      directory,
      source.replace(
        '"manifest.webmanifest": {',
        '"not-the-manifest.webmanifest": {',
      ),
    );
    const result = await smoke(artifactPath);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toContain(
      "embedded web app manifest was not served",
    );
  }, 60_000);

  test("rejects private media denial with image bytes", async () => {
    await expectSmokeToRejectFakeWrite(
      `    if (request.method === "GET" && new URL(request.url).pathname.startsWith("/media/") && !request.headers.get("cookie")) {
      return Response.json({ error: "Authentication required", bytes: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mMQCDjxHwADxAIopPp9tgAAAABJRU5ErkJggg==" }, { status: 403, headers: { "cache-control": "no-store" } });
    }\n`,
      "private-media-refusal included non-error content",
    );
  }, 30_000);

  test("rejects revoked private media denial with image bytes", async () => {
    await expectSmokeToRejectFakeWrite(
      `    if (request.method === "GET" && new URL(request.url).pathname.startsWith("/media/") && request.headers.get("cookie") && (await env.DB.prepare("SELECT COUNT(*) AS count FROM sessions").first()).count === 2) {
      return Response.json({ error: "Authentication required", bytes: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mMQCDjxHwADxAIopPp9tgAAAABJRU5ErkJggg==" }, { status: 403, headers: { "cache-control": "no-store" } });
    }\n`,
      "logout-revocation included non-error content",
    );
  }, 30_000);

  test("rejects a fake successful DM response without persistence", async () => {
    await expectSmokeToRejectFakeWrite(
      `    const journeyUrl = new URL(request.url);
    if (request.method === "POST" && journeyUrl.pathname.startsWith("/api/dm/user/")) {
      return Response.json({
        message: { id: "${fixtureOrigin}/ap/objects/fake-dm", content: "release smoke direct message", created_at: new Date().toISOString() },
        conversation_id: "${fixtureOrigin}/ap/conversations/fake-dm",
      }, { status: 201 });
    }
`,
      "DM object was not persisted",
    );
  }, 30_000);

  test("rejects login success without a session row", async () => {
    await expectSmokeToRejectFakeWrite(
      `    if (request.method === "POST" && new URL(request.url).pathname === "/api/auth/login" && (await request.clone().json()).password === "release-smoke-only") {
      return Response.json({ success: true }, { headers: { "set-cookie": "session=fake-native-login-session; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000" } });
    }\n`,
      "password-login did not persist",
    );
  }, 30_000);

  test("rejects bootstrap login success without a session row", async () => {
    await expectSmokeToRejectFakeWrite(
      `    if (request.method === "POST" && new URL(request.url).pathname === "/api/auth/login" && !env.AUTH_PASSWORD_HASH.includes(":") && (await request.clone().json()).password === "release-smoke-only") {
      return Response.json({ success: true }, { headers: { "set-cookie": "session=fake-native-login-session; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000" } });
    }\n`,
      "password-login did not persist",
    );
  }, 30_000);

  test("rejects an accepted invalid password", async () => {
    await expectSmokeToRejectFakeWrite(
      `    if (request.method === "POST" && new URL(request.url).pathname === "/api/auth/login" && (await request.clone().json()).password === "release-smoke-only-incorrect") {
      return Response.json({ success: true });
    }\n`,
      "invalid-password-refusal",
    );
  }, 30_000);

  test("rejects logout success without session revocation", async () => {
    await expectSmokeToRejectFakeWrite(
      `    if (request.method === "POST" && new URL(request.url).pathname === "/api/auth/logout") {
      return Response.json({ success: true }, { headers: { "set-cookie": "session=; Path=/; Max-Age=0" } });
    }\n`,
      "logout-revocation left",
    );
  }, 30_000);

  test("rejects a fake successful media response without persistence", async () => {
    await expectSmokeToRejectFakeWrite(
      `    const journeyUrl = new URL(request.url);
    if (request.method === "POST" && journeyUrl.pathname === "/api/media/upload") {
      return Response.json({ url: "/media/abcdef.png", r2_key: "uploads/abcdef.png", content_type: "image/png", id: "abcdef" });
    }
`,
      "media upload was not persisted",
    );
  }, 60_000);

  test("rejects a DM read by an unrelated session", async () => {
    await expectSmokeToRejectFakeWrite(
      `    if (request.method === "GET" && new URL(request.url).pathname.startsWith("/api/dm/user/") && request.headers.get("cookie") === "session=release-smoke-session-unrelated-ecf49f83") {
      const headers = new Headers(request.headers);
      headers.set("cookie", "session=release-smoke-session-recipient-a108328f");
      request = new Request(request, { headers });
    }\n`,
      "DM isolation exposed a message to an unrelated actor",
    );
  }, 30_000);

  test("rejects an HTTP-healthy artifact without background handlers", async () => {
    const directory = await mkdtemp(join(tmpdir(), "yurumeet-smoke-test-"));
    temporaryDirectories.push(directory);
    const artifactPath = await writeHttpHealthyArtifact(directory);

    const result = await smoke(artifactPath);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toContain("main-queue-fanout");
  }, 30_000);

  test("rejects no-op main queue, DLQ, and scheduled handlers", async () => {
    const noOpMutations = [
      {
        label: "main queue",
        find: "    const lane = resolveYurumeetRuntimeLane(env);",
        replacement:
          '    if (batch.queue === "yurumeet-delivery") { for (const message of batch.messages) message.ack(); return; }\n    const lane = resolveYurumeetRuntimeLane(env);',
        expected: "main-queue-fanout",
      },
      {
        label: "DLQ",
        find: "    const lane = resolveYurumeetRuntimeLane(env);",
        replacement:
          '    if (batch.queue === "yurumeet-delivery-dlq") { for (const message of batch.messages) message.ack(); return; }\n    const lane = resolveYurumeetRuntimeLane(env);',
        expected: "dlq-exhaustion",
      },
      {
        label: "scheduled",
        find: "    await runRetention(runtimeEnv);",
        replacement: "    void runtimeEnv;",
        expected: "expired Story/media state",
      },
    ];

    for (const mutation of noOpMutations) {
      const source = entrySource();
      expect(source, `${mutation.label} mutation anchor`).toContain(
        mutation.find,
      );
      const directory = await mkdtemp(join(tmpdir(), "yurumeet-smoke-test-"));
      temporaryDirectories.push(directory);
      const artifactPath = await generatedArtifact(
        directory,
        source.replace(mutation.find, mutation.replacement),
      );
      const result = await smoke(artifactPath);
      expect(result.exitCode, mutation.label).not.toBe(0);
      expect(result.stdout.toString(), mutation.label).toBe("");
      expect(result.stderr.toString(), mutation.label).toContain(
        mutation.expected,
      );
    }
  }, 60_000);

  test("rejects a queue handler that retries the main message", async () => {
    const source = entrySource();
    const anchor = "    const lane = resolveYurumeetRuntimeLane(env);";
    expect(source).toContain(anchor);
    const retrying = source.replace(
      anchor,
      '    if (batch.queue === "yurumeet-delivery") { batch.messages[0]?.retry(); return; }\n    const lane = resolveYurumeetRuntimeLane(env);',
    );
    const directory = await mkdtemp(join(tmpdir(), "yurumeet-smoke-test-"));
    temporaryDirectories.push(directory);
    const artifactPath = await generatedArtifact(directory, retrying);
    const result = await smoke(artifactPath);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toContain("main-queue-fanout");
  }, 30_000);

  test("rejects bytes that do not match the release digest", async () => {
    const directory = await mkdtemp(join(tmpdir(), "yurumeet-smoke-test-"));
    temporaryDirectories.push(directory);
    const artifactPath = join(directory, "yurumeet-worker.js");
    await writeFile(
      artifactPath,
      'export default { fetch() { return new Response("changed"); } };\n',
    );

    const result = Bun.spawnSync(
      [
        "node",
        "scripts/smoke-release-worker.mjs",
        artifactPath,
        `sha256:${"0".repeat(64)}`,
      ],
      { cwd: repo, stdout: "pipe", stderr: "pipe" },
    );

    expect(result.exitCode).not.toBe(0);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toContain("does not equal sha256:");
  });
});
