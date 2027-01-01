/**
 * Product-owned Bun Docker entrypoint for Yurumeet.
 *
 * Uses only public `@takosjp/yurucommu-core/server` exports and enforces
 * fail-closed startup validation before binding the HTTP listener.
 */

import { Database as BunSqliteDatabase } from "bun:sqlite";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import {
  createYurucommuBackendApp,
  getDbSQLite,
  handleYurucommuQueueBatch,
  runYurucommuRetention,
  YurucommuRetentionError,
  type DeliveryDlqMessageV1,
  type DeliveryQueueMessageV1,
  type Env,
  type EnvVars,
  type IKeyValueStore,
  type IQueueBatch,
  type IQueueMessage,
  type IQueueProducer,
  type ObjectStore,
  type ObjectStoreBody,
  type ObjectStoreObject,
  type ObjectStorePutOptions,
  type QueueBatchItem,
  type QueueSendOptions,
} from "@takosjp/yurucommu-core/server";
import { PRODUCT_WIRE_IDENTITY } from "../../src/product-identity.ts";
import { withYurumeetDocumentPolicy } from "../../src/runtime-policy.ts";

export const DEV_SESSION_HASH_SALT = "yurucommu:dev-only-session-hash-salt";

const HEX_64_PATTERN = /^[0-9a-fA-F]{64}$/u;

type LocalRuntimeEnvKey = Exclude<keyof EnvVars, "APP_URL">;

// Exhaustive passthrough map so TypeScript fails whenever EnvVars gains a new
// setting without an explicit self-host decision.
const ENV_PASSTHROUGH_KEY_SET: Record<LocalRuntimeEnvKey, true> = {
  YURUCOMMU_EXPORT_MAX_BYTES: true,
  YURUCOMMU_RUNTIME_LANE: true,
  ENABLE_TAKOS_TOOLS: true,
  AUTH_PASSWORD_HASH: true,
  GOOGLE_CLIENT_ID: true,
  GOOGLE_CLIENT_SECRET: true,
  X_CLIENT_ID: true,
  X_CLIENT_SECRET: true,
  OIDC_ISSUER_URL: true,
  OIDC_CLIENT_ID: true,
  OIDC_CLIENT_SECRET: true,
  OAUTH_ISSUER_URL: true,
  TAKOSUMI_ACCOUNTS_ISSUER_URL: true,
  TAKOSUMI_ACCOUNTS_CLIENT_ID: true,
  TAKOSUMI_ACCOUNTS_CLIENT_SECRET: true,
  OIDC_OWNER_SUB: true,
  TAKOSUMI_ACCOUNTS_OWNER_SUB: true,
  ALLOW_UNPINNED_OWNER_CLAIM: true,
  OIDC_ALLOWED_SUBS: true,
  TAKOS_URL: true,
  AUTH_MODE: true,
  ENCRYPTION_KEY: true,
  YURUCOMMU_SESSION_HASH_SALT: true,
  DELIVERY_SHADOW_PROBE_HOSTS: true,
  DELIVERY_SHADOW_PROBE_SAMPLE_RATE: true,
  DELIVERY_QUEUE_NAME: true,
  DELIVERY_DLQ_NAME: true,
  YURUCOMMU_STRICT_READINESS: true,
  YURUCOMMU_ENABLE_LOCAL_SUBSTRATE_REMOTE_FETCHES: true,
  YURUCOMMU_ENABLE_LOCAL_DELIVERY_QUEUE: true,
  YURUCOMMU_SOFTWARE_VERSION: true,
  YURUCOMMU_NOTIFICATION_PUSH_GATEWAY_ALLOWED_HOSTS: true,
  YURUCOMMU_NOTIFICATION_PUSH_GATEWAY_URL: true,
  YURUCOMMU_NOTIFICATION_PUSH_GATEWAY_TOKEN: true,
  YURUCOMMU_NOTIFICATION_PUSH_GATEWAY_TIMEOUT_MS: true,
  YURUCOMMU_NOTIFICATION_PUSH_ALLOW_INSECURE_LOOPBACK: true,
  YURUCOMMU_NOTIFICATION_PUSH_WEB_PUSH_PUBLIC_KEY: true,
  CSRF_ALLOWED_ORIGINS: true,
  YURUCOMMU_RTC_ICE_SERVERS: true,
  YURUCOMMU_RTC_TURN_URIS: true,
  YURUCOMMU_RTC_TURN_SECRET: true,
  YURUCOMMU_RTC_TURN_TTL: true,
  YURUCOMMU_RTC_SFU_ADAPTER: true,
  YURUCOMMU_RTC_SFU_URL: true,
  YURUCOMMU_RTC_SFU_TOKEN: true,
  YURUCOMMU_RTC_SFU_APP_ID: true,
  YURUCOMMU_RTC_SFU_APP_SECRET: true,
  TAKOS_TRUST_PROXY: true,
};

const ENV_PASSTHROUGH_KEYS = Object.keys(
  ENV_PASSTHROUGH_KEY_SET,
) as LocalRuntimeEnvKey[];

export interface DockerStartupConfig {
  port: number;
  appUrl: string;
  databasePath: string;
  storagePath: string;
  assetsPath: string;
  migrationsPath: string;
  encryptionKey: string;
  sessionHashSalt: string;
  enableLocalDeliveryQueue: boolean;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function isTruthyEnv(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return (
    normalized === "1" ||
    normalized === "true" ||
    normalized === "yes" ||
    normalized === "on"
  );
}

function hasConfiguredAuthMethod(
  source: Readonly<Record<string, string | undefined>>,
): boolean {
  const hasPassword = Boolean(nonEmpty(source.AUTH_PASSWORD_HASH));
  const hasGoogle =
    Boolean(nonEmpty(source.GOOGLE_CLIENT_ID)) &&
    Boolean(nonEmpty(source.GOOGLE_CLIENT_SECRET));
  const hasX =
    Boolean(nonEmpty(source.X_CLIENT_ID)) &&
    Boolean(nonEmpty(source.X_CLIENT_SECRET));
  const oidcIssuer =
    nonEmpty(source.OIDC_ISSUER_URL) ??
    nonEmpty(source.OAUTH_ISSUER_URL) ??
    nonEmpty(source.TAKOSUMI_ACCOUNTS_ISSUER_URL);
  const oidcClientId =
    nonEmpty(source.OIDC_CLIENT_ID) ??
    nonEmpty(source.TAKOSUMI_ACCOUNTS_CLIENT_ID);
  const hasOidc = Boolean(oidcIssuer && oidcClientId);
  return hasPassword || hasGoogle || hasX || hasOidc;
}

export function validateDockerStartupConfig(
  source: Readonly<Record<string, string | undefined>>,
): DockerStartupConfig {
  const errors: string[] = [];

  const rawPort = nonEmpty(source.PORT) ?? "3000";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    errors.push(`PORT must be an integer between 1 and 65535 (got ${rawPort})`);
  }

  const rawAppUrl =
    nonEmpty(source.APP_URL) ??
    `http://localhost:${Number.isInteger(port) ? port : 3000}`;
  let appUrl = rawAppUrl;
  try {
    const parsed = new URL(rawAppUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      errors.push("APP_URL must use http:// or https://");
    } else {
      appUrl = rawAppUrl.replace(/\/+$/u, "");
    }
  } catch {
    errors.push(`APP_URL is not a valid URL: ${rawAppUrl}`);
  }

  const encryptionKey = nonEmpty(source.ENCRYPTION_KEY);
  if (!encryptionKey || !HEX_64_PATTERN.test(encryptionKey)) {
    errors.push(
      "ENCRYPTION_KEY must be set to exactly 64 hex characters (generate with: openssl rand -hex 32)",
    );
  }

  const sessionHashSalt = nonEmpty(source.YURUCOMMU_SESSION_HASH_SALT);
  if (!sessionHashSalt || sessionHashSalt === DEV_SESSION_HASH_SALT) {
    errors.push(
      "YURUCOMMU_SESSION_HASH_SALT must be set to a non-development secret (generate with: openssl rand -hex 32)",
    );
  }

  if (!hasConfiguredAuthMethod(source)) {
    errors.push(
      "At least one authentication method must be configured (AUTH_PASSWORD_HASH, OIDC_ISSUER_URL + OIDC_CLIENT_ID, GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET, or X_CLIENT_ID + X_CLIENT_SECRET)",
    );
  }

  if (errors.length > 0) {
    throw new Error(
      `Refusing to start Yurumeet Docker server due to invalid configuration:\n- ${errors.join("\n- ")}`,
    );
  }

  return {
    port,
    appUrl,
    databasePath: nonEmpty(source.DATABASE_PATH) ?? "/data/yurumeet.db",
    storagePath: nonEmpty(source.STORAGE_PATH) ?? "/data/storage",
    assetsPath: nonEmpty(source.ASSETS_PATH) ?? "/app/dist",
    migrationsPath:
      nonEmpty(source.MIGRATIONS_PATH) ??
      "/app/node_modules/@takosjp/yurucommu-core/migrations",
    encryptionKey: encryptionKey!,
    sessionHashSalt: sessionHashSalt!,
    enableLocalDeliveryQueue: isTruthyEnv(
      source.YURUCOMMU_ENABLE_LOCAL_DELIVERY_QUEUE,
    ),
  };
}

export function buildLocalRuntimeEnvPassthrough(
  source: Readonly<Record<string, string | undefined>>,
): Partial<Record<LocalRuntimeEnvKey, string | undefined>> {
  const passthrough: Partial<Record<LocalRuntimeEnvKey, string | undefined>> =
    {};
  for (const key of ENV_PASSTHROUGH_KEYS) {
    passthrough[key] = source[key];
  }
  return passthrough;
}

// ---------------------------------------------------------------------------
// Path containment helpers
// ---------------------------------------------------------------------------

function isPathWithinBase(realBase: string, candidate: string): boolean {
  const relative = path.relative(realBase, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

// ---------------------------------------------------------------------------
// Safe static asset adapter (realpathSync containment, no EISDIR, nosniff)
// ---------------------------------------------------------------------------

function contentTypeFor(assetPath: string): string {
  const lower = assetPath.toLowerCase();
  if (lower.endsWith(".html")) return "text/html; charset=utf-8";
  if (lower.endsWith(".css")) return "text/css; charset=utf-8";
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) {
    return "text/javascript; charset=utf-8";
  }
  if (lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".webmanifest")) return "application/manifest+json";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".ico")) return "image/x-icon";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".woff2")) return "font/woff2";
  if (lower.endsWith(".woff")) return "font/woff";
  if (lower.endsWith(".ttf")) return "font/ttf";
  if (lower.endsWith(".wasm")) return "application/wasm";
  return "application/octet-stream";
}

function cacheControlFor(assetPath: string): string {
  if (assetPath === "index.html") return "no-cache";
  if (assetPath.startsWith("assets/")) {
    return "public, max-age=31536000, immutable";
  }
  return "public, max-age=3600";
}

function isNavigationRequest(request: Request): boolean {
  return (
    (request.method === "GET" || request.method === "HEAD") &&
    (request.headers.get("accept") ?? "").includes("text/html")
  );
}

function hasFileExtension(relativePath: string): boolean {
  const segment = relativePath.split("/").pop() ?? "";
  return segment.includes(".");
}

function resolveContainedAssetFile(
  realBase: string,
  relativePath: string,
): { realPath: string; relativePath: string } | null {
  const candidate = path.resolve(realBase, relativePath);
  if (!isPathWithinBase(realBase, candidate)) {
    return null;
  }

  let realCandidate: string;
  try {
    realCandidate = realpathSync(candidate);
  } catch {
    return null;
  }

  if (!isPathWithinBase(realBase, realCandidate)) {
    return null;
  }

  try {
    const stats = statSync(realCandidate);
    if (!stats.isFile()) {
      return null;
    }
  } catch {
    return null;
  }

  return { realPath: realCandidate, relativePath };
}

export function createSafeStaticAssets(assetsDir: string): {
  fetch(request: Request): Promise<Response>;
} {
  const realBase = realpathSync(assetsDir);

  async function serveFile(
    resolved: { realPath: string; relativePath: string },
    method: string,
  ): Promise<Response> {
    const body = method === "HEAD" ? null : await readFile(resolved.realPath);
    return new Response(body, {
      status: 200,
      headers: {
        "content-type": contentTypeFor(resolved.relativePath),
        "cache-control": cacheControlFor(resolved.relativePath),
        "x-content-type-options": "nosniff",
      },
    });
  }

  return {
    async fetch(request: Request): Promise<Response> {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method Not Allowed", {
          status: 405,
          headers: {
            allow: "GET, HEAD",
            "x-content-type-options": "nosniff",
          },
        });
      }

      const url = new URL(request.url);
      let decodedPathname: string;
      try {
        decodedPathname = decodeURIComponent(url.pathname);
      } catch {
        return new Response("Bad Request", {
          status: 400,
          headers: { "x-content-type-options": "nosniff" },
        });
      }

      if (decodedPathname.includes("\0") || decodedPathname.includes("\\")) {
        return new Response("Bad Request", {
          status: 400,
          headers: { "x-content-type-options": "nosniff" },
        });
      }

      const rawSegments = decodedPathname.split("/").filter(Boolean);
      if (rawSegments.some((segment) => segment === "." || segment === "..")) {
        return new Response("Not Found", {
          status: 404,
          headers: { "x-content-type-options": "nosniff" },
        });
      }

      const relativePath =
        rawSegments.length === 0 ? "index.html" : rawSegments.join("/");

      const directMatch = resolveContainedAssetFile(realBase, relativePath);
      if (directMatch) {
        return serveFile(directMatch, request.method);
      }

      if (!hasFileExtension(relativePath) && isNavigationRequest(request)) {
        const spaFallback = resolveContainedAssetFile(realBase, "index.html");
        if (spaFallback) {
          return serveFile(spaFallback, request.method);
        }
      }

      return new Response("Not Found", {
        status: 404,
        headers: { "x-content-type-options": "nosniff" },
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Safe local object storage adapter (realpathSync containment, atomic writes)
// ---------------------------------------------------------------------------

async function bodyToBytes(value: ObjectStoreBody): Promise<Uint8Array> {
  if (typeof value === "string") {
    return new TextEncoder().encode(value);
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (value instanceof Blob) {
    return new Uint8Array(await value.arrayBuffer());
  }
  const reader = value.getReader();
  const chunks: Uint8Array[] = [];
  let totalLength = 0;
  try {
    while (true) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      chunks.push(chunk);
      totalLength += chunk.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function assertStoragePathSafe(realBase: string, targetPath: string): void {
  if (!isPathWithinBase(realBase, targetPath) || targetPath === realBase) {
    throw new Error("Storage path escapes storage root");
  }

  const relative = path.relative(realBase, targetPath);
  const segments = relative.split(path.sep);
  let cursor = realBase;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    try {
      const stats = lstatSync(cursor);
      if (stats.isSymbolicLink()) {
        throw new Error("Symbolic links are not allowed in storage path");
      }
      const realCursor = realpathSync(cursor);
      if (!isPathWithinBase(realBase, realCursor)) {
        throw new Error("Storage path escapes storage root");
      }
    } catch (error) {
      if (isNotFoundError(error)) {
        break;
      }
      throw error;
    }
  }
}

function resolveStoragePath(realBase: string, key: string): string {
  if (!key || key.startsWith("/") || key.includes("\0") || key.includes("\\")) {
    throw new Error("Invalid storage key");
  }
  const segments = key.split("/");
  if (
    segments.some(
      (segment) => segment.length === 0 || segment === "." || segment === "..",
    )
  ) {
    throw new Error("Invalid storage key");
  }

  const filePath = path.resolve(realBase, ...segments);
  assertStoragePathSafe(realBase, filePath);
  return filePath;
}

/** An object is a file, and its content type is in a second file beside it. */
const METADATA_SUFFIX = ".meta.json";

function resolveStoragePaths(
  realBase: string,
  key: string,
): { filePath: string; metaPath: string } {
  if (key.endsWith(METADATA_SUFFIX)) {
    throw new Error("Invalid storage key");
  }
  const filePath = resolveStoragePath(realBase, key);
  const metaPath = `${filePath}${METADATA_SUFFIX}`;
  assertStoragePathSafe(realBase, metaPath);
  return { filePath, metaPath };
}

/**
 * The keys below `directory` that start with `prefix`, depth first. Only what
 * `get` can read is a key: metadata files, symbolic links and special files are
 * not. A copy that an interrupted `put` left behind is one, so that whoever
 * removes every key below a prefix also removes that content.
 */
async function* storedKeys(
  directory: string,
  parentKey: string,
  prefix: string,
): AsyncGenerator<string> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (isNotFoundError(error)) return;
    throw error;
  }
  for (const name of names.sort()) {
    const key = `${parentKey}${name}`;
    if (!key.startsWith(prefix) || name.includes("\\")) continue;
    const entryPath = path.join(directory, name);
    const stats = lstatSync(entryPath, { throwIfNoEntry: false });
    if (stats?.isDirectory()) {
      yield* storedKeys(entryPath, `${key}/`, prefix);
    } else if (stats?.isFile() && !name.endsWith(METADATA_SUFFIX)) {
      yield key;
    }
  }
}

async function writeFileAtomically(
  targetPath: string,
  bytes: Uint8Array,
): Promise<void> {
  const tempPath = `${targetPath}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, bytes);
    await rename(tempPath, targetPath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

export async function createSafeLocalStorage(
  storageDir: string,
): Promise<ObjectStore> {
  await mkdir(storageDir, { recursive: true });
  const realBase = realpathSync(storageDir);

  return {
    async put(
      key: string,
      value: ObjectStoreBody,
      options?: ObjectStorePutOptions,
    ): Promise<void> {
      const { filePath, metaPath } = resolveStoragePaths(realBase, key);
      const parentDir = path.dirname(filePath);
      await mkdir(parentDir, { recursive: true });
      const realParent = realpathSync(parentDir);
      if (!isPathWithinBase(realBase, realParent)) {
        throw new Error("Storage parent escapes storage root");
      }

      try {
        const existing = lstatSync(filePath);
        if (existing.isDirectory() || existing.isSymbolicLink()) {
          throw new Error("Storage key conflicts with non-file entry");
        }
      } catch (error) {
        if (!isNotFoundError(error)) {
          throw error;
        }
      }

      const bytes = await bodyToBytes(value);
      await writeFileAtomically(filePath, bytes);

      if (options?.contentType) {
        const metaBytes = new TextEncoder().encode(
          JSON.stringify({ contentType: options.contentType }),
        );
        await writeFileAtomically(metaPath, metaBytes);
      } else {
        await unlink(metaPath).catch((error) => {
          if (!isNotFoundError(error)) throw error;
        });
      }
    },

    async get(key: string): Promise<ObjectStoreObject | null> {
      const { filePath, metaPath } = resolveStoragePaths(realBase, key);

      let stats;
      try {
        stats = lstatSync(filePath);
      } catch (error) {
        if (isNotFoundError(error)) return null;
        throw error;
      }

      if (!stats.isFile()) {
        return null;
      }

      const realFile = realpathSync(filePath);
      if (!isPathWithinBase(realBase, realFile)) {
        throw new Error("Storage path escapes storage root");
      }

      const bytes = new Uint8Array(await readFile(realFile));
      let contentType: string | undefined;
      try {
        const metaStats = lstatSync(metaPath);
        if (metaStats.isFile()) {
          const parsed = JSON.parse(await readFile(metaPath, "utf8")) as {
            contentType?: unknown;
          };
          if (typeof parsed.contentType === "string") {
            contentType = parsed.contentType;
          }
        }
      } catch {
        // Optional metadata sidecar absent or invalid.
      }

      const etag = createHash("sha256").update(bytes).digest("hex");
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });

      return {
        key,
        body,
        contentType,
        etag,
        httpEtag: `"${etag}"`,
        byteLength: bytes.byteLength,
      };
    },

    async delete(keyOrKeys: string | readonly string[]): Promise<void> {
      const keys = typeof keyOrKeys === "string" ? [keyOrKeys] : keyOrKeys;
      for (const key of keys) {
        const { filePath, metaPath } = resolveStoragePaths(realBase, key);
        // The body goes last: `list` finds an interrupted deletion by it.
        for (const candidate of [metaPath, filePath]) {
          try {
            const stats = lstatSync(candidate);
            if (!stats.isFile()) continue;
            await unlink(candidate);
          } catch (error) {
            if (!isNotFoundError(error)) {
              throw error;
            }
          }
        }
      }
    },

    async list(
      prefix: string,
      limit: number,
    ): Promise<{ keys: readonly string[]; complete: boolean }> {
      const parentKey = prefix.slice(0, prefix.lastIndexOf("/") + 1);
      const directory = parentKey
        ? resolveStoragePath(realBase, parentKey.slice(0, -1))
        : realBase;
      const keys: string[] = [];
      for await (const key of storedKeys(directory, parentKey, prefix)) {
        if (keys.length >= limit) return { keys, complete: false };
        keys.push(key);
      }
      return { keys, complete: true };
    },
  };
}

// ---------------------------------------------------------------------------
// In-memory KV adapter (implements public IKeyValueStore)
// ---------------------------------------------------------------------------

const MEMORY_KV_SWEEP_THRESHOLD = 1024;

export function createMemoryKvStore(): IKeyValueStore {
  const store = new Map<
    string,
    { value: string; expiration?: number; metadata?: Record<string, unknown> }
  >();

  const nowSeconds = () => Math.floor(Date.now() / 1000);
  const sweepExpired = (now: number) => {
    for (const [name, entry] of store.entries()) {
      if (entry.expiration !== undefined && entry.expiration <= now) {
        store.delete(name);
      }
    }
  };

  async function get(
    key: string,
    options?: { type?: "text" },
  ): Promise<string | null>;
  async function get<T = unknown>(
    key: string,
    options: { type: "json" },
  ): Promise<T | null>;
  async function get(
    key: string,
    options: { type: "arrayBuffer" },
  ): Promise<ArrayBuffer | null>;
  async function get(
    key: string,
    options?: { type?: "text" | "json" | "arrayBuffer" },
  ): Promise<string | ArrayBuffer | unknown | null> {
    const entry = store.get(key);
    if (!entry) return null;
    if (entry.expiration !== undefined && entry.expiration <= nowSeconds()) {
      store.delete(key);
      return null;
    }
    const type = options?.type ?? "text";
    if (type === "json") return JSON.parse(entry.value);
    if (type === "arrayBuffer") {
      return new TextEncoder().encode(entry.value).buffer;
    }
    return entry.value;
  }

  return {
    get,
    async put(key, value, options) {
      let text: string;
      if (typeof value === "string") {
        text = value;
      } else if (value instanceof ArrayBuffer) {
        text = new TextDecoder().decode(value);
      } else {
        const bytes = await bodyToBytes(value as ReadableStream<Uint8Array>);
        text = new TextDecoder().decode(bytes);
      }

      const now = nowSeconds();
      if (store.size >= MEMORY_KV_SWEEP_THRESHOLD) {
        sweepExpired(now);
      }
      const expiration =
        options?.expiration ??
        (options?.expirationTtl !== undefined
          ? now + options.expirationTtl
          : undefined);
      store.set(key, {
        value: text,
        expiration,
        metadata: options?.metadata,
      });
    },
    async delete(key) {
      store.delete(key);
    },
    async list(options) {
      const now = nowSeconds();
      const matched: Array<{
        name: string;
        expiration?: number;
        metadata?: unknown;
      }> = [];
      for (const [name, entry] of store.entries()) {
        if (entry.expiration !== undefined && entry.expiration <= now) {
          store.delete(name);
          continue;
        }
        if (options?.prefix && !name.startsWith(options.prefix)) continue;
        matched.push({
          name,
          expiration: entry.expiration,
          metadata: entry.metadata,
        });
      }
      matched.sort((left, right) => left.name.localeCompare(right.name));
      const offset = options?.cursor ? Number.parseInt(options.cursor, 10) : 0;
      const start = Number.isFinite(offset) && offset >= 0 ? offset : 0;
      const limit = options?.limit ?? 1000;
      const slice = matched.slice(start, start + limit);
      const next = start + slice.length;
      const complete = next >= matched.length;
      return {
        keys: slice,
        list_complete: complete,
        cursor: complete ? undefined : String(next),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Local delivery queue adapter (drains via public handleYurucommuQueueBatch)
// ---------------------------------------------------------------------------

type LocalQueueBody = DeliveryQueueMessageV1 | DeliveryDlqMessageV1;

function createLocalMessageBatch<T extends LocalQueueBody>(
  queueName: string,
  bodies: T[],
  requeue: (body: T, delaySeconds?: number) => void,
): IQueueBatch<T> {
  const messages = bodies.map((body): IQueueMessage<T> => {
    let settled = false;
    return {
      id: crypto.randomUUID(),
      timestamp: new Date(),
      attempts: 1,
      body,
      ack: () => {
        settled = true;
      },
      retry: (options?: { delaySeconds?: number }) => {
        if (settled) return;
        settled = true;
        requeue(body, options?.delaySeconds);
      },
    };
  });

  return {
    queue: queueName,
    messages,
    ackAll: () => {
      for (const message of messages) message.ack();
    },
    retryAll: (options?: { delaySeconds?: number }) => {
      for (const message of messages) message.retry(options);
    },
  };
}

function createLocalQueue<T extends LocalQueueBody>(
  env: Env,
  queueName: string,
): IQueueProducer<T> {
  const pending: T[] = [];
  let draining = false;
  let drainScheduled = false;

  const enqueue = (body: T, delaySeconds?: number) => {
    if (delaySeconds && delaySeconds > 0) {
      const timer = setTimeout(() => enqueue(body), delaySeconds * 1000);
      (timer as { unref?: () => void }).unref?.();
      return;
    }
    pending.push(body);
    scheduleDrain();
  };

  const drain = async () => {
    if (draining) return;
    draining = true;
    try {
      while (pending.length > 0) {
        const batchBodies = pending.splice(0, 100);
        await handleYurucommuQueueBatch(
          createLocalMessageBatch(queueName, batchBodies, enqueue),
          env,
        );
      }
    } catch (error) {
      console.error("[yurumeet-docker] local delivery queue drain failed", {
        queueName,
        error,
      });
    } finally {
      draining = false;
      if (pending.length > 0) scheduleDrain();
    }
  };

  function scheduleDrain() {
    if (drainScheduled) return;
    drainScheduled = true;
    queueMicrotask(() => {
      drainScheduled = false;
      void drain();
    });
  }

  return {
    send: async (body: T, options?: QueueSendOptions) => {
      enqueue(body, options?.delaySeconds);
    },
    sendBatch: async (messages: readonly QueueBatchItem<T>[]) => {
      for (const message of messages) {
        enqueue(message.body, message.delaySeconds);
      }
    },
  };
}

export function attachLocalDeliveryQueues(env: Env): {
  deliveryQueueName: string;
  deliveryDlqName: string;
} {
  const deliveryQueueName =
    nonEmpty(env.DELIVERY_QUEUE_NAME) ?? "yurumeet-delivery";
  const deliveryDlqName =
    nonEmpty(env.DELIVERY_DLQ_NAME) ?? "yurumeet-delivery-dlq";
  env.DELIVERY_QUEUE_NAME = deliveryQueueName;
  env.DELIVERY_DLQ_NAME = deliveryDlqName;
  env.DELIVERY_QUEUE = createLocalQueue<DeliveryQueueMessageV1>(
    env,
    deliveryQueueName,
  );
  env.DELIVERY_DLQ = createLocalQueue<DeliveryDlqMessageV1>(
    env,
    deliveryDlqName,
  );
  return { deliveryQueueName, deliveryDlqName };
}

// ---------------------------------------------------------------------------
// Scheduled retention (the Worker builds run the same pass from a Cron Trigger)
// ---------------------------------------------------------------------------

const RETENTION_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Run the retention pass now and then at the start of every hour, like the
 * Worker's `0 * * * *` trigger. As in the Worker, a failed step ends its pass
 * and the next pass tries again. Passes never overlap. Returns the stop
 * function.
 */
export function startRetentionSchedule(
  env: Env,
  run: (env: Env) => Promise<unknown> = runYurucommuRetention,
): () => void {
  let running = false;
  let timer: ReturnType<typeof setTimeout>;

  const pass = async () => {
    if (running) return;
    running = true;
    try {
      await run(env);
    } catch (error) {
      console.error("[yurumeet-docker] scheduled retention failed", {
        step: error instanceof YurucommuRetentionError ? error.step : undefined,
        error,
      });
    } finally {
      running = false;
    }
  };

  const scheduleNext = () => {
    timer = setTimeout(
      () => {
        scheduleNext();
        void pass();
      },
      RETENTION_INTERVAL_MS - (Date.now() % RETENTION_INTERVAL_MS),
    );
  };

  scheduleNext();
  void pass();
  return () => clearTimeout(timer);
}

// ---------------------------------------------------------------------------
// SQLite migrations (using bun:sqlite with yurucommu_migrations ledger)
// ---------------------------------------------------------------------------

export async function runMigrations(
  databasePath: string,
  migrationsDir: string,
): Promise<string[]> {
  await mkdir(path.dirname(databasePath), { recursive: true });
  const entries = (await readdir(migrationsDir, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort();

  const db = new BunSqliteDatabase(databasePath);
  const appliedNow: string[] = [];
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec(`
      CREATE TABLE IF NOT EXISTS yurucommu_migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT UNIQUE NOT NULL,
        applied_at TEXT DEFAULT (datetime('now'))
      )
    `);

    const appliedRows = db
      .prepare("SELECT name FROM yurucommu_migrations")
      .all() as Array<{ name: string }>;
    const appliedSet = new Set(appliedRows.map((row) => row.name));

    for (const file of entries) {
      if (appliedSet.has(file)) continue;
      const sql = await readFile(path.join(migrationsDir, file), "utf8");
      const ownsTransaction =
        /(^|\n)\s*BEGIN(\s+(IMMEDIATE|DEFERRED|EXCLUSIVE|TRANSACTION))?\s*;/iu.test(
          sql,
        );

      const applyOne = () => {
        db.exec(sql);
        db.prepare("INSERT INTO yurucommu_migrations (name) VALUES (?)").run(
          file,
        );
      };

      if (ownsTransaction) {
        applyOne();
      } else {
        db.transaction(applyOne)();
      }
      appliedNow.push(file);
    }
  } finally {
    db.close();
  }

  return appliedNow;
}

// ---------------------------------------------------------------------------
// Product-wired Yurumeet HTTP handler
// ---------------------------------------------------------------------------

export function applyYurumeetResponsePolicy(
  response: Response,
  request?: Request,
): Response {
  const withDocPolicy = withYurumeetDocumentPolicy(response, request);
  if (withDocPolicy.status === 101) return withDocPolicy;
  if (withDocPolicy.headers.has("x-content-type-options")) {
    return withDocPolicy;
  }
  const headers = new Headers(withDocPolicy.headers);
  headers.set("x-content-type-options", "nosniff");
  return new Response(withDocPolicy.body, {
    status: withDocPolicy.status,
    statusText: withDocPolicy.statusText,
    headers,
  });
}

export type DockerExecutionContext = Parameters<
  ReturnType<typeof createYurucommuBackendApp>["fetch"]
>[2];

export function createYurumeetDockerApp() {
  const backendApp = createYurucommuBackendApp({
    discovery: PRODUCT_WIRE_IDENTITY,
  });

  return {
    async fetch(
      request: Request,
      env: Env,
      ctx?: DockerExecutionContext,
    ): Promise<Response> {
      return applyYurumeetResponsePolicy(
        await backendApp.fetch(request, env, ctx),
        request,
      );
    },
  };
}

// ---------------------------------------------------------------------------
// Process bootstrap
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const config = validateDockerStartupConfig(process.env);
  await runMigrations(config.databasePath, config.migrationsPath);

  const dbInstance = await getDbSQLite(config.databasePath);
  const media = await createSafeLocalStorage(config.storagePath);
  const kv = createMemoryKvStore();
  const assets = createSafeStaticAssets(config.assetsPath);
  const passthrough = buildLocalRuntimeEnvPassthrough(process.env);

  const env: Env = {
    ...passthrough,
    DB_INSTANCE: dbInstance,
    MEDIA: media,
    KV: kv,
    ASSETS: assets,
    APP_URL: config.appUrl,
    ENCRYPTION_KEY: config.encryptionKey,
    YURUCOMMU_SESSION_HASH_SALT: config.sessionHashSalt,
  };

  if (config.enableLocalDeliveryQueue) {
    attachLocalDeliveryQueues(env);
  }

  const app = createYurumeetDockerApp();
  const server = Bun.serve({
    port: config.port,
    fetch(request, bunServer) {
      const socketIp = bunServer.requestIP(request)?.address;
      const ctx: DockerExecutionContext = {
        waitUntil(promise: Promise<unknown>) {
          promise.catch((error) => {
            console.error("[yurumeet-docker] background task failed", error);
          });
        },
        passThroughOnException() {},
        props: socketIp ? { socketIp } : {},
      };
      return app.fetch(request, env, ctx);
    },
  });

  const stopRetention = startRetentionSchedule(env);

  const shutdown = () => {
    stopRetention();
    void server.stop(true);
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  console.info(
    JSON.stringify({
      event: "yurumeet.docker.listening",
      port: config.port,
      appUrl: config.appUrl,
    }),
  );
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
