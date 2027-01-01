import { Database as BunSqliteDatabase } from "bun:sqlite";
import {
  afterAll,
  afterEach,
  describe,
  expect,
  jest,
  spyOn,
  test,
} from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  getDbSQLite,
  handleYurucommuQueueBatch,
  YurucommuRetentionError,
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
  startRetentionSchedule,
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

  test("lists the stored keys below a prefix and nothing else", async () => {
    const root = await makeTempDir("yurumeet-storage-list-");
    const storageDir = path.join(root, "storage");
    const outsideDir = path.join(root, "outside");
    const storage = await createSafeLocalStorage(storageDir);
    const put = (key: string, contentType?: string) =>
      storage.put(key, key, { contentType });
    const list = (prefix: string, limit = 100) => storage.list!(prefix, limit);

    await put("hosted/a/demo/index.html", "text/html");
    await put("hosted/a/demo/assets/app.js", "text/javascript");
    await put("hosted/a/demo/plain");
    await put("hosted/a/other.meta.json/index.html", "text/html");
    await put("hosted/ab/demo/index.html", "text/html");
    await put("hosted/note.txt", "text/plain");
    await put("uploads/hosted/a/photo.png", "image/png");
    const ofA = [
      "hosted/a/demo/assets/app.js",
      "hosted/a/demo/index.html",
      "hosted/a/demo/plain",
      "hosted/a/other.meta.json/index.html",
    ];
    const all = [
      ...ofA,
      "hosted/ab/demo/index.html",
      "hosted/note.txt",
      "uploads/hosted/a/photo.png",
    ];

    // Links and other entries that are not files of this storage.
    await mkdir(outsideDir, { recursive: true });
    await writeFile(path.join(outsideDir, "secret.txt"), "nope");
    await symlink(outsideDir, path.join(storageDir, "hosted/a/linked"));
    await symlink(
      path.join(outsideDir, "secret.txt"),
      path.join(storageDir, "hosted/a/demo/linked.txt"),
    );
    await symlink(storageDir, path.join(storageDir, "hosted/a/loop"));
    await writeFile(path.join(storageDir, "hosted/a/demo/back\\slash"), "x");

    expect(await list("hosted/a/")).toEqual({ keys: ofA, complete: true });
    expect(await list("hosted/a/other.meta.json/")).toEqual({
      keys: ofA.slice(3),
      complete: true,
    });
    // A prefix is a plain string: it may end in the middle of a name.
    expect((await list("hosted/a")).keys).toEqual(all.slice(0, 5));
    expect((await list("")).keys).toEqual(all);

    expect(await list("hosted/a/", 4)).toEqual({ keys: ofA, complete: true });
    expect(await list("hosted/a/", 3)).toEqual({
      keys: ofA.slice(0, 3),
      complete: false,
    });
    for (const nothing of ["hosted/b/", "missing/x/", "hosted/a/demo/zz"]) {
      expect(await list(nothing)).toEqual({ keys: [], complete: true });
    }

    // A prefix cannot lead out of the storage.
    for (const invalid of [
      "/",
      "../outside/",
      "hosted/../../outside/",
      "hosted/./a/",
      "hosted//a/",
      "hosted\\a/",
      "hosted/a/linked/",
      "hosted/a/loop/hosted/",
    ]) {
      await expect(list(invalid), invalid).rejects.toThrow();
    }
  });

  test("everything that list returns can be deleted, page by page", async () => {
    const root = await makeTempDir("yurumeet-storage-purge-");
    const storageDir = path.join(root, "storage");
    const storage = await createSafeLocalStorage(storageDir);
    for (let i = 0; i < 5; i += 1) {
      await storage.put(`hosted/a/demo/${i}.html`, "x", {
        contentType: "text/html",
      });
    }
    await storage.put("hosted/ab/demo/index.html", "kept", {
      contentType: "text/html",
    });
    // What a put leaves behind when the process stops in the middle of it.
    for (const name of ["index.html", "index.html.meta.json"]) {
      const copy = `hosted/a/demo/${name}.${crypto.randomUUID()}.tmp`;
      await writeFile(path.join(storageDir, copy), "private text");
    }

    const sizes: number[] = [];
    for (let complete = false; !complete;) {
      const page = await storage.list!("hosted/a/", 4);
      sizes.push(page.keys.length);
      await storage.delete(page.keys);
      complete = page.complete;
    }
    expect(sizes).toEqual([4, 3]);
    expect(await readdir(path.join(storageDir, "hosted/a/demo"))).toEqual([]);
    const kept = await storage.get("hosted/ab/demo/index.html");
    expect(kept?.contentType).toBe("text/html");
    expect(await new Response(kept?.body).text()).toBe("kept");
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

  test("enforces opaque-origin CSP sandbox on /hosted/* XML responses and private caching on credentialed /media/* chat attachments", async () => {
    if (process.env.YURUMEET_MEDIA_POLICY_CHILD !== "1") {
      // Core's public getDbSQLite is a process-global first-file singleton.
      // Run this seeded media journey once in its own process so another test
      // cannot bind it to a different DB before this fixture is ready.
      const child = Bun.spawnSync(
        [
          process.execPath,
          "test",
          "--test-name-pattern",
          "enforces opaque-origin CSP sandbox",
          fileURLToPath(import.meta.url),
        ],
        {
          cwd: path.resolve(import.meta.dir, "../.."),
          env: {
            PATH: process.env.PATH ?? "",
            TMPDIR: process.env.TMPDIR ?? tmpdir(),
            ...(process.env.YURUMEET_TEST_BINDINGS_TMPDIR
              ? {
                  YURUMEET_TEST_BINDINGS_TMPDIR:
                    process.env.YURUMEET_TEST_BINDINGS_TMPDIR,
                }
              : {}),
            YURUMEET_MEDIA_POLICY_CHILD: "1",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const childOutput = child.stdout.toString() + child.stderr.toString();
      expect(child.exitCode, childOutput.slice(-4096)).toBe(0);
      expect(childOutput).toContain(
        "(pass) Yurumeet Docker app policy, identity, and migrations > enforces opaque-origin CSP sandbox",
      );
      return;
    }
    const root = await makeTempDir(
      "yurumeet-sec-policy-",
      bindingTestScratchRoot(),
    );
    const distDir = path.join(root, "dist");
    const storageDir = path.join(root, "storage");
    await mkdir(distDir, { recursive: true });
    await writeFile(
      path.join(distDir, "index.html"),
      "<!doctype html><html><body>yurumeet</body></html>",
    );
    const dbPath = path.join(root, "media.db");
    await runMigrations(
      dbPath,
      path.resolve(
        import.meta.dir,
        "../../node_modules/@takosjp/yurucommu-core/migrations",
      ),
    );

    const origin = "https://meet.example.test";
    const media = await createSafeLocalStorage(storageDir);
    const xmlPayload =
      '<html xmlns="http://www.w3.org/1999/xhtml"><script src="evil.js"></script></html>';
    await media.put("hosted/attacker-sub/demo/xss.xml", xmlPayload, {
      contentType: "application/xml",
    });
    await media.put("hosted/attacker-sub/demo/xss-text.xml", xmlPayload, {
      contentType: "text/xml; charset=utf-8",
    });
    await media.put(
      "hosted/attacker-sub/demo/worker.js",
      "self.postMessage(1);",
      {
        contentType: "application/javascript; charset=utf-8",
      },
    );
    await media.put(
      "hosted/attacker-sub/demo/index.html",
      "<!doctype html><html><body>hosted</body></html>",
      { contentType: "text/html; charset=utf-8" },
    );

    const privateMediaId = "a".repeat(64);
    const publicMediaId = "b".repeat(64);
    const privateR2Key = `uploads/${privateMediaId}.png`;
    const publicR2Key = `uploads/${publicMediaId}.png`;
    const privateMediaUrl = `/media/${privateMediaId}.png`;
    const publicMediaUrl = `/media/${publicMediaId}.png`;
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mMQCDjxHwADxAIopPp9tgAAAABJRU5ErkJggg==",
      "base64",
    );
    await media.put(privateR2Key, pngBytes.buffer, {
      contentType: "image/png",
    });
    await media.put(publicR2Key, pngBytes.buffer, {
      contentType: "image/png",
    });

    const memberA = `${origin}/ap/users/sec-alice`;
    const memberB = `${origin}/ap/users/sec-bob`;
    const communityApId = `${origin}/ap/groups/sec-secret-room`;
    const privateNoteApId = `${origin}/ap/objects/sec-private-chat-note`;
    const publicNoteApId = `${origin}/ap/objects/sec-public-note`;
    const rawMemberBSession = "member-b-raw-session-token";
    const hashedMemberBSession = `sha256:${createHash("sha256")
      .update(`${VALID_SALT}:${rawMemberBSession}`)
      .digest("hex")}`;

    const seedDb = new BunSqliteDatabase(dbPath);
    try {
      for (const [apId, username, role] of [
        [memberA, "sec-alice", "owner"],
        [memberB, "sec-bob", "member"],
      ] as const) {
        seedDb
          .prepare(
            `INSERT INTO actors (
              ap_id, preferred_username, inbox, outbox, followers_url, following_url,
              public_key_pem, private_key_pem, role
            ) VALUES (?, ?, ?, ?, ?, ?, 'pub', 'priv', ?)`,
          )
          .run(
            apId,
            username,
            `${apId}/inbox`,
            `${apId}/outbox`,
            `${apId}/followers`,
            `${apId}/following`,
            role,
          );
      }

      seedDb
        .prepare(
          `INSERT INTO sessions (id, member_id, access_token, expires_at)
           VALUES (?, ?, ?, '2999-01-01T00:00:00.000Z')`,
        )
        .run(hashedMemberBSession, memberB, hashedMemberBSession);

      seedDb
        .prepare(
          `INSERT INTO communities (
            ap_id, preferred_username, name, summary, visibility,
            inbox, outbox, followers_url, created_by, public_key_pem, private_key_pem
          ) VALUES (?, 'sec-secret-room', 'Secret Room', '', 'private', ?, ?, ?, ?, 'pub', 'priv')`,
        )
        .run(
          communityApId,
          `${communityApId}/inbox`,
          `${communityApId}/outbox`,
          `${communityApId}/followers`,
          memberA,
        );

      for (const actorApId of [memberA, memberB]) {
        seedDb
          .prepare(
            `INSERT INTO community_members (community_ap_id, actor_ap_id, role)
             VALUES (?, ?, 'member')`,
          )
          .run(communityApId, actorApId);
      }

      seedDb
        .prepare(
          `INSERT INTO media_uploads (id, r2_key, uploader_ap_id, content_type, size)
           VALUES (?, ?, ?, 'image/png', ?)`,
        )
        .run(privateMediaId, privateR2Key, memberA, pngBytes.byteLength);
      seedDb
        .prepare(
          `INSERT INTO media_uploads (id, r2_key, uploader_ap_id, content_type, size)
           VALUES (?, ?, ?, 'image/png', ?)`,
        )
        .run(publicMediaId, publicR2Key, memberA, pngBytes.byteLength);

      // Private-community chat message: visibility='unlisted', community_ap_id=NULL,
      // community scope stored in audience_json.
      seedDb
        .prepare(
          `INSERT INTO objects (
            ap_id, type, attributed_to, content, attachments_json,
            to_json, cc_json, audience_json, visibility, community_ap_id, is_local
          ) VALUES (?, 'Note', ?, 'secret chat pic', ?, ?, '[]', ?, 'unlisted', NULL, 1)`,
        )
        .run(
          privateNoteApId,
          memberA,
          JSON.stringify([{ url: privateMediaUrl, r2_key: privateR2Key }]),
          JSON.stringify([communityApId]),
          JSON.stringify([communityApId]),
        );

      seedDb
        .prepare(
          `INSERT INTO objects (
            ap_id, type, attributed_to, content, attachments_json,
            to_json, cc_json, audience_json, visibility, community_ap_id, is_local
          ) VALUES (?, 'Note', ?, 'public pic', ?, '["https://www.w3.org/ns/activitystreams#Public"]', '[]', '[]', 'public', NULL, 1)`,
        )
        .run(
          publicNoteApId,
          memberA,
          JSON.stringify([{ url: publicMediaUrl, r2_key: publicR2Key }]),
        );
    } finally {
      seedDb.close();
    }

    const dbInstance = await getDbSQLite(dbPath);
    const seededSession = await dbInstance.query.sessions.findFirst({
      where: (row, { eq }) => eq(row.id, hashedMemberBSession),
      with: { member: true },
    });
    expect(seededSession?.member?.apId).toBe(memberB);

    const app = createYurumeetDockerApp();
    const env = {
      DB_INSTANCE: dbInstance,
      MEDIA: media,
      KV: createMemoryKvStore(),
      ASSETS: createSafeStaticAssets(distDir),
      APP_URL: origin,
      ENCRYPTION_KEY: VALID_HEX_64,
      YURUCOMMU_SESSION_HASH_SALT: VALID_SALT,
      AUTH_PASSWORD_HASH: "bootstrap-secret-value",
    } as Env;
    const ctx: DockerExecutionContext = {
      waitUntil() {},
      passThroughOnException() {},
      props: {},
    };

    try {
      // 1. Hosted XML files must receive an opaque-origin sandbox CSP (no allow-same-origin).
      for (const hostedPath of [
        "/hosted/attacker-sub/demo/xss.xml",
        "/hosted/attacker-sub/demo/xss-text.xml",
      ]) {
        const res = await app.fetch(
          new Request(`${origin}${hostedPath}`),
          env,
          ctx,
        );
        expect(res.status, hostedPath).toBe(200);
        const csp = res.headers.get("content-security-policy") ?? "";
        expect(csp, hostedPath).toContain("sandbox");
        expect(csp, hostedPath).not.toContain("allow-same-origin");
        expect(csp, hostedPath).not.toContain("allow-scripts");
        expect(csp, hostedPath).toContain("default-src 'none'");
        expect(res.headers.get("permissions-policy"), hostedPath).not.toContain(
          "camera=(self)",
        );
        expect(res.headers.get("x-content-type-options"), hostedPath).toBe(
          "nosniff",
        );
        expect(res.headers.get("x-frame-options"), hostedPath).toBe("DENY");
        expect(res.headers.get("referrer-policy"), hostedPath).toBe(
          "no-referrer",
        );
      }

      // Hosted JS workers and HTML pages stay sandboxed to opaque origins without camera=(self).
      const hostedWorkerRes = await app.fetch(
        new Request(`${origin}/hosted/attacker-sub/demo/worker.js`),
        env,
        ctx,
      );
      expect(hostedWorkerRes.status).toBe(200);
      const workerCsp =
        hostedWorkerRes.headers.get("content-security-policy") ?? "";
      expect(workerCsp).toContain("sandbox allow-scripts allow-downloads");
      expect(workerCsp).not.toContain("allow-same-origin");

      const hostedHtmlRes = await app.fetch(
        new Request(`${origin}/hosted/attacker-sub/demo/index.html`),
        env,
        ctx,
      );
      expect(hostedHtmlRes.status).toBe(200);
      const hostedHtmlCsp =
        hostedHtmlRes.headers.get("content-security-policy") ?? "";
      expect(hostedHtmlCsp).toContain("sandbox allow-scripts allow-downloads");
      expect(hostedHtmlCsp).not.toContain("allow-same-origin");
      expect(hostedHtmlRes.headers.get("permissions-policy")).not.toContain(
        "camera=(self)",
      );

      // 2. Non-uploader private-community member fetching chat media must get private, no-store + Vary.
      for (const mediaPath of [privateMediaUrl, `/api${privateMediaUrl}`]) {
        const memberRes = await app.fetch(
          new Request(`${origin}${mediaPath}`, {
            headers: { cookie: `session=${rawMemberBSession}` },
          }),
          env,
          ctx,
        );
        expect(memberRes.status, mediaPath).toBe(200);
        expect(memberRes.headers.get("cache-control"), mediaPath).toBe(
          "private, no-store",
        );
        expect(memberRes.headers.get("vary"), mediaPath).toBe(
          "Cookie, Authorization",
        );

        const etag = memberRes.headers.get("etag");
        expect(etag).toBeTruthy();
        const notModifiedRes = await app.fetch(
          new Request(`${origin}${mediaPath}`, {
            headers: {
              cookie: `session=${rawMemberBSession}`,
              "if-none-match": etag!,
            },
          }),
          env,
          ctx,
        );
        expect(notModifiedRes.status, `${mediaPath} 304`).toBe(304);
        expect(
          notModifiedRes.headers.get("cache-control"),
          `${mediaPath} 304`,
        ).toBe("private, no-store");
        expect(notModifiedRes.headers.get("vary"), `${mediaPath} 304`).toBe(
          "Cookie, Authorization",
        );
      }

      // Positive control: unauthenticated access to private-community chat media stays 403 no-store.
      const anonPrivateRes = await app.fetch(
        new Request(`${origin}${privateMediaUrl}`),
        env,
        ctx,
      );
      expect(anonPrivateRes.status).toBe(403);
      expect(anonPrivateRes.headers.get("cache-control")).toBe("no-store");

      // Positive control: unauthenticated access to public post media remains publicly cacheable with Vary.
      const anonPublicRes = await app.fetch(
        new Request(`${origin}${publicMediaUrl}`),
        env,
        ctx,
      );
      expect(anonPublicRes.status).toBe(200);
      expect(anonPublicRes.headers.get("cache-control")).toMatch(/^public,/);
      expect(anonPublicRes.headers.get("vary")).toBe("Cookie, Authorization");
    } finally {
      const cleanupDb = new BunSqliteDatabase(dbPath);
      try {
        cleanupDb
          .prepare("DELETE FROM objects WHERE ap_id IN (?, ?)")
          .run(privateNoteApId, publicNoteApId);
        cleanupDb
          .prepare("DELETE FROM media_uploads WHERE id IN (?, ?)")
          .run(privateMediaId, publicMediaId);
        cleanupDb
          .prepare("DELETE FROM community_members WHERE community_ap_id = ?")
          .run(communityApId);
        cleanupDb
          .prepare("DELETE FROM communities WHERE ap_id = ?")
          .run(communityApId);
        cleanupDb
          .prepare("DELETE FROM sessions WHERE id = ?")
          .run(hashedMemberBSession);
        cleanupDb
          .prepare("DELETE FROM actors WHERE ap_id IN (?, ?)")
          .run(memberA, memberB);
      } finally {
        cleanupDb.close();
      }
    }
  });

  test("createMemoryKvStore expires entries and sweeps stale keys on write", async () => {
    const kv = createMemoryKvStore();
    const pastEpoch = Math.floor(Date.now() / 1000) - 5;
    await kv.put("expired-key", "gone", { expiration: pastEpoch });
    await kv.put("live-key", "here", { expirationTtl: 300 });
    expect(await kv.get("expired-key")).toBeNull();
    expect(await kv.get("live-key")).toBe("here");

    for (let i = 0; i < 1030; i += 1) {
      await kv.put(`stale-${i}`, "v", { expiration: pastEpoch });
    }
    await kv.put("trigger-sweep", "ok", { expirationTtl: 300 });
    const listed = await kv.list();
    expect(listed.keys.map((entry) => entry.name)).toEqual([
      "live-key",
      "trigger-sweep",
    ]);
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

describe("scheduled retention", () => {
  test("runs at start and every hour, one pass at a time, survives a failed step and stops", async () => {
    jest.useFakeTimers({ now: Date.parse("2027-01-01T10:20:00.000Z") });
    const logged = spyOn(console, "error").mockImplementation(() => {});
    const settle = async () => {
      for (let step = 0; step < 10; step += 1) await Promise.resolve();
    };
    const passes: PromiseWithResolvers<void>[] = [];
    let stop = () => {};
    try {
      stop = startRetentionSchedule({} as Env, () => {
        const pass = Promise.withResolvers<void>();
        passes.push(pass);
        return pass.promise;
      });
      expect(passes).toHaveLength(1);

      // 11:00 comes while the first pass still runs.
      jest.advanceTimersByTime(40 * 60_000);
      expect(passes).toHaveLength(1);

      const failure = new YurucommuRetentionError(
        "media_blob_deletion",
        new Error("disk error"),
      );
      passes[0]!.reject(failure);
      await settle();
      expect(logged).toHaveBeenCalledWith(
        "[yurumeet-docker] scheduled retention failed",
        { step: "media_blob_deletion", error: failure },
      );

      jest.advanceTimersByTime(60 * 60_000);
      expect(passes).toHaveLength(2);
      passes[1]!.resolve();
      await settle();

      stop();
      jest.advanceTimersByTime(3 * 60 * 60_000);
      expect(passes).toHaveLength(2);
    } finally {
      stop();
      logged.mockRestore();
      jest.useRealTimers();
    }
  });

  test("the server runs every retention step on its SQLite database and file storage", async () => {
    const root = await makeTempDir(
      "yurumeet-retention-",
      bindingTestScratchRoot(),
    );
    const dbPath = path.join(root, "test.db");
    const storageDir = path.join(root, "storage");
    const distDir = path.join(root, "dist");
    const migrationsDir = path.resolve(
      import.meta.dir,
      "../../node_modules/@takosjp/yurucommu-core/migrations",
    );
    await mkdir(distDir, { recursive: true });
    await mkdir(path.join(storageDir, "uploads"), { recursive: true });
    await runMigrations(dbPath, migrationsDir);

    const origin = "https://meet.example.test";
    const owner = `${origin}/ap/users/owner`;
    const old = "2026-01-01T00:00:00.000Z";
    const file = (name: string) => path.join(storageDir, "uploads", name);
    const ids = {
      story: "1".repeat(64),
      staged: "2".repeat(64),
      attempt: "3".repeat(64),
    };
    const db = new BunSqliteDatabase(dbPath);
    db.exec("PRAGMA busy_timeout = 5000");
    const run = (sql: string, ...values: (string | number)[]) =>
      db.prepare(sql).run(...values);
    const addActor = (name: string, deletedAt: string | null = null) => {
      const id = `${origin}/ap/users/${name}`;
      db.prepare(
        `INSERT INTO actors (ap_id, preferred_username, inbox, outbox,
           followers_url, following_url, public_key_pem, private_key_pem,
           deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'private', ?)`,
      ).run(
        id,
        name,
        `${id}/inbox`,
        `${id}/outbox`,
        `${id}/followers`,
        `${id}/following`,
        `${name}-key`,
        deletedAt,
      );
      return id;
    };
    const addAttempt = (id: string) => {
      run(
        "INSERT INTO media_upload_attempts (id, r2_key, uploader_ap_id, public_key_pem, phase) VALUES (?, ?, ?, 'owner-key', 'putting')",
        id,
        `uploads/${id}.jpg`,
        owner,
      );
      run(
        "UPDATE media_upload_attempts SET phase = 'cleanup' WHERE id = ?",
        id,
      );
    };
    const addUpload = (id: string) =>
      run(
        "INSERT INTO media_uploads (id, r2_key, uploader_ap_id, content_type, size) VALUES (?, ?, ?, 'image/jpeg', 1)",
        id,
        `uploads/${id}.jpg`,
        owner,
      );

    for (const id of Object.values(ids))
      await writeFile(file(`${id}.jpg`), "x");
    addActor("owner");

    // An expired story with its picture.
    addUpload(ids.story);
    run(
      "INSERT INTO objects (ap_id, type, attributed_to, attachments_json, end_time) VALUES (?, 'Story', ?, ?, ?)",
      `${origin}/ap/objects/story`,
      owner,
      JSON.stringify({ attachment: { r2_key: `uploads/${ids.story}.jpg` } }),
      old,
    );
    // An upload that no post used within seven days.
    addAttempt(ids.staged);
    addUpload(ids.staged);
    run(
      "INSERT INTO media_upload_lifetimes (r2_key, upload_id, uploader_ap_id, public_key_pem, created_at, expires_at) VALUES (?, ?, ?, 'owner-key', ?, '2026-01-08T00:00:00.000Z')",
      `uploads/${ids.staged}.jpg`,
      ids.staged,
      owner,
      old,
    );
    run("DELETE FROM media_upload_attempts WHERE id = ?", ids.staged);
    // An upload whose request was lost after the file was written.
    addAttempt(ids.attempt);
    // An account that was deleted long ago, and a deletion that was interrupted.
    addActor("former", old);
    const leaving = addActor("leaving");
    run(
      "UPDATE actors SET takos_user_id = 'takos:tsub_leaving' WHERE ap_id = ?",
      leaving,
    );
    const storage = await createSafeLocalStorage(storageDir);
    for (const key of [
      "hosted/tsub_leaving/demo/index.html",
      "hosted/tsub_leaving/demo/assets/app.js",
      "hosted/tsub_leaving2/demo/index.html",
    ]) {
      await storage.put(key, key, { contentType: "text/html" });
    }
    run(
      "INSERT INTO account_deletions (id, root_actor_ap_id, root_public_key_pem, worker_token, lease_expires_at) VALUES ('deletion', ?, 'leaving-key', 'lost', ?)",
      leaving,
      old,
    );
    run(
      "INSERT INTO account_deletion_targets (actor_ap_id, operation_id, public_key_pem, followers_url, delete_activity_ap_id) VALUES (?, 'deletion', 'leaving-key', ?, ?)",
      leaving,
      `${leaving}/followers`,
      `${origin}/ap/activities/delete-leaving`,
    );
    run(
      "INSERT INTO remote_actor_fetch_failures (actor_ap_id, kind, reason, updated_at) VALUES ('https://remote.invalid/users/gone', 'gone', 'fetch_not_ok', ?)",
      old,
    );
    // A private community that still has a follower on another server.
    const group = `${origin}/ap/groups/private`;
    run(
      "INSERT INTO communities (ap_id, preferred_username, name, inbox, outbox, followers_url, visibility, public_key_pem, private_key_pem, created_by) VALUES (?, 'private', 'Private', ?, ?, ?, 'private', 'key', 'key', ?)",
      group,
      `${group}/inbox`,
      `${group}/outbox`,
      `${group}/followers`,
      owner,
    );
    run(
      "INSERT INTO follows (follower_ap_id, following_ap_id, status, activity_ap_id) VALUES ('https://remote.invalid/users/member', ?, 'accepted', 'https://remote.invalid/follows/1')",
      group,
    );
    // Work whose queue message was lost in an earlier process.
    const activity = `${origin}/ap/activities/post`;
    run(
      "INSERT INTO activities (ap_id, type, actor_ap_id, raw_json, direction) VALUES (?, 'Create', ?, '{}', 'outbound')",
      activity,
      owner,
    );
    run(
      "INSERT INTO delivery_fanouts (id, activity_ap_id, kind, target_ap_id, created_at, updated_at) VALUES ('fanout', ?, 'followers', ?, ?, ?)",
      activity,
      owner,
      old,
      old,
    );
    run(
      "INSERT INTO delivery_queue (id, activity_ap_id, inbox_url, next_attempt_at, created_at) VALUES ('endpoint', ?, 'https://remote.invalid/inbox', ?, ?)",
      activity,
      old,
      old,
    );
    run(
      "INSERT INTO delivery_resolutions (id, activity_ap_id, recipient_actor_ap_id, next_attempt_at, created_at, updated_at) VALUES ('resolution', ?, 'https://remote.invalid/users/friend', ?, ?, ?)",
      activity,
      old,
      old,
      old,
    );
    run(
      "INSERT INTO notification_pushers (id, actor_ap_id, product, app_id, pushkey, pushkey_hash, gateway_url) VALUES ('pusher', ?, 'yurucommu', 'app', 'key', 'hash', 'https://push.invalid/')",
      owner,
    );
    run(
      "INSERT INTO inbox (actor_ap_id, activity_ap_id) VALUES (?, ?)",
      owner,
      activity,
    );

    const probe = Bun.serve({ port: 0, fetch: () => new Response() });
    const port = probe.port;
    await probe.stop(true);
    const server = Bun.spawn(
      [process.execPath, path.resolve(import.meta.dir, "server.ts")],
      {
        env: {
          PATH: process.env.PATH ?? "",
          PORT: String(port),
          APP_URL: origin,
          DATABASE_PATH: dbPath,
          STORAGE_PATH: storageDir,
          ASSETS_PATH: distDir,
          MIGRATIONS_PATH: migrationsDir,
          ENCRYPTION_KEY: VALID_HEX_64,
          YURUCOMMU_SESSION_HASH_SALT: VALID_SALT,
          AUTH_PASSWORD_HASH: "bootstrap-secret-value",
          YURUCOMMU_ENABLE_LOCAL_DELIVERY_QUEUE: "true",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const output = Promise.all([
      new Response(server.stdout).text(),
      new Response(server.stderr).text(),
    ]);
    const count = (sql: string) =>
      (db.prepare(`SELECT count(*) AS n FROM ${sql}`).get() as { n: number }).n;
    const leftWork = () =>
      Object.entries({
        interruptedDeletions: count("account_deletions"),
        stories: count("objects"),
        formerAccounts: count("actors WHERE preferred_username = 'former'"),
        fetchFailures: count("remote_actor_fetch_failures"),
        uploadRecords: count("media_uploads"),
        uploadAttempts: count("media_upload_attempts"),
        fileDeletionJobs: count("media_blob_deletion_jobs"),
        privateCommunityFollows: count("follows"),
        unsentFanouts: count("delivery_fanouts WHERE status = 'pending'"),
        unsentDeliveries: count(
          "delivery_queue WHERE id = 'endpoint' AND status = 'pending'",
        ),
        unsentResolutions: count(
          "delivery_resolutions WHERE id = 'resolution' AND status = 'pending'",
        ),
        unsentPushes: count("notification_push_jobs WHERE status = 'pending'"),
      }).filter(([, left]) => left > 0);
    try {
      const deadline = Date.now() + 20_000;
      while (leftWork().length > 0 && Date.now() < deadline) {
        await Bun.sleep(50);
      }
    } finally {
      server.kill("SIGTERM");
    }
    const exitCode = await server.exited;
    const logs = (await output).join("\n");

    expect(leftWork(), logs).toEqual([]);
    expect(count("activities WHERE type = 'Reject'")).toBe(1);
    for (const id of Object.values(ids)) {
      expect(existsSync(file(`${id}.jpg`))).toBe(false);
    }
    // The apps of the deleted account are gone, and nobody else's.
    expect((await storage.list!("hosted/", 10)).keys).toEqual([
      "hosted/tsub_leaving2/demo/index.html",
    ]);
    expect(logs).not.toContain("scheduled retention failed");
    expect(exitCode).toBe(0);
    db.close();
  }, 30_000);
});
