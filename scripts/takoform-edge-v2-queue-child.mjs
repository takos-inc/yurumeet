#!/usr/bin/env node

// Runs the published Edge v2 Worker with exactly what the applied module gives
// it: the variables, compatibility settings and consumer settings come from the
// module, and every batch carries the name that the Host chose for its queue.
//
// usage: takoform-edge-v2-queue-child.mjs <worker.js> <module.json>

import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { Miniflare, Response } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";
import { createManagedNativeRuntime } from "./native-runtime-stdio.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const [artifactPath, modulePath] = process.argv.slice(2);
const module = JSON.parse(readFileSync(modulePath, "utf8"));
const { deliveryQueue, deliveryDlq } = module.hostQueueNames;

const ORIGIN = "https://talk.example.com";
const AUTHOR = `${ORIGIN}/ap/users/author`;
const HEALTHY = "https://healthy.example.net";
const FAILING = "https://failing.example.net";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const now = () => new Date().toISOString();

// The only network the Worker can reach: a resolver that knows the two remote
// servers, and their inboxes.
const posts = [];
async function remote(request) {
  const url = new URL(request.url);
  if (url.origin === "https://cloudflare-dns.com") {
    const name = url.searchParams.get("name");
    const known = [HEALTHY, FAILING].some(
      (origin) => new URL(origin).hostname === name,
    );
    return Response.json({
      Status: 0,
      Answer:
        known && url.searchParams.get("type") === "A"
          ? [{ name, type: 1, TTL: 60, data: "93.184.216.34" }]
          : [],
    });
  }
  if (request.method === "POST" && url.pathname === "/inbox") {
    const activity = await request.json();
    posts.push({
      origin: url.origin,
      activityId: activity.id,
      signed: request.headers.has("signature"),
    });
    return new Response(null, { status: url.origin === HEALTHY ? 202 : 503 });
  }
  return new Response(null, { status: 502 });
}

function startWorker(handleRuntimeStdio) {
  const consumer = (spec, extra = {}) => ({
    maxBatchSize: spec.max_batch_size,
    maxBatchTimeout: 0,
    maxRetries: spec.max_retries,
    retryDelay: spec.retry_delay_seconds,
    ...extra,
  });
  return new Miniflare({
    rootPath: dirname(artifactPath),
    modules: [{ type: "ESModule", path: artifactPath }],
    modulesRoot: dirname(artifactPath),
    compatibilityDate: module.worker.compatibility_date,
    compatibilityFlags: module.worker.compatibility_flags,
    cf: false,
    bindings: {
      ...module.worker.vars,
      AUTH_PASSWORD_HASH: "queue-test-only",
      ENCRYPTION_KEY: "00".repeat(32),
      YURUCOMMU_SESSION_HASH_SALT: "queue-test-only-session-salt",
    },
    d1Databases: ["DB"],
    kvNamespaces: ["KV"],
    r2Buckets: ["MEDIA"],
    queueProducers: {
      DELIVERY_QUEUE: deliveryQueue,
      DELIVERY_DLQ: deliveryDlq,
    },
    queueConsumers: {
      [deliveryQueue]: consumer(module.consumers.delivery, {
        deadLetterQueue: deliveryDlq,
      }),
      [deliveryDlq]: consumer(module.consumers.deliveryDlq),
    },
    outboundService: remote,
    handleRuntimeStdio,
  });
}

async function applySchema(db) {
  const bundle = JSON.parse(
    readFileSync(
      resolve(repo, "deploy/takoform/migrations/schema-bundle.json"),
      "utf8",
    ),
  );
  for (const { sql } of bundle.entries) {
    await db.batch(unstable_splitSqlQuery(sql).map((part) => db.prepare(part)));
  }
}

async function seed(db) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  await db
    .prepare(
      `INSERT INTO actors (ap_id, preferred_username, inbox, outbox,
         followers_url, following_url, public_key_pem, private_key_pem)
       VALUES (?, 'author', ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      AUTHOR,
      `${AUTHOR}/inbox`,
      `${AUTHOR}/outbox`,
      `${AUTHOR}/followers`,
      `${AUTHOR}/following`,
      publicKey,
      privateKey,
    )
    .run();
  for (const origin of [HEALTHY, FAILING]) {
    await db.batch([
      db
        .prepare(
          `INSERT INTO actor_cache (ap_id, inbox, shared_inbox, raw_json, last_fetched_at)
           VALUES (?, ?, ?, '{}', ?)`,
        )
        .bind(`${origin}/users/reader`, `${origin}/inbox`, null, now()),
      db
        .prepare(
          `INSERT INTO follows (follower_ap_id, following_ap_id, status, accepted_at)
           VALUES (?, ?, 'accepted', ?)`,
        )
        .bind(`${origin}/users/reader`, AUTHOR, now()),
    ]);
  }
}

/** One published post: its activity, its fanout row and the queued message. */
async function publish(db, name) {
  const activityId = `${ORIGIN}/ap/activities/${name}`;
  const fanoutId = sha256(`fanout|followers|${activityId}|${AUTHOR}|`);
  await db.batch([
    db
      .prepare(
        "INSERT INTO activities (ap_id, type, actor_ap_id, raw_json) VALUES (?, 'Create', ?, ?)",
      )
      .bind(
        activityId,
        AUTHOR,
        JSON.stringify({ id: activityId, type: "Create", actor: AUTHOR }),
      ),
    db
      .prepare(
        `INSERT INTO delivery_fanouts (id, activity_ap_id, kind, target_ap_id, status, publications)
         VALUES (?, ?, 'followers', ?, 'published', 1)`,
      )
      .bind(fanoutId, activityId, AUTHOR),
  ]);
  return {
    activityId,
    fanoutId,
    body: {
      version: 1,
      type: "fanout_followers",
      activityId,
      followeeApId: AUTHOR,
      scheduledAt: now(),
    },
  };
}

async function until(label, read, done) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) {
      throw new Error(`${label} did not happen: ${JSON.stringify(value)}`);
    }
    await new Promise((wake) => setTimeout(wake, 50));
  }
}

async function main(worker) {
  const db = await worker.getD1Database("DB");
  await applySchema(db);
  const native = await worker.getWorker();
  const deliver = (queue, id, body) =>
    native.queue(queue, [{ id, timestamp: new Date(), attempts: 1, body }]);
  const assertAcked = (result, id) => {
    assert.equal(result.outcome, "ok", `${id}: ${JSON.stringify(result)}`);
    assert.deepEqual(result.explicitAcks, [id]);
    assert.deepEqual(result.retryMessages, []);
  };
  const assertKept = (result, id) => {
    assert.equal(result.outcome, "exception", `${id} must reject its batch`);
    assert.equal(result.ackAll, false);
    assert.deepEqual(result.explicitAcks, []);
  };

  // The module sets no APP_URL, so the first request decides the origin. Before
  // it, the hourly cron still succeeds and a batch stays on its queue.
  assert(!Object.hasOwn(module.worker.vars, "APP_URL"));
  const cron = { cron: "0 * * * *", scheduledTime: new Date() };
  assert.equal((await native.scheduled(cron)).outcome, "ok");
  const early = await publish(db, "before-first-request");
  assertKept(await deliver(deliveryQueue, "early", early.body), "early");
  const first = await worker.dispatchFetch(`${ORIGIN}/api/auth/methods`);
  await first.arrayBuffer();
  assert(first.status < 500, `first request failed: ${first.status}`);
  await seed(db);

  // Delivery: the message is acknowledged, both followers are attempted, the
  // healthy one is done and the failing one waits for its next attempt.
  const post = await publish(db, "post");
  assertAcked(await deliver(deliveryQueue, "post", post.body), "post");
  const jobs = await until(
    "delivery of the post",
    async () =>
      (
        await db
          .prepare(
            `SELECT inbox_url, status, attempts FROM delivery_queue
             WHERE activity_ap_id = ? ORDER BY inbox_url DESC`,
          )
          .bind(post.activityId)
          .all()
      ).results,
    (rows) =>
      rows.length === 2 &&
      rows.every(({ status }) => ["delivered", "retry_wait"].includes(status)),
  );
  assert.deepEqual(jobs, [
    { inbox_url: `${HEALTHY}/inbox`, status: "delivered", attempts: 0 },
    { inbox_url: `${FAILING}/inbox`, status: "retry_wait", attempts: 1 },
  ]);
  assert.deepEqual(
    posts
      .filter(({ activityId }) => activityId === post.activityId)
      .sort((a, b) => b.origin.localeCompare(a.origin)),
    [HEALTHY, FAILING].map((origin) => ({
      origin,
      activityId: post.activityId,
      signed: true,
    })),
  );
  const fanout = await db
    .prepare("SELECT status FROM delivery_fanouts WHERE id = ?")
    .bind(post.fanoutId)
    .first();
  assert.equal(fanout.status, "completed");

  // Retry: another consumer holds this work, so the message is asked for again
  // and is not acknowledged.
  const reader = `${HEALTHY}/users/reader`;
  await db
    .prepare(
      `INSERT INTO delivery_resolutions (id, activity_ap_id, recipient_actor_ap_id,
         status, processing_token, updated_at)
       VALUES (?, ?, ?, 'processing', 'other-consumer', ?)`,
    )
    .bind(
      sha256(`resolve_actor|${post.activityId}|${reader}`),
      post.activityId,
      reader,
      now(),
    )
    .run();
  const busy = await deliver(deliveryQueue, "busy", {
    version: 1,
    type: "resolve_actor",
    activityId: post.activityId,
    recipientActorApId: reader,
    scheduledAt: now(),
  });
  assert.equal(busy.outcome, "ok", JSON.stringify(busy));
  assert.deepEqual(busy.explicitAcks, []);
  assert.deepEqual(
    busy.retryMessages.map(({ msgId }) => msgId),
    ["busy"],
  );

  // Dead letters: a message below the redrive limit is sent to the delivery
  // queue again, and one at the limit is recorded as failed.
  const redriven = await publish(db, "redriven");
  assertAcked(
    await deliver(deliveryDlq, "redriven", redriven.body),
    "redriven",
  );
  const exhausted = await publish(db, "exhausted");
  assertAcked(
    await deliver(deliveryDlq, "exhausted", {
      ...exhausted.body,
      autoDlqAttempt: 3,
    }),
    "exhausted",
  );
  const failed = await db
    .prepare("SELECT status FROM delivery_fanouts WHERE id = ?")
    .bind(exhausted.fanoutId)
    .first();
  assert.equal(failed.status, "failed");

  // Any other name is refused and stays on its queue, the Queue's own Resource
  // name included.
  for (const [index, name] of [
    ...Object.values(module.queueResourceNames),
    "some-other-queue",
  ].entries()) {
    const id = `foreign-${index}`;
    assertKept(await deliver(name, id, post.body), id);
  }
  assert.equal((await native.scheduled(cron)).outcome, "ok");
}

const runtime = createManagedNativeRuntime(startWorker);
try {
  await main(runtime.worker);
  process.stdout.write("ok\n");
} finally {
  await runtime.dispose();
}
