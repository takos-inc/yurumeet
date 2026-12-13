import { describe, expect, test } from "bun:test";
import { wrapEdgeQueue } from "@takosjp/yurucommu-core/server";

import {
  adaptTakoformEdgeV1ObjectBucket,
  createTakoformEdgeV1WorkerEntry,
  handleTakoformEdgeV1Queue,
  type TakoformEdgeV1Bindings,
  type TakoformEdgeV1ObjectBucket,
  type TakoformEdgeV1QueueBatch,
} from "./takoform-edge-v1-bindings.ts";

function bucket(
  overrides: Partial<TakoformEdgeV1ObjectBucket> = {},
): TakoformEdgeV1ObjectBucket {
  return {
    head: async () => null,
    get: async () => null,
    put: async () => ({ etag: "etag", size: 0 }),
    delete: async () => {},
    list: async () => ({ objects: [], truncated: false }),
    ...overrides,
  };
}

function edgeBindings(media = bucket()): TakoformEdgeV1Bindings {
  return {
    YURUCOMMU_RUNTIME_LANE: "portable",
    MEDIA: media,
  } as TakoformEdgeV1Bindings;
}

function edgeBatch(
  messages: TakoformEdgeV1QueueBatch["messages"],
  overrides: Partial<TakoformEdgeV1QueueBatch> = {},
): TakoformEdgeV1QueueBatch {
  return {
    batchId: "b1",
    queue: "delivery",
    messages,
    acknowledge: async () => {},
    retry: async () => {},
    acknowledgeAll: async () => {},
    retryAll: async () => {},
    ...overrides,
  };
}

describe("Takoform Edge Form 1.0.0 ObjectBucket adapter", () => {
  test("passes only a view's byte range and fills an omitted prefixes list", async () => {
    let received: unknown;
    const adapted = adaptTakoformEdgeV1ObjectBucket(
      bucket({
        put: async (_key, body) => {
          received = body;
          return { etag: "etag", size: 3 };
        },
      }),
    );
    const backing = Uint8Array.of(9, 1, 2, 3, 9);
    await adapted.put("key", backing.subarray(1, 4), undefined);
    expect(received).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(received as ArrayBuffer)]).toEqual([1, 2, 3]);
    expect((await adapted.list(undefined)).prefixes).toEqual([]);
  });

  test("preserves unknown-length streams and Host errors", async () => {
    const failure = new Error("Host rejected put");
    const stream = new ReadableStream<Uint8Array>();
    const adapted = adaptTakoformEdgeV1ObjectBucket(
      bucket({
        put: async (_key, body, options) => {
          expect(body).toBe(stream);
          expect(options).toEqual({ contentType: "image/png" });
          throw failure;
        },
      }),
    );
    await expect(
      adapted.put("key", stream, { contentType: "image/png" }),
    ).rejects.toBe(failure);
    expect(() => adaptTakoformEdgeV1ObjectBucket(null as never)).toThrow(
      /requires the MEDIA ObjectBucket/,
    );
  });
});

describe("Takoform Edge Form 1.0.0 queue adapter", () => {
  test("the pinned Core producer sends v1 byte bodies and per-message delays", async () => {
    const sent: { body: unknown; delaySeconds?: number }[] = [];
    const producer = wrapEdgeQueue<{ id: number }>({
      send: async (body, options) => {
        sent.push({ body, delaySeconds: options?.delaySeconds });
        return "accepted-1";
      },
      sendBatch: async (messages) => {
        sent.push(...messages);
        return messages.map((_, index) => `accepted-${index + 2}`);
      },
    });
    await producer.send({ id: 1 }, { delaySeconds: 0 });
    await producer.sendBatch(
      [{ body: { id: 2 } }, { body: { id: 3 }, delaySeconds: 5 }],
      { delaySeconds: 2 },
    );
    expect(
      sent.map(({ body }) =>
        JSON.parse(new TextDecoder().decode(body as Uint8Array)),
      ),
    ).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(sent.map(({ delaySeconds }) => delaySeconds)).toEqual([
      undefined,
      2,
      5,
    ]);
  });

  test("encodes a large byte body and awaits ordered durable settlements", async () => {
    const body = new Uint8Array(70_000).fill(0xe7);
    const calls: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const batch = edgeBatch(
      [{ id: "m1", timestampMillis: 1234, attempts: 2, body }],
      {
        acknowledge: async (id) => {
          calls.push(`ack-start:${id}`);
          await gate;
          calls.push(`ack-end:${id}`);
        },
        retry: async (id, delay) => {
          calls.push(`retry:${id}:${delay}`);
        },
        acknowledgeAll: async () => {
          calls.push("ack-all");
        },
      },
    );
    let completed = false;
    const running = handleTakoformEdgeV1Queue(batch, async (legacy) => {
      expect(legacy.batchId).toBe("b1");
      expect(legacy.queue).toBe("delivery");
      expect(legacy.messages[0]?.timestampMillis).toBe(1234);
      expect(legacy.messages[0]?.attempts).toBe(2);
      const encoded = legacy.messages[0]?.body;
      expect(encoded?.encoding).toBe("base64");
      expect(new Uint8Array(Buffer.from(encoded!.data, "base64"))).toEqual(
        body,
      );
      legacy.messages[0]!.acknowledge();
      legacy.messages[0]!.retry({ delaySeconds: 4 });
      legacy.acknowledgeAll();
    }).then(() => {
      completed = true;
    });
    await Promise.resolve();
    expect(completed).toBe(false);
    release();
    await running;
    expect(calls).toEqual([
      "ack-start:m1",
      "ack-end:m1",
      "retry:m1:4",
      "ack-all",
    ]);
  });

  test("propagates settlement rejection after attempting later settlements", async () => {
    const failure = new Error("durable ack failed");
    const calls: string[] = [];
    const batch = edgeBatch(
      [{ id: "m1", timestampMillis: 1, attempts: 1, body: new Uint8Array() }],
      {
        acknowledge: async () => {
          calls.push("ack");
          throw failure;
        },
        retryAll: async () => {
          calls.push("retry-all");
        },
      },
    );
    await expect(
      handleTakoformEdgeV1Queue(batch, async (legacy) => {
        legacy.messages[0]!.acknowledge();
        legacy.retryAll();
      }),
    ).rejects.toBe(failure);
    expect(calls).toEqual(["ack", "retry-all"]);
  });

  test("does not swallow a handler rejection", async () => {
    const failure = new Error("core failed");
    await expect(
      handleTakoformEdgeV1Queue(edgeBatch([]), async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
  });
});

test("the opt-in entry forwards all three handlers with adapted MEDIA", async () => {
  const calls: string[] = [];
  const worker = createTakoformEdgeV1WorkerEntry({
    fetch: async (_request, env) => {
      calls.push("fetch");
      expect((await env.MEDIA!.list(undefined)).prefixes).toEqual([]);
      return new Response("ok");
    },
    queue: async (batch, env) => {
      calls.push("queue");
      expect((await env.MEDIA!.list(undefined)).prefixes).toEqual([]);
      expect(batch.messages[0]?.body).toEqual({
        encoding: "base64",
        data: "e30=",
      });
      batch.messages[0]!.acknowledge();
    },
    scheduled: async (_event, env) => {
      calls.push("scheduled");
      expect((await env.MEDIA!.list(undefined)).prefixes).toEqual([]);
    },
  });
  const env = Object.freeze(edgeBindings());
  const ctx = {} as ExecutionContext;
  expect(
    (await worker.fetch(new Request("https://example.test/"), env, ctx)).status,
  ).toBe(200);
  await worker.queue(
    edgeBatch([
      {
        id: "m1",
        timestampMillis: 1,
        attempts: 1,
        body: new TextEncoder().encode("{}"),
      },
    ]),
    env,
    ctx,
  );
  await worker.scheduled({} as never, env, ctx);
  expect(calls).toEqual(["fetch", "queue", "scheduled"]);
  expect(() =>
    worker.fetch(
      new Request("https://example.test/"),
      { ...env, YURUCOMMU_RUNTIME_LANE: "cloudflare" } as never,
      ctx,
    ),
  ).toThrow(/portable runtime lane/);
});
