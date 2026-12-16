import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

// Opt in only for per-test binding state. The normal Worker build, migration
// sources and release commands keep their existing locations.
export function bindingTestScratchRoot(): string | undefined {
  const root = process.env.YURUMEET_TEST_BINDINGS_TMPDIR;
  if (root !== undefined && !isAbsolute(root)) {
    throw new Error("Native test scratch must be an absolute path");
  }
  return root;
}

// Each smoke already disposes workerd before removing this directory.
// Keep every database ID and the original in-memory routing topology.
export async function nativeSmokeStorage(prefix: string) {
  const scratch = bindingTestScratchRoot();
  const rootPath = await mkdtemp(join(scratch ?? tmpdir(), prefix));
  if (!scratch) return { rootPath };
  // Miniflare otherwise puts Cache, KV and R2 metadata outside this
  // disposable fixture even when rootPath and d1Persist are both set.
  return {
    rootPath,
    d1Persist: join(rootPath, "d1"),
    cachePersist: join(rootPath, "cache"),
    kvPersist: join(rootPath, "kv"),
    r2Persist: join(rootPath, "r2"),
  };
}
