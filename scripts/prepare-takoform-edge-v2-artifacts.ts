#!/usr/bin/env bun

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { readCheckedSchemaBundle } from "./generate-schema-bundle.ts";
import { main as buildTakosWorker } from "./build-takos-worker.ts";
import { SCHEMA_BUNDLE_RELATIVE_PATH } from "./prepare-takoform-v1-source.ts";

export const EDGE_V2_WORKER_ENTRYPOINT = "takos-worker.js";
export const EDGE_V2_WORKER_PATH = new URL(
  "../dist/" + EDGE_V2_WORKER_ENTRYPOINT,
  import.meta.url,
);

const SCHEMA_PATH = new URL(
  "../" + SCHEMA_BUNDLE_RELATIVE_PATH,
  import.meta.url,
);

const D1_DEFERRED_FOREIGN_KEY_MIGRATIONS = new Set([
  "0003_activity_remote_object_edges.sql",
  "0011_drop_remote_actor_fks.sql",
]);
const DEFER_FK_STATEMENT = "PRAGMA defer_foreign_keys = TRUE;\n\n";

const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_AGGREGATE_BYTES = 128 * 1024 * 1024;
const MAX_FILE_COUNT = 2048;
const MAX_URL_BYTES = 8192;

const RESERVED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".lan",
  ".home.arpa",
  ".test",
  ".invalid",
  ".example",
] as const;

export const EDGE_V2_ARTIFACT_FORM_URLS = {
  worker: "https://edge.forms.takoform.com/forms/Worker/2.0.0/",
  schema: "https://edge.forms.takoform.com/forms/SQLiteMigration/2.0.0/",
} as const;

const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });

function sha256(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function assertStrictUtf8WithoutBom(bytes: Uint8Array, label: string): string {
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    throw new Error(`${label} must not start with a UTF-8 BOM`);
  }
  try {
    return UTF8_FATAL_DECODER.decode(bytes);
  } catch {
    throw new Error(`${label} must be valid UTF-8`);
  }
}

export function assertPublicHttpsArtifactUrl(value: string): URL {
  if (Buffer.byteLength(value, "utf8") > MAX_URL_BYTES) {
    throw new Error(`artifact URL exceeds ${MAX_URL_BYTES} bytes: ${value}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`invalid artifact URL: ${value}`);
  }
  if (parsed.href !== value) {
    throw new Error(`artifact URL must be canonical: ${value}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`artifact URL must use https://: ${value}`);
  }
  if (parsed.port !== "") {
    throw new Error(`artifact URL must not specify an explicit port: ${value}`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`artifact URL must not carry credentials: ${value}`);
  }
  if (
    parsed.search !== "" ||
    parsed.hash !== "" ||
    value.includes("?") ||
    value.includes("#")
  ) {
    throw new Error(
      `artifact URL must not include query or fragment: ${value}`,
    );
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    !hostname ||
    hostname === "localhost" ||
    !hostname.includes(".") ||
    hostname.startsWith("[") ||
    isIP(hostname) !== 0 ||
    RESERVED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  ) {
    throw new Error(
      `artifact URL hostname must be a public DNS name (no IP literals or reserved suffixes): ${value}`,
    );
  }
  return parsed;
}

function artifactRoot(baseUrl: string): URL {
  const normalized = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  const base = assertPublicHttpsArtifactUrl(normalized);
  if (
    base.hostname === "raw.githubusercontent.com" &&
    !/^\/[^/]+\/[^/]+\/[0-9a-f]{40}\//u.test(base.pathname)
  ) {
    throw new Error("GitHub artifact URLs must use an immutable commit");
  }
  return base;
}

function assertPortableWorkerBundle(source: string): void {
  const forbiddenImport =
    /(?:^|[;\n])\s*import(?:\s+[^'"]*?\s+from)?\s*["']cloudflare:[^"']+["']/mu;
  const match = forbiddenImport.exec(source);
  if (match) {
    throw new Error(
      `Edge 2.0.0 Worker bundle must not import proprietary cloudflare:* modules (found: ${match[0].trim()})`,
    );
  }
}

export function edgeV2Migrations(bundle: {
  entries: readonly { name: string; sha256: string; sql: string }[];
}) {
  if (!Array.isArray(bundle?.entries) || bundle.entries.length === 0) {
    throw new Error("schema bundle has no migration entries");
  }
  return bundle.entries.map(({ name, sha256: expectedSha, sql }) => {
    const actualSha = "sha256:" + sha256(Buffer.from(sql, "utf8"));
    if (actualSha !== expectedSha) {
      throw new Error(`schema bundle migration digest mismatch: ${name}`);
    }
    if (D1_DEFERRED_FOREIGN_KEY_MIGRATIONS.has(name)) {
      if (sql.split(DEFER_FK_STATEMENT).length !== 2) {
        throw new Error(`Edge v2 migration source changed: ${name}`);
      }
      sql = sql.replace(DEFER_FK_STATEMENT, "");
    }
    return { name, sql };
  });
}

export async function prepareTakoformEdgeV2Publication(
  output: string,
  baseUrl: string,
  worker = EDGE_V2_WORKER_PATH,
  schema = SCHEMA_PATH,
) {
  const base = artifactRoot(baseUrl);
  const workerBytes = await readFile(worker);
  if (workerBytes.length === 0 || workerBytes.length > MAX_FILE_BYTES) {
    throw new Error(
      "Worker/2.0.0 entrypoint must be between 1 byte and 16 MiB",
    );
  }
  const workerSource = assertStrictUtf8WithoutBom(
    workerBytes,
    EDGE_V2_WORKER_ENTRYPOINT,
  );
  assertPortableWorkerBundle(workerSource);

  const migrations = edgeV2Migrations(
    schema.href === SCHEMA_PATH.href
      ? await readCheckedSchemaBundle()
      : JSON.parse(await readFile(schema, "utf8")),
  );
  if (migrations.length === 0 || migrations.length > MAX_FILE_COUNT) {
    throw new Error(
      `SQLiteMigration/2.0.0 file count must be between 1 and ${MAX_FILE_COUNT}`,
    );
  }

  let aggregateMigrationBytes = 0;
  const migrationSizes: number[] = [];
  let previousPath = "";
  for (const { name, sql } of migrations) {
    const relPath = `migrations/${name}`;
    if (previousPath !== "" && !(previousPath < relPath)) {
      throw new Error(
        `SQLiteMigration/2.0.0 requires strictly ascending UTF-8 path order (${previousPath} >= ${relPath})`,
      );
    }
    previousPath = relPath;
    if (/^\s*pragma\b/imu.test(sql)) {
      throw new Error(`SQLiteMigration/2.0.0 forbids PRAGMA in ${name}`);
    }
    const bytes = Buffer.from(sql, "utf8");
    assertStrictUtf8WithoutBom(bytes, relPath);
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_FILE_BYTES) {
      throw new Error(`migration ${name} exceeds 16 MiB limit`);
    }
    migrationSizes.push(bytes.byteLength);
    aggregateMigrationBytes += bytes.byteLength;
  }
  if (aggregateMigrationBytes > MAX_AGGREGATE_BYTES) {
    throw new Error("SQL files exceed the 128 MiB aggregate limit");
  }

  const url = (path: string) => {
    const absolute = new URL(path, base).href;
    assertPublicHttpsArtifactUrl(absolute);
    return absolute;
  };
  const artifact = (path: string, bytes: string | Uint8Array) => ({
    url: url(path),
    sha256: sha256(bytes),
  });

  const workerManifest = "worker-manifest.json";
  const schemaManifest = "schema-manifest.json";
  const workerFile = {
    path: EDGE_V2_WORKER_ENTRYPOINT,
    ...artifact(EDGE_V2_WORKER_ENTRYPOINT, workerBytes),
    moduleType: "esm" as const,
  };
  const schemaFiles = migrations.map(({ name, sql }) => ({
    path: `migrations/${name}`,
    ...artifact(`migrations/${name}`, sql),
  }));

  const workerJson =
    JSON.stringify({
      entrypoint: EDGE_V2_WORKER_ENTRYPOINT,
      files: [workerFile],
    }) + "\n";
  const schemaJson = JSON.stringify({ files: schemaFiles }) + "\n";
  if (Buffer.byteLength(workerJson, "utf8") > MAX_MANIFEST_BYTES) {
    throw new Error("Worker/2.0.0 code manifest exceeds 1 MiB");
  }
  if (Buffer.byteLength(schemaJson, "utf8") > MAX_MANIFEST_BYTES) {
    throw new Error("SQLiteMigration/2.0.0 manifest exceeds 1 MiB");
  }

  const artifacts = {
    worker: artifact(workerManifest, workerJson),
    schema: artifact(schemaManifest, schemaJson),
  };
  const tfvars = {
    worker_manifest_url: artifacts.worker.url,
    worker_manifest_sha256: artifacts.worker.sha256,
    schema_manifest_url: artifacts.schema.url,
    schema_manifest_sha256: artifacts.schema.sha256,
  };

  const files = [
    {
      path: workerFile.path,
      url: workerFile.url,
      sha256: workerFile.sha256,
      mediaType: "application/javascript+module",
      sizeBytes: workerBytes.byteLength,
    },
    ...schemaFiles.map((file, index) => ({
      ...file,
      mediaType: "application/sql",
      sizeBytes: migrationSizes[index]!,
    })),
    {
      path: workerManifest,
      ...artifacts.worker,
      mediaType: "application/json",
      sizeBytes: Buffer.byteLength(workerJson, "utf8"),
    },
    {
      path: schemaManifest,
      ...artifacts.schema,
      mediaType: "application/json",
      sizeBytes: Buffer.byteLength(schemaJson, "utf8"),
    },
  ];

  await mkdir(output);
  await mkdir(join(output, "migrations"));
  await writeFile(join(output, EDGE_V2_WORKER_ENTRYPOINT), workerBytes);
  for (const { name, sql } of migrations) {
    await writeFile(join(output, "migrations", name), sql);
  }
  await writeFile(join(output, workerManifest), workerJson);
  await writeFile(join(output, schemaManifest), schemaJson);

  return {
    forms: EDGE_V2_ARTIFACT_FORM_URLS,
    artifacts,
    tfvars,
    files,
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flags = new Set(args.filter((arg) => arg.startsWith("--")));
  const positional = args.filter((arg) => !arg.startsWith("--"));
  const allowedFlags = new Set([
    "--build",
    "--publication-inventory",
    "--tfvars",
  ]);
  for (const flag of flags) {
    if (!allowedFlags.has(flag)) {
      throw new Error(`unknown option: ${flag}`);
    }
  }
  const [output, baseUrl] = positional;
  if (!output || !baseUrl || positional.length !== 2) {
    throw new Error(
      "usage: bun scripts/prepare-takoform-edge-v2-artifacts.ts <new-output-dir> <https-artifact-base-url> [--build] [--publication-inventory | --tfvars]",
    );
  }
  if (flags.has("--publication-inventory") && flags.has("--tfvars")) {
    throw new Error(
      "--publication-inventory and --tfvars are mutually exclusive",
    );
  }
  if (flags.has("--build")) {
    await buildTakosWorker();
  }
  const result = await prepareTakoformEdgeV2Publication(output, baseUrl);
  const payload = flags.has("--publication-inventory")
    ? result
    : flags.has("--tfvars")
      ? result.tfvars
      : { artifacts: result.artifacts, tfvars: result.tfvars };
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
}
