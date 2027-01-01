import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const moduleDir = join(repo, "deploy/takoform-edge-v2");

type AppliedResource = {
  address: string;
  values: { name: string; output_json?: string; spec: unknown };
};

function tofu(...args: string[]): string {
  const result = spawnSync("tofu", [`-chdir=${moduleDir}`, ...args], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (!result.stdout) throw new Error(result.stderr);
  return result.stdout;
}

/** The state of the module after an apply against a Host that names queues. */
function applyModule(): Map<string, AppliedResource["values"]> {
  tofu("init", "-backend=false", "-input=false", "-lockfile=readonly");
  const events = tofu(
    "test",
    "-json",
    "-verbose",
    "-filter=tests/queue-names.tftest.hcl",
  )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const state = events.find((event) => event.type === "test_state")?.test_state;
  if (!state) throw new Error(JSON.stringify(events, null, 2));
  return new Map(
    (state.values.root_module.resources as AppliedResource[]).map(
      ({ address, values }) => [address, values],
    ),
  );
}

test("the published Worker handles both queues under the names that the Host chose", async () => {
  const applied = applyModule();
  const resource = (address: string) => {
    const values = applied.get(address);
    if (!values) throw new Error(`${address} was not applied`);
    return values;
  };
  const queueName = (address: string) =>
    JSON.parse(resource(address).output_json!).queueName as string;
  const hostQueueNames = {
    deliveryQueue: queueName("edge_queue.delivery"),
    deliveryDlq: queueName("edge_queue.delivery_dlq"),
  };
  const queueResourceNames = {
    deliveryQueue: resource("edge_queue.delivery").name,
    deliveryDlq: resource("edge_queue.delivery_dlq").name,
  };
  // Four different names: the check below means nothing if any two agree.
  expect(
    new Set([
      ...Object.values(hostQueueNames),
      ...Object.values(queueResourceNames),
    ]).size,
  ).toBe(4);

  const scratch = await mkdtemp(join(tmpdir(), "edge-v2-queue-"));
  try {
    const modulePath = join(scratch, "module.json");
    await writeFile(
      modulePath,
      JSON.stringify({
        worker: resource("edge_worker.worker").spec,
        hostQueueNames,
        queueResourceNames,
        consumers: {
          delivery: resource("edge_queue_consumer.delivery").spec,
          deliveryDlq: resource("edge_queue_consumer.delivery_dlq").spec,
        },
      }),
    );
    const child = spawnSync(
      "node",
      [
        join(repo, "scripts/takoform-edge-v2-queue-child.mjs"),
        join(moduleDir, "artifacts/takos-worker.js"),
        modulePath,
      ],
      { encoding: "utf8", timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
    );
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toBe("ok\n");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}, 180_000);
