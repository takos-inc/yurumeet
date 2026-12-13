import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { build, stop } from "esbuild";

const repositoryRoot = resolve(import.meta.dir, "..");
const generatedEntry = join(
  repositoryRoot,
  "dist/takoform-edge-v1.generated.ts",
);
const legacyWorker = join(repositoryRoot, "dist/takos-worker.js");

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function run(command: string[]): Promise<string> {
  const child = Bun.spawn(command, {
    cwd: repositoryRoot,
    env: { ...process.env, NODE_ENV: undefined },
    stdout: "pipe",
    stderr: "inherit",
  });
  const output = await new Response(child.stdout).text();
  if ((await child.exited) !== 0) {
    throw new Error(`Command failed: ${command.join(" ")}`);
  }
  return output.trim();
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  if (args.length !== 2 || args[0] !== "--out-dir") {
    throw new Error(
      "Usage: bun scripts/build-takoform-edge-v1-worker.ts --out-dir <new-absolute-directory-outside-checkout>",
    );
  }
  const outDir = resolve(args[1]!);
  const relativeToRepo = relative(repositoryRoot, outDir);
  if (
    !isAbsolute(args[1]!) ||
    relativeToRepo === "" ||
    !(relativeToRepo === ".." || relativeToRepo.startsWith(`..${sep}`))
  ) {
    throw new Error(
      "The candidate output must be an absolute path outside the checkout",
    );
  }
  const parent = dirname(outDir);
  if ((await realpath(parent)) !== parent) {
    throw new Error("The candidate output path must not traverse a symlink");
  }
  // mkdir without recursive mode atomically refuses a preexisting directory,
  // symlink, or artifact. A candidate never replaces previously built bytes.
  await mkdir(outDir);

  // Keep the release/default Worker build untouched. This opt-in candidate is
  // composed from its exact freshly built bytes and the Edge v1 ABI adapter.
  await run(["bun", "run", "build:takos-worker"]);
  const legacyBytes = await readFile(legacyWorker);
  await writeFile(
    generatedEntry,
    'import worker from "./takos-worker.js";\n' +
      'import { createTakoformEdgeV1WorkerEntry } from "../scripts/takoform-edge-v1-bindings.ts";\n' +
      "export default createTakoformEdgeV1WorkerEntry(worker);\n",
    { flag: "wx" },
  );
  try {
    await build({
      entryPoints: [generatedEntry],
      outfile: join(outDir, "index.mjs"),
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2022",
      conditions: ["workerd", "worker", "browser"],
      external: ["cloudflare:*", "node:*"],
    });
  } finally {
    stop();
    await rm(generatedEntry).catch(() => undefined);
  }
  const artifact = await readFile(join(outDir, "index.mjs"));
  const manifest = {
    kind: "yurumeet.local-takoform-edge-v1-candidate@v1",
    sourceBaseCommit: await run(["git", "rev-parse", "HEAD"]),
    sourceTreeDirty: (await run(["git", "status", "--porcelain"])) !== "",
    adapterSha256: sha256(
      await readFile(
        join(repositoryRoot, "scripts/takoform-edge-v1-bindings.ts"),
      ),
    ),
    builderSha256: sha256(await readFile(import.meta.filename)),
    artifact: "index.mjs",
    sha256: sha256(artifact),
    bytes: artifact.byteLength,
    legacyWorkerSha256: sha256(legacyBytes),
    legacyWorkerBytes: legacyBytes.byteLength,
  };
  await writeFile(
    join(outDir, "candidate-manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
  );
  console.log(JSON.stringify({ outDir, ...manifest }));
}

if (import.meta.main) await main();
