#!/usr/bin/env bun

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readCheckedSchemaBundle } from "./generate-schema-bundle.ts";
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
const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EDGE_V2_ARTIFACTS_PATH = "deploy/takoform-edge-v2/artifacts";
const GITHUB_PAYLOAD_BASE_PATTERN =
  /^https:\/\/raw\.githubusercontent\.com\/takos-inc\/yurumeet\/([0-9a-f]{40})\/deploy\/takoform-edge-v2\/artifacts\/$/u;
const GIT_COMMIT_PATTERN = /^[0-9a-f]{40}$/u;
const ARTIFACT_SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const LOCAL_GIT_ENV = {
  PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
  GIT_NO_LAZY_FETCH: "1",
  GIT_TERMINAL_PROMPT: "0",
};
const EDGE_V2_DESCRIPTOR_PATHS = [
  "worker-manifest.json",
  "schema-manifest.json",
] as const;
const GIT_OBJECT_TIMEOUT_MS = 15_000;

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
    !GITHUB_PAYLOAD_BASE_PATTERN.test(base.href)
  ) {
    throw new Error(
      "raw GitHub artifacts must use the exact takos-inc/yurumeet artifact path and immutable commit",
    );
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

type EdgeV2Publication = Awaited<
  ReturnType<typeof prepareTakoformEdgeV2Publication>
>;
type EdgeV2InventoryFile = EdgeV2Publication["files"][number];

function githubArtifactBase(commit: string): string {
  if (!GIT_COMMIT_PATTERN.test(commit)) {
    throw new Error("Edge v2 Git source must be an exact lowercase commit SHA");
  }
  return `https://raw.githubusercontent.com/takos-inc/yurumeet/${commit}/${EDGE_V2_ARTIFACTS_PATH}/`;
}

function rawGithubPayloadCommit(baseUrl: string): string | null {
  const base = artifactRoot(baseUrl).href;
  return GITHUB_PAYLOAD_BASE_PATTERN.exec(base)?.[1] ?? null;
}

export function edgeV2GitTfvars(
  result: Pick<EdgeV2Publication, "artifacts">,
  descriptorCommit: string,
) {
  const descriptorBase = githubArtifactBase(descriptorCommit);
  for (const artifact of [result.artifacts.worker, result.artifacts.schema]) {
    if (!ARTIFACT_SHA256_PATTERN.test(artifact.sha256)) {
      throw new Error("Edge v2 generated manifest has an invalid SHA-256");
    }
  }
  return {
    worker_manifest_url: `${descriptorBase}worker-manifest.json`,
    worker_manifest_sha256: result.artifacts.worker.sha256,
    schema_manifest_url: `${descriptorBase}schema-manifest.json`,
    schema_manifest_sha256: result.artifacts.schema.sha256,
  };
}

function localGitOutput(
  repoRoot: string,
  args: string[],
  maxBuffer: number,
): Buffer {
  const result = spawnSync("git", args, {
    cwd: repoRoot,
    encoding: null,
    env: LOCAL_GIT_ENV,
    maxBuffer,
    timeout: GIT_OBJECT_TIMEOUT_MS,
  });
  if (result.error) {
    throw new Error(`local Git verification failed: ${result.error.message}`);
  }
  if (result.status !== 0 || !Buffer.isBuffer(result.stdout)) {
    throw new Error("local Git verification could not read a pinned object");
  }
  return result.stdout;
}

function assertLocalCommit(repoRoot: string, commit: string): void {
  if (!GIT_COMMIT_PATTERN.test(commit)) {
    throw new Error("Edge v2 Git source must be an exact lowercase commit SHA");
  }
  const objectType = localGitOutput(repoRoot, ["cat-file", "-t", commit], 4096)
    .toString("utf8")
    .trim();
  if (objectType !== "commit") {
    throw new Error("Edge v2 Git source must name a local commit object");
  }
}

/** Proves descriptors at B and every generated payload byte at A from local Git objects only. */
export function verifyTakoformEdgeV2GitPublication({
  repoRoot = REPOSITORY_ROOT,
  payloadCommit,
  descriptorCommit,
  outputDirectory,
  files,
}: {
  repoRoot?: string;
  payloadCommit: string;
  descriptorCommit: string;
  outputDirectory: string;
  files: EdgeV2InventoryFile[];
}) {
  assertLocalCommit(repoRoot, payloadCommit);
  assertLocalCommit(repoRoot, descriptorCommit);
  const payloadBase = githubArtifactBase(payloadCommit);
  const descriptorBase = githubArtifactBase(descriptorCommit);
  const filesByPath = new Map<string, EdgeV2InventoryFile>();
  for (const file of files) {
    if (
      file.path !== EDGE_V2_WORKER_ENTRYPOINT &&
      !EDGE_V2_DESCRIPTOR_PATHS.includes(
        file.path as (typeof EDGE_V2_DESCRIPTOR_PATHS)[number],
      ) &&
      !/^migrations\/[0-9]{4}_[a-z0-9_-]+\.sql$/u.test(file.path)
    ) {
      throw new Error(`Edge v2 inventory path is not allowed: ${file.path}`);
    }
    if (filesByPath.has(file.path)) {
      throw new Error(`Edge v2 inventory path is duplicated: ${file.path}`);
    }
    if (!ARTIFACT_SHA256_PATTERN.test(file.sha256)) {
      throw new Error(`Edge v2 inventory digest is invalid for ${file.path}`);
    }
    if (file.url !== `${payloadBase}${file.path}`) {
      throw new Error(
        `Edge v2 inventory URL differs from payload commit for ${file.path}`,
      );
    }
    filesByPath.set(file.path, file);
  }
  if (
    !filesByPath.has(EDGE_V2_WORKER_ENTRYPOINT) ||
    !filesByPath.has("worker-manifest.json") ||
    !filesByPath.has("schema-manifest.json") ||
    ![...filesByPath.keys()].some((path) => path.startsWith("migrations/"))
  ) {
    throw new Error("Edge v2 inventory is missing a required artifact");
  }

  const descriptorBytes = new Map<string, Buffer>();
  for (const file of files) {
    const localBytes = readFileSync(join(outputDirectory, file.path));
    if (
      sha256(localBytes) !== file.sha256 ||
      localBytes.byteLength !== file.sizeBytes
    ) {
      throw new Error(`prepared Edge v2 artifact changed for ${file.path}`);
    }
    const sourceCommit = EDGE_V2_DESCRIPTOR_PATHS.includes(
      file.path as (typeof EDGE_V2_DESCRIPTOR_PATHS)[number],
    )
      ? descriptorCommit
      : payloadCommit;
    const gitBytes = localGitOutput(
      repoRoot,
      ["show", `${sourceCommit}:${EDGE_V2_ARTIFACTS_PATH}/${file.path}`],
      MAX_FILE_BYTES + 1024,
    );
    if (!gitBytes.equals(localBytes)) {
      throw new Error(
        `pinned Edge v2 Git object ${sourceCommit}:${file.path} differs from the prepared bytes`,
      );
    }
    if (
      EDGE_V2_DESCRIPTOR_PATHS.includes(
        file.path as (typeof EDGE_V2_DESCRIPTOR_PATHS)[number],
      )
    ) {
      descriptorBytes.set(file.path, localBytes);
    }
  }
  const schemaPayloads = files.filter((file) =>
    file.path.startsWith("migrations/"),
  );
  for (let index = 1; index < schemaPayloads.length; index++) {
    if (!(schemaPayloads[index - 1]!.path < schemaPayloads[index]!.path)) {
      throw new Error("Edge v2 migrations must be in strictly ascending order");
    }
  }
  const worker = filesByPath.get(EDGE_V2_WORKER_ENTRYPOINT)!;
  const expected = {
    "worker-manifest.json":
      JSON.stringify({
        entrypoint: worker.path,
        files: [
          {
            path: worker.path,
            url: worker.url,
            sha256: worker.sha256,
            moduleType: "esm",
          },
        ],
      }) + "\n",
    "schema-manifest.json":
      JSON.stringify({
        files: schemaPayloads.map(({ path, url, sha256 }) => ({
          path,
          url,
          sha256,
        })),
      }) + "\n",
  };
  for (const path of EDGE_V2_DESCRIPTOR_PATHS) {
    if (!descriptorBytes.get(path)?.equals(Buffer.from(expected[path]))) {
      throw new Error(
        `prepared Edge v2 ${path} differs from the verified payload inventory`,
      );
    }
  }
  return { payloadCommit, descriptorCommit, payloadBase, descriptorBase };
}

function pendingGitHubPublication(
  result: EdgeV2Publication,
  payloadCommit: string,
) {
  return {
    status: "PENDING_DESCRIPTOR_COMMIT",
    pendingDescriptorCommit: {
      payloadCommit,
      workerManifestSha256: result.artifacts.worker.sha256,
      schemaManifestSha256: result.artifacts.schema.sha256,
    },
    files: result.files.map(({ path, sha256, mediaType, sizeBytes }) => ({
      path,
      sha256,
      mediaType,
      sizeBytes,
    })),
  };
}

function verifiedGitHubPublication(
  result: EdgeV2Publication,
  payloadCommit: string,
  descriptorCommit: string,
) {
  const tfvars = edgeV2GitTfvars(result, descriptorCommit);
  const descriptorUrls = new Map<string, string>([
    ["worker-manifest.json", tfvars.worker_manifest_url],
    ["schema-manifest.json", tfvars.schema_manifest_url],
  ]);
  return {
    ...result,
    artifacts: {
      worker: {
        ...result.artifacts.worker,
        url: tfvars.worker_manifest_url,
      },
      schema: {
        ...result.artifacts.schema,
        url: tfvars.schema_manifest_url,
      },
    },
    tfvars,
    files: result.files.map((file) => ({
      ...file,
      url: descriptorUrls.get(file.path) ?? file.url,
    })),
    payloadCommit,
    descriptorCommit,
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const workerFlags = args.filter((arg) => arg.startsWith("--worker-file="));
  if (workerFlags.length > 1 || args.includes("--worker-file")) {
    throw new Error("use exactly one --worker-file=<local-path>");
  }
  const workerFile = workerFlags[0]?.slice("--worker-file=".length);
  if (workerFile === "") {
    throw new Error("--worker-file requires a local path");
  }
  const descriptorFlags = args.filter((arg) =>
    arg.startsWith("--descriptor-commit="),
  );
  if (descriptorFlags.length > 1 || args.includes("--descriptor-commit")) {
    throw new Error(
      "use exactly one --descriptor-commit=<40-character-commit>",
    );
  }
  const descriptorCommit = descriptorFlags[0]?.slice(
    "--descriptor-commit=".length,
  );
  const flagArgs = args.filter(
    (arg) =>
      arg.startsWith("--") &&
      !arg.startsWith("--descriptor-commit=") &&
      !arg.startsWith("--worker-file="),
  );
  const flags = new Set(flagArgs);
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
      "usage: bun scripts/prepare-takoform-edge-v2-artifacts.ts <new-output-dir> <https-artifact-base-url> [--build | --worker-file=<local-path>] [--publication-inventory | --tfvars] [--descriptor-commit=<40-character-commit>]",
    );
  }
  if (flags.has("--publication-inventory") && flags.has("--tfvars")) {
    throw new Error(
      "--publication-inventory and --tfvars are mutually exclusive",
    );
  }
  const payloadCommit = rawGithubPayloadCommit(baseUrl);
  if (descriptorCommit !== undefined) {
    if (!payloadCommit) {
      throw new Error(
        "--descriptor-commit is only valid with a raw.githubusercontent.com YuruMeet payload base",
      );
    }
    if (!GIT_COMMIT_PATTERN.test(descriptorCommit)) {
      throw new Error(
        "--descriptor-commit must be an exact lowercase 40-character Git commit",
      );
    }
  }
  if (payloadCommit && flags.has("--tfvars") && !descriptorCommit) {
    throw new Error(
      "raw GitHub --tfvars requires --descriptor-commit=<40-character-commit>",
    );
  }
  if (flags.has("--build") && workerFile) {
    throw new Error("--build and --worker-file are mutually exclusive");
  }
  if (flags.has("--build")) {
    const built = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("./build-takos-worker.ts", import.meta.url))],
      {
        cwd: REPOSITORY_ROOT,
        stdio: ["inherit", 2, 2],
        timeout: 300_000,
      },
    );
    if (built.error || built.status !== 0) {
      throw new Error(
        `Edge v2 Worker build failed: ${built.error?.message ?? built.status}`,
      );
    }
  }
  const result = await prepareTakoformEdgeV2Publication(
    output,
    baseUrl,
    workerFile ? pathToFileURL(resolve(workerFile)) : undefined,
  );
  let payload: unknown;
  if (!payloadCommit) {
    payload = flags.has("--publication-inventory")
      ? result
      : flags.has("--tfvars")
        ? result.tfvars
        : { artifacts: result.artifacts, tfvars: result.tfvars };
  } else if (!descriptorCommit) {
    payload = pendingGitHubPublication(result, payloadCommit);
  } else {
    verifyTakoformEdgeV2GitPublication({
      repoRoot: REPOSITORY_ROOT,
      payloadCommit,
      descriptorCommit,
      outputDirectory: output,
      files: result.files,
    });
    const verified = verifiedGitHubPublication(
      result,
      payloadCommit,
      descriptorCommit,
    );
    payload = flags.has("--publication-inventory")
      ? verified
      : flags.has("--tfvars")
        ? verified.tfvars
        : { artifacts: verified.artifacts, tfvars: verified.tfvars };
  }
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
}
