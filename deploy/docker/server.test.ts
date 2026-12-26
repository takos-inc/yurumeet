import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  getDbSQLite,
  handleYurucommuQueueBatch,
  type Env,
} from "@takosjp/yurucommu-core/server";
import { PRODUCT_WIRE_IDENTITY } from "../../src/product-identity.ts";
import { bindingTestScratchRoot } from "../../scripts/binding-test-scratch.ts";
import {
  attachLocalDeliveryQueues,
  buildLocalRuntimeEnvPassthrough,
  createMemoryKvStore,
  createSafeLocalStorage,
  createSafeStaticAssets,
  createYurumeetDockerApp,
  DEV_SESSION_HASH_SALT,
  type DockerExecutionContext,
  runMigrations,
  validateDockerStartupConfig,
} from "./server.ts";

const VALID_HEX_64 = "c".repeat(64);
const VALID_SALT = "d".repeat(64);

describe("buildLocalRuntimeEnvPassthrough", () => {
  test("carries the explicit export byte cap from the operator environment", () => {
    expect(
      buildLocalRuntimeEnvPassthrough({ YURUCOMMU_EXPORT_MAX_BYTES: "4096" })
        .YURUCOMMU_EXPORT_MAX_BYTES,
    ).toBe("4096");
  });
});

const tempDirs: string[] = [];
const suiteTempDirs: string[] = [];

async function makeTempDir(prefix: string, root = tmpdir()): Promise<string> {
  const dir = await mkdtemp(path.join(root, prefix));
  tempDirs.push(dir);
  return dir;
}

let sharedDbPromise: Promise<Env["DB_INSTANCE"]> | null = null;
function getSharedMigratedDb(): Promise<Env["DB_INSTANCE"]> {
  if (!sharedDbPromise) {
    sharedDbPromise = (async () => {
      const root = bindingTestScratchRoot() ?? tmpdir();
      const dir = await mkdtemp(path.join(root, "yurumeet-shared-db-"));
      suiteTempDirs.push(dir);
      const dbPath = path.join(dir, "shared.db");
      const migrationsDir = path.resolve(
        import.meta.dir,
        "../../node_modules/@takosjp/yurucommu-core/migrations",
      );
      await runMigrations(dbPath, migrationsDir);
      return getDbSQLite(dbPath);
    })();
  }
  return sharedDbPromise;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

afterAll(async () => {
  while (suiteTempDirs.length > 0) {
    const dir = suiteTempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("validateDockerStartupConfig (fail-closed)", () => {
  const validBase = {
    ENCRYPTION_KEY: VALID_HEX_64,
    YURUCOMMU_SESSION_HASH_SALT: VALID_SALT,
    AUTH_PASSWORD_HASH: "bootstrap-secret-value",
    APP_URL: "https://meet.example.test/",
    PORT: "3000",
  };

  test("accepts valid secrets, password auth, and normalizes APP_URL", () => {
    const config = validateDockerStartupConfig(validBase);
    expect(config.port).toBe(3000);
    expect(config.appUrl).toBe("https://meet.example.test");
    expect(config.encryptionKey).toBe(VALID_HEX_64);
    expect(config.sessionHashSalt).toBe(VALID_SALT);
  });

  test("accepts OIDC auth without AUTH_PASSWORD_HASH", () => {
    const config = validateDockerStartupConfig({
      ENCRYPTION_KEY: VALID_HEX_64,
      YURUCOMMU_SESSION_HASH_SALT: VALID_SALT,
      OIDC_ISSUER_URL: "https://accounts.example.test",
      OIDC_CLIENT_ID: "client-123",
    });
    expect(config.port).toBe(3000);
  });

  test("rejects missing or malformed ENCRYPTION_KEY", () => {
    expect(() =>
      validateDockerStartupConfig({ ...validBase, ENCRYPTION_KEY: "" }),
    ).toThrow(/ENCRYPTION_KEY/);
    expect(() =>
      validateDockerStartupConfig({
        ...validBase,
        ENCRYPTION_KEY: "replace-with-64-char-lowercase-hex",
      }),
    ).toThrow(/ENCRYPTION_KEY/);
    expect(() =>
      validateDockerStartupConfig({
        ...validBase,
        ENCRYPTION_KEY: "g".repeat(64),
      }),
    ).toThrow(/ENCRYPTION_KEY/);
  });

  test("rejects missing or development YURUCOMMU_SESSION_HASH_SALT", () => {
    expect(() =>
      validateDockerStartupConfig({
        ...validBase,
        YURUCOMMU_SESSION_HASH_SALT: "",
      }),
    ).toThrow(/YURUCOMMU_SESSION_HASH_SALT/);
    expect(() =>
      validateDockerStartupConfig({
        ...validBase,
        YURUCOMMU_SESSION_HASH_SALT: DEV_SESSION_HASH_SALT,
      }),
    ).toThrow(/YURUCOMMU_SESSION_HASH_SALT/);
  });

  test("rejects startup when no auth method is configured", () => {
    expect(() =>
      validateDockerStartupConfig({
        ENCRYPTION_KEY: VALID_HEX_64,
        YURUCOMMU_SESSION_HASH_SALT: VALID_SALT,
      }),
    ).toThrow(/authentication method/);
    expect(() =>
      validateDockerStartupConfig({
        ENCRYPTION_KEY: VALID_HEX_64,
        YURUCOMMU_SESSION_HASH_SALT: VALID_SALT,
        AUTH_PASSWORD_HASH: "   ",
      }),
    ).toThrow(/authentication method/);
  });

  test("rejects invalid PORT and APP_URL", () => {
    expect(() =>
      validateDockerStartupConfig({ ...validBase, PORT: "0" }),
    ).toThrow(/PORT/);
    expect(() =>
      validateDockerStartupConfig({
        ...validBase,
        APP_URL: "javascript:alert(1)",
      }),
    ).toThrow(/APP_URL/);
  });
});

describe("createSafeStaticAssets", () => {
  test("serves files with nosniff, blocks traversal/symlink escapes, and avoids EISDIR", async () => {
    const root = await makeTempDir("yurumeet-assets-");
    const distDir = path.join(root, "dist");
    const outsideFile = path.join(root, "secret.txt");
    await mkdir(path.join(distDir, "assets"), { recursive: true });
    await writeFile(
      path.join(distDir, "index.html"),
      "<!doctype html><html></html>",
    );
    await writeFile(path.join(distDir, "assets", "app.js"), "console.log(1);");
    await writeFile(outsideFile, "top-secret");
    await symlink(outsideFile, path.join(distDir, "escaped.txt"));

    const assets = createSafeStaticAssets(distDir);

    const rootRes = await assets.fetch(new Request("http://localhost/"));
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("content-type")).toBe(
      "text/html; charset=utf-8",
    );
    expect(rootRes.headers.get("cache-control")).toBe("no-cache");
    expect(rootRes.headers.get("x-content-type-options")).toBe("nosniff");

    const dirRes = await assets.fetch(
      new Request("http://localhost/assets", {
        headers: { accept: "*/*" },
      }),
    );
    expect(dirRes.status).toBe(404);
    expect(dirRes.headers.get("x-content-type-options")).toBe("nosniff");

    const symlinkRes = await assets.fetch(
      new Request("http://localhost/escaped.txt"),
    );
    expect(symlinkRes.status).toBe(404);

    const encodedTraversalRes = await assets.fetch(
      new Request("http://localhost/%2e%2e/secret.txt"),
    );
    expect(encodedTraversalRes.status).toBe(404);

    const malformedEncodingRes = await assets.fetch(
      new Request("http://localhost/%E0%A4%A"),
    );
    expect(malformedEncodingRes.status).toBe(400);
    expect(malformedEncodingRes.headers.get("x-content-type-options")).toBe(
      "nosniff",
    );

    const spaRes = await assets.fetch(
      new Request("http://localhost/messages", {
        headers: { accept: "text/html" },
      }),
    );
    expect(spaRes.status).toBe(200);
    expect(await spaRes.text()).toContain("<!doctype html>");

    const postRes = await assets.fetch(
      new Request("http://localhost/", { method: "POST" }),
    );
    expect(postRes.status).toBe(405);
  });
});

describe("createSafeLocalStorage", () => {
  test("round-trips objects atomically and blocks traversal, symlinks, and directory targets", async () => {
    const root = await makeTempDir("yurumeet-storage-");
    const storageDir = path.join(root, "storage");
    const outsideDir = path.join(root, "outside");
    await mkdir(storageDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(path.join(outsideDir, "secret.txt"), "nope");
    await symlink(outsideDir, path.join(storageDir, "escape"));

    const storage = await createSafeLocalStorage(storageDir);
    await storage.put("media/hello.txt", "hello meet", {
      contentType: "text/plain",
    });

    const obj = await storage.get("media/hello.txt");
    expect(obj).not.toBeNull();
    expect(obj?.contentType).toBe("text/plain");
    expect(obj?.byteLength).toBe(10);
    expect(obj?.httpEtag).toMatch(/^"[0-9a-f]{64}"$/);
    expect(await new Response(obj?.body).text()).toBe("hello meet");

    expect(await storage.get("media")).toBeNull();
    await expect(storage.get("../outside/secret.txt")).rejects.toThrow();
    await expect(storage.put("../outside/pwn.txt", "x")).rejects.toThrow();
    await expect(storage.get("escape/secret.txt")).rejects.toThrow();
    await expect(storage.put("escape/pwn.txt", "x")).rejects.toThrow();

    await storage.delete("media/hello.txt");
    expect(await storage.get("media/hello.txt")).toBeNull();
  });
});

describe("Yurumeet Docker app policy, identity, and migrations", () => {
  test("serves canonical Yurumeet wire identity, document policy headers, and /readyz", async () => {
    const root = await makeTempDir("yurumeet-app-", bindingTestScratchRoot());
    const distDir = path.join(root, "dist");
    const storageDir = path.join(root, "storage");
    const dbPath = path.join(root, "test.db");
    const migrationsDir = path.resolve(
      import.meta.dir,
      "../../node_modules/@takosjp/yurucommu-core/migrations",
    );
    await mkdir(distDir, { recursive: true });
    await writeFile(
      path.join(distDir, "index.html"),
      "<!doctype html><html><body>yurumeet</body></html>",
    );

    const appliedFirst = await runMigrations(dbPath, migrationsDir);
    expect(appliedFirst.length).toBeGreaterThan(0);
    const appliedSecond = await runMigrations(dbPath, migrationsDir);
    expect(appliedSecond).toEqual([]);

    const app = createYurumeetDockerApp();
    const env = {
      DB_INSTANCE: await getSharedMigratedDb(),
      MEDIA: await createSafeLocalStorage(storageDir),
      KV: createMemoryKvStore(),
      ASSETS: createSafeStaticAssets(distDir),
      APP_URL: "https://meet.example.test",
      ENCRYPTION_KEY: VALID_HEX_64,
      YURUCOMMU_SESSION_HASH_SALT: VALID_SALT,
      AUTH_PASSWORD_HASH: "bootstrap-secret-value",
    } as Env;

    const ctx: DockerExecutionContext = {
      waitUntil() {},
      passThroughOnException() {},
      props: {},
    };

    const readyRes = await app.fetch(
      new Request("https://meet.example.test/readyz"),
      env,
      ctx,
    );
    expect(readyRes.status).toBe(200);
    expect(await readyRes.json()).toMatchObject({ status: "ok" });

    for (const wellKnownPath of [
      "/.well-known/yurucommu",
      "/.well-known/social-server",
    ]) {
      const discoveryRes = await app.fetch(
        new Request(`https://meet.example.test${wellKnownPath}`),
        env,
        ctx,
      );
      expect(discoveryRes.status).toBe(200);
      const discovery = (await discoveryRes.json()) as {
        product: string;
        name: string;
        server: { id: string; name: string };
        clients: Array<{ id: string }>;
      };
      expect(discovery.product).toBe(PRODUCT_WIRE_IDENTITY.product);
      expect(discovery.name).toBe("Yurumeet");
      expect(discovery.server.id).toBe("yurumeet-server");
      expect(discovery.clients.map((client) => client.id)).toContain("yurume");
    }

    const htmlRes = await app.fetch(
      new Request("https://meet.example.test/", {
        headers: { accept: "text/html" },
      }),
      env,
      ctx,
    );
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("permissions-policy")).toBe(
      "camera=(self), microphone=(), geolocation=()",
    );
    const csp = htmlRes.headers.get("content-security-policy") ?? "";
    expect(csp).toMatch(/media-src[^;]*\bhttps:/);
    expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
  });

  test("attachLocalDeliveryQueues persists default Yurumeet queue names on env and dispatches without Unknown queue", async () => {
    const root = await makeTempDir("yurumeet-queue-", bindingTestScratchRoot());
    const distDir = path.join(root, "dist");
    const storageDir = path.join(root, "storage");
    await mkdir(distDir, { recursive: true });

    const env = {
      DB_INSTANCE: await getSharedMigratedDb(),
      MEDIA: await createSafeLocalStorage(storageDir),
      KV: createMemoryKvStore(),
      ASSETS: createSafeStaticAssets(distDir),
      APP_URL: "https://meet.example.test",
      ENCRYPTION_KEY: VALID_HEX_64,
      YURUCOMMU_SESSION_HASH_SALT: VALID_SALT,
      AUTH_PASSWORD_HASH: "bootstrap-secret-value",
      DELIVERY_QUEUE_NAME: "   ",
      DELIVERY_DLQ_NAME: undefined,
    } as Env;

    const names = attachLocalDeliveryQueues(env);
    expect(names).toEqual({
      deliveryQueueName: "yurumeet-delivery",
      deliveryDlqName: "yurumeet-delivery-dlq",
    });
    expect(env.DELIVERY_QUEUE_NAME).toBe("yurumeet-delivery");
    expect(env.DELIVERY_DLQ_NAME).toBe("yurumeet-delivery-dlq");
    expect(env.DELIVERY_QUEUE).toBeDefined();
    expect(env.DELIVERY_DLQ).toBeDefined();

    // Verify real handleYurucommuQueueBatch recognizes env.DELIVERY_QUEUE_NAME
    // and env.DELIVERY_DLQ_NAME rather than falling into "Unknown queue".
    const warnMessages: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnMessages.push(args.map(String).join(" "));
    };
    try {
      await env.DELIVERY_QUEUE!.send({
        version: 1,
        type: "deliver_endpoint",
        jobId: "missing-job-for-queue-dispatch-check",
        scheduledAt: new Date().toISOString(),
      });
      await env.DELIVERY_DLQ!.send({
        version: 1,
        type: "dlq",
        jobId: "missing-dlq-job-for-queue-dispatch-check",
        activityId: "https://meet.example.test/ap/activities/test",
        endpoint: "https://remote.example.test/ap/inbox",
        attempts: 1,
        lastError: "dispatch-check",
        deadLetteredAt: new Date().toISOString(),
      });
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(
        warnMessages.some(
          (msg) =>
            msg.includes("Unknown queue") || msg.includes("queue.unknown"),
        ),
      ).toBe(false);

      // Non-vacuous control check: an unrecognized queue name triggers the warning.
      await handleYurucommuQueueBatch(
        {
          queue: "unrecognized-queue-name",
          messages: [],
          ackAll() {},
          retryAll() {},
        },
        env,
      );
      expect(
        warnMessages.some(
          (msg) =>
            msg.includes("Unknown queue") || msg.includes("queue.unknown"),
        ),
      ).toBe(true);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("subprocess refuses to start without required secrets and auth", async () => {
    const proc = Bun.spawn(
      ["bun", path.resolve(import.meta.dir, "server.ts")],
      {
        env: { PATH: process.env.PATH ?? "" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const exitCode = await proc.exited;
    const stderr = await new Response(proc.stderr).text();
    expect(exitCode).toBe(1);
    expect(stderr).toContain("ENCRYPTION_KEY");
    expect(stderr).toContain("YURUCOMMU_SESSION_HASH_SALT");
    expect(stderr).toContain("authentication method");
  });
});
