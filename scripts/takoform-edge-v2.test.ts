import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertPublicHttpsArtifactUrl,
  EDGE_V2_ARTIFACT_FORM_URLS,
  EDGE_V2_WORKER_ENTRYPOINT,
  edgeV2Migrations,
  prepareTakoformEdgeV2Publication,
} from "./prepare-takoform-edge-v2-artifacts.ts";

const schemaPath = new URL(
  "../deploy/takoform/migrations/schema-bundle.json",
  import.meta.url,
);
const edgeArtifactDir = new URL(
  "../deploy/takoform-edge-v2/artifacts/",
  import.meta.url,
);

const publishedWorker = JSON.parse(
  await readFile(new URL("worker-manifest.json", edgeArtifactDir), "utf8"),
);
const payloadUrl = new URL(publishedWorker.files[0].url);
const payloadBase = new URL(".", payloadUrl).href;

test("rejects a branch name before producing a release manifest", async () => {
  const root = await mkdtemp(join(tmpdir(), "edge-v2-branch-"));
  try {
    await expect(
      prepareTakoformEdgeV2Publication(
        join(root, "output"),
        "https://raw.githubusercontent.com/takos-inc/yurumeet/main/deploy/takoform-edge-v2/artifacts/",
      ),
    ).rejects.toThrow("immutable commit");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects non-public or redirect-unsafe artifact URLs per Edge 2.0.0 rules", () => {
  expect(
    assertPublicHttpsArtifactUrl(`${payloadBase}worker-manifest.json`).href,
  ).toBe(`${payloadBase}worker-manifest.json`);

  for (const invalid of [
    "http://yurumeet.com/worker-manifest.json",
    "https://yurumeet.com:443/worker-manifest.json",
    "https://yurumeet.com:8443/worker-manifest.json",
    "https://user:pass@yurumeet.com/worker-manifest.json",
    "https://yurumeet.com/worker-manifest.json?v=1",
    "https://yurumeet.com/worker-manifest.json#frag",
    "https://127.0.0.1/worker-manifest.json",
    "https://localhost/worker-manifest.json",
    "https://artifacts.localhost/worker-manifest.json",
    "https://artifacts.example/worker-manifest.json",
    "https://artifacts.invalid/worker-manifest.json",
    "https://artifacts.test/worker-manifest.json",
    "https://artifacts.local/worker-manifest.json",
    "https://artifacts.internal/worker-manifest.json",
    "https://intranet/worker-manifest.json",
  ]) {
    expect(() => assertPublicHttpsArtifactUrl(invalid)).toThrow();
  }
});

test("prepareTakoformEdgeV2Publication emits exact Worker/2.0.0 and SQLiteMigration/2.0.0 manifests", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "yurumeet-edge-v2-test-"));
  const workerFixture = join(scratch, "fixture-worker.js");
  const output = join(scratch, "release");
  try {
    await writeFile(
      workerFixture,
      'export default { async fetch() { return new Response("ok"); } };\n',
      "utf8",
    );
    const result = await prepareTakoformEdgeV2Publication(
      output,
      payloadBase,
      new URL(`file://${workerFixture}`),
      schemaPath,
    );

    expect(result.forms).toEqual(EDGE_V2_ARTIFACT_FORM_URLS);
    expect(result.forms.worker).toBe(
      "https://edge.forms.takoform.com/forms/Worker/2.0.0/",
    );
    expect(result.forms.schema).toBe(
      "https://edge.forms.takoform.com/forms/SQLiteMigration/2.0.0/",
    );

    expect(result.files.slice(-2).map((file) => file.path)).toEqual([
      "worker-manifest.json",
      "schema-manifest.json",
    ]);

    const workerManifestBytes = await readFile(
      join(output, "worker-manifest.json"),
    );
    const schemaManifestBytes = await readFile(
      join(output, "schema-manifest.json"),
    );
    expect(createHash("sha256").update(workerManifestBytes).digest("hex")).toBe(
      result.artifacts.worker.sha256,
    );
    expect(createHash("sha256").update(schemaManifestBytes).digest("hex")).toBe(
      result.artifacts.schema.sha256,
    );

    const workerManifest = JSON.parse(workerManifestBytes.toString("utf8"));
    expect(Object.keys(workerManifest).sort()).toEqual(["entrypoint", "files"]);
    expect(workerManifest.entrypoint).toBe(EDGE_V2_WORKER_ENTRYPOINT);
    expect(workerManifest.files).toEqual([
      {
        path: EDGE_V2_WORKER_ENTRYPOINT,
        url: `${payloadBase}${EDGE_V2_WORKER_ENTRYPOINT}`,
        sha256: createHash("sha256")
          .update(await readFile(workerFixture))
          .digest("hex"),
        moduleType: "esm",
      },
    ]);

    const schemaManifest = JSON.parse(schemaManifestBytes.toString("utf8"));
    expect(Object.keys(schemaManifest)).toEqual(["files"]);
    expect(schemaManifest.files.length).toBeGreaterThanOrEqual(30);
    let previousPath = "";
    for (const file of schemaManifest.files) {
      expect(Object.keys(file).sort()).toEqual(["path", "sha256", "url"]);
      expect(file.path).toMatch(/^migrations\/.+\.sql$/u);
      if (previousPath !== "") {
        expect(previousPath < file.path).toBe(true);
      }
      previousPath = file.path;
      const bytes = await readFile(join(output, file.path));
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(
        file.sha256,
      );
    }

    const variablesTf = await readFile(
      new URL("../deploy/takoform-edge-v2/variables.tf", import.meta.url),
      "utf8",
    );
    expect(variablesTf).toContain(result.tfvars.schema_manifest_sha256);

    const committedWorkerBytes = await readFile(
      new URL(
        "../deploy/takoform-edge-v2/artifacts/takos-worker.js",
        import.meta.url,
      ),
    );
    const committedWorkerManifestBytes = await readFile(
      new URL(
        "../deploy/takoform-edge-v2/artifacts/worker-manifest.json",
        import.meta.url,
      ),
    );
    const committedWorkerManifest = JSON.parse(
      committedWorkerManifestBytes.toString("utf8"),
    );
    expect(committedWorkerManifest.files[0]?.sha256).toBe(
      createHash("sha256").update(committedWorkerBytes).digest("hex"),
    );
    expect(variablesTf).toContain(
      createHash("sha256").update(committedWorkerManifestBytes).digest("hex"),
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

function checkGitBytes(commit: string, file: string, bytes: Buffer) {
  expect(commit).toMatch(/^[0-9a-f]{40}$/u);
  const git = spawnSync(
    "git",
    ["show", `${commit}:deploy/takoform-edge-v2/artifacts/${file}`],
    {
      cwd: new URL("../", import.meta.url),
      timeout: 10_000,
      maxBuffer: 17 * 1024 * 1024,
    },
  );
  expect(git.error).toBeUndefined();
  expect(git.status, `missing Git object for ${file} at ${commit}`).toBe(0);
  expect(git.stdout.equals(bytes), `payload differs from Git for ${file}`).toBe(
    true,
  );
}

test("checked-in Edge v2 descriptors pin every payload byte to one immutable commit", async () => {
  const workerBytes = await readFile(
    new URL("worker-manifest.json", edgeArtifactDir),
  );
  const schemaBytes = await readFile(
    new URL("schema-manifest.json", edgeArtifactDir),
  );
  const worker = JSON.parse(workerBytes.toString("utf8")) as {
    files: { path: string; url: string; sha256: string }[];
  };
  const schema = JSON.parse(schemaBytes.toString("utf8")) as {
    files: { path: string; url: string; sha256: string }[];
  };
  const allFiles = [...worker.files, ...schema.files];
  const commitPins = new Set<string>();

  for (const file of allFiles) {
    expect(file.url).toBe(payloadBase + file.path);
    expect(new URL(file.url).origin).toBe("https://raw.githubusercontent.com");
    const commit = new URL(file.url).pathname.match(
      /^\/takos-inc\/yurumeet\/([a-f0-9]{40})\/deploy\/takoform-edge-v2\/artifacts\//u,
    )?.[1];
    expect(commit).toBeDefined();
    commitPins.add(commit!);
    expect(file.path).toMatch(
      /^(?:takos-worker[.]js|migrations\/[0-9]{4}_[a-z0-9_-]+[.]sql)$/u,
    );
    const payload = await readFile(new URL(file.path, edgeArtifactDir));
    checkGitBytes(commit!, file.path, payload);
    expect(createHash("sha256").update(payload).digest("hex")).toBe(
      file.sha256,
    );
  }

  expect(commitPins.size).toBe(1);
  const variablesTf = await readFile(
    new URL("../deploy/takoform-edge-v2/variables.tf", import.meta.url),
    "utf8",
  );
  const fromModule = (name: string) => {
    const blocks = variablesTf.split(`variable "${name}" {`);
    expect(blocks).toHaveLength(2);
    const variable = blocks[1]!.split(/^\}/mu)[0]!;
    const values = [...variable.matchAll(/^\s*default\s*=\s*"([^"]+)"\s*$/gmu)];
    expect(values).toHaveLength(1);
    return values[0]![1]!;
  };
  const source = fromModule("worker_manifest_url").match(
    /^https:\/\/raw\.githubusercontent\.com\/takos-inc\/yurumeet\/([a-f0-9]{40})\/deploy\/takoform-edge-v2\/artifacts\/worker-manifest\.json$/u,
  );
  expect(source).not.toBeNull();
  const descriptor = source![1]!;
  for (const [kind, bytes] of [
    ["worker", workerBytes],
    ["schema", schemaBytes],
  ] as const) {
    const file = `${kind}-manifest.json`;
    expect(fromModule(`${kind}_manifest_url`)).toBe(
      `https://raw.githubusercontent.com/takos-inc/yurumeet/${descriptor}/deploy/takoform-edge-v2/artifacts/${file}`,
    );
    expect(fromModule(`${kind}_manifest_sha256`)).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
    checkGitBytes(descriptor, file, bytes);
  }
});

test("rejects worker bundles with BOM or proprietary cloudflare:* imports", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "yurumeet-edge-v2-bad-"));
  try {
    const bomWorker = join(scratch, "bom.js");
    await writeFile(
      bomWorker,
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from("export default {};\n"),
      ]),
    );
    await expect(
      prepareTakoformEdgeV2Publication(
        join(scratch, "out-bom"),
        payloadBase,
        new URL(`file://${bomWorker}`),
        schemaPath,
      ),
    ).rejects.toThrow("UTF-8 BOM");

    const cfImportWorker = join(scratch, "cf-import.js");
    await writeFile(
      cfImportWorker,
      'import { RpcTarget } from "cloudflare:workers";\nexport default { RpcTarget };\n',
      "utf8",
    );
    await expect(
      prepareTakoformEdgeV2Publication(
        join(scratch, "out-cf"),
        payloadBase,
        new URL(`file://${cfImportWorker}`),
        schemaPath,
      ),
    ).rejects.toThrow("cloudflare:*");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("deploy/takoform-edge-v2 HCL stays formatted and uses native Edge 2.0.0 resources without v1 shim", async () => {
  const edgeDir = new URL("../deploy/takoform-edge-v2/", import.meta.url);
  for (const file of [
    "main.tf",
    "variables.tf",
    "outputs.tf",
    "tests/defaults.tftest.hcl",
    "tests/module.tftest.hcl",
  ]) {
    const source = await readFile(new URL(file, edgeDir), "utf8");
    const fmt = spawnSync("tofu", ["fmt", "-"], {
      input: source,
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(fmt.error).toBeUndefined();
    expect(fmt.status).toBe(0);
    expect(fmt.stdout).toBe(source);
  }

  const mainTf = await readFile(new URL("main.tf", edgeDir), "utf8");
  expect(mainTf).toContain('source  = "registry.opentofu.org/takos-inc/edge"');
  expect(mainTf).toContain('version = "~> 2.0"');
  expect(mainTf).toContain('resource "edge_worker" "worker"');
  expect(mainTf).toContain('resource "edge_sqlite_migration" "schema"');
  expect(mainTf).toContain('resource "edge_queue" "delivery"');
  expect(mainTf).toContain('resource "edge_cron_trigger" "retention"');
  expect(mainTf).toContain("private_inputs_wo");
  expect(mainTf).toContain("private_inputs_wo_version");
  expect(mainTf).toContain('YURUCOMMU_RUNTIME_LANE = "cloudflare"');
  expect(mainTf).not.toContain("edge_module_worker");
  expect(mainTf).not.toContain("edge_worker_endpoint");
  expect(mainTf).not.toContain("vars_json");

  const migrations = edgeV2Migrations(
    JSON.parse(await readFile(schemaPath, "utf8")),
  );
  const db = new Database(":memory:");
  try {
    db.exec("PRAGMA foreign_keys = ON");
    for (const { sql } of migrations) {
      expect(sql).not.toMatch(/^\s*pragma\b/imu);
      db.transaction(() => db.exec(sql)).immediate();
    }
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    db.close();
  }
});
