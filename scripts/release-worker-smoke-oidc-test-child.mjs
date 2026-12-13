// Test-only seam for the OIDC fault injection. The public release smoke still
// runs all five native stages through smoke-release-worker.mjs.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { unstable_readConfig } from "wrangler";

import { qualifyStorageRestore } from "./release-storage-restore.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const [artifactArgument, expectedDigest] = process.argv.slice(2);
if (
  process.argv.length !== 4 ||
  !artifactArgument ||
  !/^sha256:[0-9a-f]{64}$/.test(expectedDigest ?? "")
) {
  throw new Error(
    "usage: node scripts/release-worker-smoke-oidc-test-child.mjs <worker.js> sha256:<digest>",
  );
}

const artifactPath = resolve(process.cwd(), artifactArgument);
if (!statSync(artifactPath).isFile()) {
  throw new Error(`${artifactArgument} is not a Worker artifact file`);
}
const artifactSha256 =
  "sha256:" +
  createHash("sha256").update(readFileSync(artifactPath)).digest("hex");
if (artifactSha256 !== expectedDigest) {
  throw new Error(
    `artifact digest ${artifactSha256} does not equal ${expectedDigest}`,
  );
}

const result = await qualifyStorageRestore({
  artifactPath,
  artifactSha256,
  repoRoot,
  authentication: "oidc",
  wranglerConfig: unstable_readConfig(
    { config: resolve(repoRoot, "wrangler.jsonc") },
    { hideWarnings: true },
  ),
});
process.stdout.write(`${JSON.stringify({ status: result.status })}\n`);
