import { afterAll } from "bun:test";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { generateSchemaBundle } from "./generate-schema-bundle.ts";

// The v4.3.0 REST adapter and prefix-32 repair belong to a historical
// deployment. Test their real package bytes even when the app has moved on.
// This file is never imported by a deployment command.
export async function native430Fixture(appRoot: string) {
  const root = mkdtempSync(join(tmpdir(), "native-core-430-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(appRoot, "scripts/fixtures/native-430");
  const copy = (from: string, relative: string) => {
    const target = join(root, relative);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(from, target);
  };
  for (const name of ["bun.lock", "package.json"]) copy(join(dir, name), name);
  for (const relative of [
    "scripts/check-core-release.mjs",
    "scripts/generate-schema-bundle.ts",
    "deploy/takoform/migrations/takoform-overrides/0003_activity_remote_object_edges.sql",
  ])
    copy(join(appRoot, relative), relative);
  const pins = (base: string) =>
    (
      Bun.JSONC.parse(readFileSync(join(base, "bun.lock"), "utf8")) as {
        packages: Record<string, [string, string, unknown, string]>;
      }
    ).packages;
  const historical = pins(root);
  const active = pins(appRoot);
  for (const component of ["core", "api"]) {
    const name = "@takosjp/yurucommu-" + component;
    const alias = "test-historical-" + component;
    const source = join(appRoot, "node_modules", alias);
    const manifest = JSON.parse(
      readFileSync(join(source, "package.json"), "utf8"),
    );
    if (
      manifest.name !== name ||
      manifest.version !== "4.3.0" ||
      active[alias]?.[0] !== name + "@4.3.0" ||
      historical[name]?.[0] !== active[alias][0] ||
      !historical[name][3]?.startsWith("sha512-") ||
      historical[name][3] !== active[alias][3]
    )
      throw new Error(
        "Native schema fixture expects verified 4.3.0 package inputs",
      );
    const destination = join("node_modules", name);
    copy(join(source, "package.json"), join(destination, "package.json"));
    if (component === "core") {
      cpSync(
        join(source, "migrations"),
        join(root, destination, "migrations"),
        { recursive: true },
      );
      const runner = "scripts/apply-takosumi-migrations.ts";
      copy(join(source, runner), join(destination, runner));
    }
  }
  const bundle = await generateSchemaBundle(root);
  if (
    createHash("sha256").update(bundle).digest("hex") !==
    "d466743c90ee8cfd34432ed3318c9b6f57030ae6121b348a7f98cd524181bc7b"
  )
    throw new Error(
      "Native schema fixture no longer matches the 40-file release",
    );
  writeFileSync(
    join(root, "deploy/takoform/migrations/schema-bundle.json"),
    bundle,
  );
  return root;
}
