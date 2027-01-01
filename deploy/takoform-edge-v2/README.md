# Yurumeet on `takos-inc/edge` `~> 2.0`

This OpenTofu module deploys Yurumeet onto any Takoform v1 (`takoform.com/v1`) Host implementing Edge Forms `2.0.0` using provider `registry.opentofu.org/takos-inc/edge` (`~> 2.0`, including Takoserver at `https://api.takoserver.com`).

## Resources Provisioned

- `edge_sqlite_database` (`DB`) and `edge_sqlite_migration` (Host-managed forward-only SQL migrations)
- `edge_kv_namespace` (`KV`) and `edge_object_bucket` (`MEDIA`)
- `edge_queue` (`DELIVERY_QUEUE`, `DELIVERY_DLQ`)
- `edge_worker` (atomic blue/green updates, write-only `private_inputs_wo` + `private_inputs_wo_version`, native `D1Database`/`KVNamespace`/`R2Bucket`/`Queue` bindings, and Host-assigned `url` and `hostname`)
- `edge_queue_consumer` (both consumers) and `edge_cron_trigger` (`0 * * * *`)

The Host chooses the name that a queue batch carries, so the module passes `queueName` from each Queue's output to the Worker as `DELIVERY_QUEUE_NAME` and `DELIVERY_DLQ_NAME`. A plan for a new install shows both values as known after apply. The Worker refuses a batch from any other queue and leaves its messages for a retry.

Because Edge Forms `2.0.0` exposes open `workerd` runtime interfaces directly, Yurumeet runs its standard native Worker bundle (`dist/takos-worker.js`, `YURUCOMMU_RUNTIME_LANE = "cloudflare"`) with no Edge v1 translation shim.

## Artifact Wire Format and Direct HTTP 200 Hosting

Edge `2.0.0` Hosts fetch `Worker/2.0.0` and `SQLiteMigration/2.0.0` manifests and referenced files anonymously with `redirect: "manual"` and `accept-encoding: identity` over public DNS HTTPS:

- No `3xx` redirects (GitHub Releases `releases/download` 302 redirects are rejected).
- No `Content-Encoding` other than absent or `identity`.
- Strict JSON manifests:
  - `worker-manifest.json`: `{ "entrypoint": "takos-worker.js", "files": [{ "path", "url", "sha256", "moduleType": "esm" }] }`
  - `schema-manifest.json`: `{ "files": [{ "path": "migrations/...", "url", "sha256" }, ...] }`

GitHub raw hosting uses two immutable commits because the payload commit cannot
contain descriptors that point to its own hash:

1. Build the Worker and prepare the Worker/SQL payload files. If the payload
   commit does not exist yet, a raw-GitHub `--publication-inventory` staging
   pass can use the current source commit as a placeholder. That pass reports
   payload paths/digests and pending descriptor hashes, withholds every URL and
   tfvars value, and must not be used for deployment.
2. Commit only `takos-worker.js` and `migrations/*.sql` as `PAYLOAD_COMMIT` (A).
   Rerun preparation in a new output directory using A's exact immutable raw
   URL. The manifests produced now refer to A and the CLI reports that the
   descriptor commit is still pending.
3. Copy `worker-manifest.json` and `schema-manifest.json` into the artifact
   directory and commit them as `DESCRIPTOR_COMMIT` (B). Keep the descriptor
   contents pinned to A; B is only the URL that serves these two manifests.
4. Ask for tfvars only after B exists. The CLI verifies B's manifest bytes and
   every payload byte at A against local Git objects before printing URLs.

For step 2, set `PAYLOAD_COMMIT` to the full 40-character Git commit that
contains the payload files, and generate in a new directory outside the
checkout:

```bash
scratch="$(mktemp -d)"
bun scripts/prepare-takoform-edge-v2-artifacts.ts \
  "$scratch/artifacts" \
  "https://raw.githubusercontent.com/takos-inc/yurumeet/${PAYLOAD_COMMIT:?}/deploy/takoform-edge-v2/artifacts/" \
  --publication-inventory
```

Compare each generated payload with A. After the two descriptor files are
committed as B, emit the final tfvars from another new directory:

```bash
DESCRIPTOR_COMMIT="<full-40-character-commit-containing-both-manifests>"
bun scripts/prepare-takoform-edge-v2-artifacts.ts \
  "$scratch/tfvars" \
  "https://raw.githubusercontent.com/takos-inc/yurumeet/${PAYLOAD_COMMIT:?}/deploy/takoform-edge-v2/artifacts/" \
  --tfvars \
  "--descriptor-commit=${DESCRIPTOR_COMMIT:?}"
```

The resulting manifest URLs point at B while both manifests continue to pin
the Worker and every SQL file at A. A shallow checkout needs both commits to
verify the bytes. Non-GitHub public HTTPS origins retain the existing single
commit behavior.
Use `--build` to generate the Worker first, or `--worker-file=<local-path>` to
prepare an already built Worker explicitly. Build diagnostics go to stderr so
stdout remains one JSON document. Local verification needs no configured Git
origin; other raw GitHub owners or artifact paths are rejected.
Never reuse an old manifest after adding a database migration.

All referenced files (`takos-worker.js` and `migrations/*.sql`) and descriptor manifests (`worker-manifest.json`, `schema-manifest.json`) are committed under `deploy/takoform-edge-v2/artifacts/` so Hosts fetch them over HTTPS with HTTP `200`, zero redirects, and `identity` encoding; override `worker_manifest_url`, `worker_manifest_sha256`, `schema_manifest_url`, and `schema_manifest_sha256` when deploying a custom build.

## Sign-In and Write-Only Secrets

All secrets (`ENCRYPTION_KEY`, `YURUCOMMU_SESSION_HASH_SALT`, optional `AUTH_PASSWORD_HASH`, and optional `YURUCOMMU_NOTIFICATION_PUSH_GATEWAY_TOKEN`) are delivered via OpenTofu write-only `private_inputs_wo` + `private_inputs_wo_version` and are never written to `edge_worker` state.

- OIDC install: supply `takosumi_accounts_issuer_url`, `takosumi_accounts_client_id`, and `takosumi_accounts_owner_sub` (or `oidc_owner_sub`). `ENCRYPTION_KEY` and `YURUCOMMU_SESSION_HASH_SALT` generate once via `random_bytes` if omitted.
- Zero-secret state: supply `encryption_key` (64 lowercase hex chars), `session_hash_salt`, and `auth_password_hash` via `TF_VAR_*`; `random_bytes` count drops to `0`.
- Secret rotation: pass updated values and bump `private_inputs_version` (for example `"2"`). OpenTofu sends a full `privateInputs` replacement to `edge_worker` and the Host activates the updated revision atomically.

## CLI Quickstart

Takoserver meters Edge `2.0.0` resources against an organization Settlement Allowance with an explicit spending cap. Set `TAKOFORM_ALLOWANCE_ID` alongside `TAKOFORM_ENDPOINT` and `TAKOFORM_TOKEN` before running `tofu apply`:

```bash
export TAKOFORM_ENDPOINT="https://api.takoserver.com"
export TAKOFORM_TOKEN="<your-host-token>"
export TAKOFORM_ALLOWANCE_ID="<your-allowance-id>"

export TF_VAR_auth_password_hash="<your-admin-password>"
export TF_VAR_encryption_key="$(openssl rand -hex 32)"
export TF_VAR_session_hash_salt="$(openssl rand -hex 32)"

tofu -chdir=deploy/takoform-edge-v2 init
tofu -chdir=deploy/takoform-edge-v2 apply
```

## Validation

```bash
tofu -chdir=deploy/takoform-edge-v2 init -backend=false
tofu -chdir=deploy/takoform-edge-v2 validate
tofu -chdir=deploy/takoform-edge-v2 test
```
