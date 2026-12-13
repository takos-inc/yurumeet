import type {
  EdgeObjectsBinding,
  EdgeQueueBatch,
} from "@takosjp/yurucommu-core/server";
import type { ScheduledController } from "@cloudflare/workers-types";

import type { YurumeetPortableBindings } from "./yurumeet-worker-bindings.ts";

/** The versioned ModuleWorker/1.0.0 consumer batch settles by message ID. */
export type TakoformEdgeV1QueueBatch = {
  readonly batchId: string;
  readonly queue: string;
  readonly messages: readonly {
    readonly id: string;
    readonly timestampMillis: number;
    readonly attempts: number;
    readonly body: Uint8Array;
  }[];
  acknowledge(id: string): Promise<void>;
  retry(id: string, delaySeconds?: number): Promise<void>;
  acknowledgeAll(): Promise<void>;
  retryAll(delaySeconds?: number): Promise<void>;
};

/** ObjectBucket/1.0.0 accepts ArrayBuffer, but not an ArrayBuffer view. */
export type TakoformEdgeV1ObjectBucket = Omit<
  EdgeObjectsBinding,
  "put" | "list"
> & {
  put(
    key: string,
    body: string | ArrayBuffer | ReadableStream,
    options: Parameters<EdgeObjectsBinding["put"]>[2],
  ): ReturnType<EdgeObjectsBinding["put"]>;
  list(options: Parameters<EdgeObjectsBinding["list"]>[0]): Promise<
    Omit<Awaited<ReturnType<EdgeObjectsBinding["list"]>>, "prefixes"> & {
      readonly prefixes?: readonly string[];
    }
  >;
};

export type TakoformEdgeV1Bindings = Omit<YurumeetPortableBindings, "MEDIA"> & {
  readonly MEDIA: TakoformEdgeV1ObjectBucket;
};

export function adaptTakoformEdgeV1ObjectBucket(
  media: TakoformEdgeV1ObjectBucket,
): EdgeObjectsBinding {
  if (
    !media ||
    typeof media.head !== "function" ||
    typeof media.get !== "function" ||
    typeof media.put !== "function" ||
    typeof media.delete !== "function" ||
    typeof media.list !== "function"
  ) {
    throw new TypeError(
      "Takoform Edge v1 requires the MEDIA ObjectBucket binding",
    );
  }
  return {
    head: (key) => media.head(key),
    get: (key, options) => media.get(key, options),
    put: (key, body, options) => {
      // Preserve a view's exact byteOffset..byteLength instead of handing the
      // Host the whole backing buffer (or an unsupported view body).
      const payload = ArrayBuffer.isView(body)
        ? Uint8Array.from(
            new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
          ).buffer
        : body;
      return media.put(key, payload, options);
    },
    delete: (key) => media.delete(key),
    list: async (options) => {
      const page = await media.list(options);
      return { ...page, prefixes: page.prefixes ?? [] };
    },
  };
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

export async function handleTakoformEdgeV1Queue(
  batch: TakoformEdgeV1QueueBatch,
  handle: (batch: EdgeQueueBatch) => Promise<void>,
): Promise<void> {
  // Core's legacy facade methods return void. Serialize the Host's durable
  // promises, then await all settlements before resolving the invocation.
  let settlements = Promise.resolve();
  const settlementErrors: unknown[] = [];
  const settle = (operation: () => Promise<void>): void => {
    settlements = settlements.then(async () => {
      try {
        await operation();
      } catch (error) {
        settlementErrors.push(error);
      }
    });
  };
  let handlerFailed = false;
  let handlerError: unknown;
  try {
    await handle({
      batchId: batch.batchId,
      queue: batch.queue,
      messages: batch.messages.map(
        ({ id, timestampMillis, attempts, body }) => ({
          id,
          timestampMillis,
          attempts,
          body: { encoding: "base64" as const, data: base64(body) },
          acknowledge: () => settle(() => batch.acknowledge(id)),
          retry: (options) =>
            settle(() => batch.retry(id, options?.delaySeconds)),
        }),
      ),
      acknowledgeAll: () => settle(() => batch.acknowledgeAll()),
      retryAll: (options) =>
        settle(() => batch.retryAll(options?.delaySeconds)),
    });
  } catch (error) {
    handlerFailed = true;
    handlerError = error;
  }
  await settlements;
  if (settlementErrors.length > 0) {
    if (handlerFailed) {
      throw new AggregateError(
        [handlerError, ...settlementErrors],
        "Queue handling and settlement failed",
      );
    }
    if (settlementErrors.length > 1) {
      throw new AggregateError(settlementErrors, "Queue settlements failed");
    }
    throw settlementErrors[0];
  }
  if (handlerFailed) throw handlerError;
}

type LegacyWorker = {
  fetch(
    request: Request,
    env: YurumeetPortableBindings,
    ctx: ExecutionContext,
  ): Promise<Response>;
  queue(
    batch: EdgeQueueBatch,
    env: YurumeetPortableBindings,
    ctx: ExecutionContext,
  ): Promise<void>;
  scheduled(
    event: ScheduledController,
    env: YurumeetPortableBindings,
    ctx: ExecutionContext,
  ): Promise<void>;
};

export function createTakoformEdgeV1WorkerEntry(worker: LegacyWorker) {
  function adaptBindings(
    env: TakoformEdgeV1Bindings,
  ): YurumeetPortableBindings {
    if (env.YURUCOMMU_RUNTIME_LANE !== "portable") {
      throw new TypeError(
        "Takoform Edge v1 requires the portable runtime lane",
      );
    }
    return { ...env, MEDIA: adaptTakoformEdgeV1ObjectBucket(env.MEDIA) };
  }
  return {
    fetch(
      request: Request,
      env: TakoformEdgeV1Bindings,
      ctx: ExecutionContext,
    ) {
      return worker.fetch(request, adaptBindings(env), ctx);
    },
    queue(
      batch: TakoformEdgeV1QueueBatch,
      env: TakoformEdgeV1Bindings,
      ctx: ExecutionContext,
    ) {
      const bindings = adaptBindings(env);
      return handleTakoformEdgeV1Queue(batch, (legacyBatch) =>
        worker.queue(legacyBatch, bindings, ctx),
      );
    },
    scheduled(
      event: ScheduledController,
      env: TakoformEdgeV1Bindings,
      ctx: ExecutionContext,
    ) {
      return worker.scheduled(event, adaptBindings(env), ctx);
    },
  };
}
