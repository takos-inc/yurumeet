import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

const names = ["@takosjp/yurucommu-api", "@takosjp/yurucommu-core"];
const expectedSuffix = {
  "4.3.0": [
    "0040_delivery_endpoint_recovery.sql",
    "0041_call_sessions_actor_scope.sql",
  ],
  "4.3.1": [
    "0040_delivery_endpoint_recovery.sql",
    "0041_call_sessions_actor_scope.sql",
    "0042_scoped_media_staged_references.sql",
    "0043_takosumi_oidc_issuer.sql",
  ],
  "4.3.2": [
    "0040_delivery_endpoint_recovery.sql",
    "0041_call_sessions_actor_scope.sql",
    "0042_scoped_media_staged_references.sql",
    "0043_takosumi_oidc_issuer.sql",
  ],
  "4.3.4": [
    "0040_delivery_endpoint_recovery.sql",
    "0041_call_sessions_actor_scope.sql",
    "0042_scoped_media_staged_references.sql",
    "0043_takosumi_oidc_issuer.sql",
  ],
  "4.3.5": [
    "0040_delivery_endpoint_recovery.sql",
    "0041_call_sessions_actor_scope.sql",
    "0042_scoped_media_staged_references.sql",
    "0043_takosumi_oidc_issuer.sql",
    "0044_former_recipient_names.sql",
  ],
  "4.3.6": [
    "0040_delivery_endpoint_recovery.sql",
    "0041_call_sessions_actor_scope.sql",
    "0042_scoped_media_staged_references.sql",
    "0043_takosumi_oidc_issuer.sql",
    "0044_former_recipient_names.sql",
  ],
  "4.3.7": [
    "0040_delivery_endpoint_recovery.sql",
    "0041_call_sessions_actor_scope.sql",
    "0042_scoped_media_staged_references.sql",
    "0043_takosumi_oidc_issuer.sql",
    "0044_former_recipient_names.sql",
  ],
  "4.3.8": [
    "0040_delivery_endpoint_recovery.sql",
    "0041_call_sessions_actor_scope.sql",
    "0042_scoped_media_staged_references.sql",
    "0043_takosumi_oidc_issuer.sql",
    "0044_former_recipient_names.sql",
  ],
  "4.3.9": [
    "0040_delivery_endpoint_recovery.sql",
    "0041_call_sessions_actor_scope.sql",
    "0042_scoped_media_staged_references.sql",
    "0043_takosumi_oidc_issuer.sql",
    "0044_former_recipient_names.sql",
  ],
};
export const CORE_431_CANDIDATE_MIGRATION_SHA256 = {
  "0042_scoped_media_staged_references.sql":
    "cce73b16d10b071afe37feeb1ab1d7694e9d28cd3a8180372e2e0899bd2a90d6",
  "0043_takosumi_oidc_issuer.sql":
    "ab4b6be5717d869d99b6f54d27486578845db8177740757d3c4706a876fc2223",
};
export const CORE_435_CANDIDATE_MIGRATION_SHA256 = {
  ...CORE_431_CANDIDATE_MIGRATION_SHA256,
  "0044_former_recipient_names.sql":
    "3ebbd26613e0f5fe3a49cd37d8d4860e93de265fffaee58b2093f978341e139f",
};

// The reviewed migrations a release ships after the 40 files of Core 4.3.0.
export function candidateMigrationSha256(version) {
  if (version === "4.3.0") return {};
  return ["4.3.5", "4.3.6", "4.3.7", "4.3.8", "4.3.9"].includes(version)
    ? CORE_435_CANDIDATE_MIGRATION_SHA256
    : CORE_431_CANDIDATE_MIGRATION_SHA256;
}

// Only source, frozen registry lock, and the packages used by the build choose
// the schema mode. No CLI argument, environment variable or target setting can
// claim that an older bundle is a newer Worker.
export function selectCoreReleaseSchemaMode({
  packageJson,
  lock,
  installed,
  migrations,
  migrationDigests,
}) {
  const versions = [];
  for (const name of names) {
    const spec = packageJson?.dependencies?.[name];
    const lockSpec = lock?.workspaces?.[""]?.dependencies?.[name];
    const pin = lock?.packages?.[name];
    const version =
      typeof pin?.[0] === "string" && pin[0].startsWith(`${name}@`)
        ? pin[0].slice(name.length + 1)
        : undefined;
    if (
      typeof spec !== "string" ||
      spec !== lockSpec ||
      !/^\^4\.3\.[0-24-9]$/u.test(spec) ||
      !Object.hasOwn(expectedSuffix, version ?? "") ||
      installed?.[name] !== version ||
      Number(spec.slice(5)) > Number(version.slice(4)) ||
      typeof pin[3] !== "string" ||
      !pin[3].startsWith("sha512-")
    )
      throw new Error(
        "Core/API source, registry lock, installed package and supported schema release disagree",
      );
    versions.push(version);
  }
  const candidateMigrations = candidateMigrationSha256(versions[0]);
  if (
    versions[0] !== versions[1] ||
    !Array.isArray(migrations) ||
    migrations.length !== 40 + Object.keys(candidateMigrations).length ||
    migrations.slice(-expectedSuffix[versions[0]].length).join("\n") !==
      expectedSuffix[versions[0]].join("\n")
  )
    throw new Error(
      "Core/API release or installed migration sequence is incomplete",
    );
  if (
    Object.entries(candidateMigrations).some(
      ([name, sha256]) => migrationDigests?.[name] !== sha256,
    )
  )
    throw new Error(
      `Core ${versions[0]} migration SQL differs from the reviewed candidate bytes`,
    );
  return versions[0];
}

export function currentCoreReleaseSchemaMode(repo) {
  const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
  const root = join(repo, "node_modules", "@takosjp");
  const installed = Object.fromEntries(
    names.map((name) => {
      const path = join(root, name.split("/")[1], "package.json");
      return [name, existsSync(path) ? readJson(path).version : undefined];
    }),
  );
  const migrationDir = join(root, "yurucommu-core", "migrations");
  const migrations = existsSync(migrationDir)
    ? readdirSync(migrationDir)
        .filter((name) => /^\d{4}_.+\.sql$/u.test(name))
        .sort()
    : [];
  return selectCoreReleaseSchemaMode({
    packageJson: readJson(join(repo, "package.json")),
    lock: Bun.JSONC.parse(readFileSync(join(repo, "bun.lock"), "utf8")),
    installed,
    migrations,
    migrationDigests: Object.fromEntries(
      migrations
        .filter((name) =>
          Object.hasOwn(CORE_435_CANDIDATE_MIGRATION_SHA256, name),
        )
        .map((name) => [
          name,
          createHash("sha256")
            .update(readFileSync(join(migrationDir, name)))
            .digest("hex"),
        ]),
    ),
  });
}

// A code-only release captures a still-serving predecessor. It has no trusted
// proof that the 4.3.0 writer was stopped before 0042/0043, and its D1 reads
// are not atomic with that writer. A caller-provided flag cannot close this
// boundary. Use an owner activation path with independently verified writer
// quiescence before enabling the first Worker built on 4.3.1 or later.
export function requireCodeOnlyWriterBoundary(mode) {
  if (mode === "4.3.0") return;
  throw new Error(
    `Core ${mode} code-only release is blocked: no trusted proof that the prior 4.3.0 writer was stopped before migrations 0042/0043; use an owner activation path with verified writer quiescence`,
  );
}
