# Yurumeet on `takos-inc/edge` `1.0.1`

This OpenTofu module deploys Yurumeet onto any Takoform v1 (`takoform.com/v1`) Host implementing Edge Forms `1.0.0` using provider `registry.opentofu.org/takos-inc/edge` `~> 1.0` (locked at `1.0.1`, including managed Takoserver at `https://api.takoserver.com`).

## Resources Provisioned

- `edge_module_worker` — portable Worker identity
- `edge_sqlite_database`, `edge_sqlite_migration_set`, `edge_sqlite_migration_application` — relational DB and Host-managed SQL migrations
- `edge_kv_namespace` (`KV`) and `edge_object_bucket` (`MEDIA`)
- `edge_at_least_once_queue` (`DELIVERY_QUEUE`, `DELIVERY_DLQ`)
- `edge_worker_bundle`, `edge_worker_version` (using write-only `private_inputs_wo` + `private_inputs_wo_version`), and `edge_worker_deployment`
- `edge_worker_endpoint` (`depends_on = [edge_worker_deployment.worker]`) — assigns the canonical HTTPS URL once the deployment is active; Yurumeet automatically pins its public origin on first request (or uses optional `var.app_url`)
- `edge_queue_consumer` (both consumers) and `edge_worker_cron_trigger` (`0 * * * *`), each depending on `edge_worker_deployment.worker`

## Pinned Artifacts & Custom Overrides

`variables.tf` pins the immutable `v0.2.1` `WorkerBundle/1.0.0` (`worker-manifest.json`) and `SQLiteMigrationSet/1.0.0` (`schema-manifest.json`) manifests by commit SHA and SHA-256 digest so `tofu apply` works out of the box without manually hosting artifacts.

To deploy a custom build instead, note that Takoserver fetches `WorkerBundle/1.0.0` and `SQLiteMigrationSet/1.0.0` artifacts with `redirect: "manual"` and `accept-encoding: identity` over public DNS HTTPS:

- **No 3xx redirects** (GitHub Releases `releases/download` 302 redirects are rejected).
- **No `Content-Encoding` other than absent / `identity`**.
- **Strict JSON manifests** (not `.tgz` tarballs):
  - `worker-manifest.json`: `{ "entrypoint": "takos-worker.js", "files": [{ "path": "takos-worker.js", "url": "https://...", "sha256": "<64-hex>", "mediaType": "application/javascript+module" }] }`
  - `schema-manifest.json`: `{ "files": [{ "path": "migrations/...", "url": "https://...", "sha256": "<64-hex>", "mediaType": "application/sql" }, ...] }`

Build the Worker bundle with `bun run build:takos-worker` (`dist/takos-worker.js`), host the files plus manifests on a direct HTTP 200 static origin, and override `worker_manifest_url`, `worker_manifest_sha256`, `schema_manifest_url`, and `schema_manifest_sha256`.

### Opt-in local Edge Form 1.0.0 Worker candidate

The default `build:takos-worker` output is the existing portable facade Worker. For a local candidate using the exact `ModuleWorker/1.0.0` and `ObjectBucket/1.0.0` JavaScript ABI, build a separate bundle into a **new absolute directory outside this checkout** whose parent already exists and has no symlink in its path:

```bash
bun scripts/build-takoform-edge-v1-worker.ts --out-dir /path/to/scratch/new-candidate-directory
```

The command builds the default Worker afresh, then bundles it with the source adapter into `index.mjs`. It also writes `candidate-manifest.json` with the candidate SHA-256 and byte length, default Worker SHA-256, source base commit, dirty-tree indication, and adapter/build-script digests. The output directory must be new; the builder refuses any existing output, so it does not overwrite a candidate. The local candidate manifest is provenance for testing, **not** a `WorkerBundle/1.0.0` hosting manifest or publication authority. No checked-in artifact or Terraform pin changes.

The adapter keeps the portable `edge.sql`, `edge.kv`, and queue producer bindings from the pinned Core release. It translates a `ModuleWorker/1.0.0` queue batch's `Uint8Array` body and ID-based asynchronous settlement into the facade batch the Core expects, awaiting durable settlements in call order before returning. It also converts ObjectBucket `put` views into exact-range `ArrayBuffer` values and supplies the optional empty `prefixes` list. Missing `MEDIA` and a non-portable lane fail closed. `fetch`, `queue`, and `scheduled` share the same adapted binding set.

## Sign-In & Write-Only Secrets

All secrets (`ENCRYPTION_KEY`, `YURUCOMMU_SESSION_HASH_SALT`, optional `AUTH_PASSWORD_HASH`, and optional `YURUCOMMU_NOTIFICATION_PUSH_GATEWAY_TOKEN`) are delivered via OpenTofu write-only `private_inputs_wo` + `private_inputs_wo_version` and are never written to `edge_worker_version` state.

- **OIDC install**: supply `takosumi_accounts_issuer_url`, `takosumi_accounts_client_id`, and `takosumi_accounts_owner_sub` (or `oidc_owner_sub`). `ENCRYPTION_KEY` and `YURUCOMMU_SESSION_HASH_SALT` generate once automatically via `random_bytes` if omitted.
- **Zero-secret state**: supply `encryption_key` (64 lowercase hex chars), `session_hash_salt`, and `auth_password_hash` via `TF_VAR_*`; `random_bytes` count drops to `0`.
- **Rotating secrets**: pass updated values and bump `private_inputs_version` (for example `"2"`).

## CLI Quickstart

### Allowance Setup (Required on Takoserver)

Takoserver meters `ModuleWorker`, `EdgeKVNamespace`, `SQLiteDatabase`, `ObjectBucket`, and `AtLeastOnceQueue` resources against an organization Settlement Allowance, even when staying within Takoserver's `$1.50/month` free personal org credit. Export `TAKOFORM_ALLOWANCE_ID` alongside `TAKOFORM_ENDPOINT` and `TAKOFORM_TOKEN` before running `tofu apply`:

```bash
export TAKOFORM_ENDPOINT="https://api.takoserver.com"
export TAKOFORM_TOKEN="<your-host-token>"
export TAKOFORM_ALLOWANCE_ID="<your-allowance-id>"

export TF_VAR_auth_password_hash="<your-admin-password>"
export TF_VAR_encryption_key="$(openssl rand -hex 32)"
export TF_VAR_session_hash_salt="$(openssl rand -hex 32)"

tofu -chdir=deploy/takoform-edge-v1 init
tofu -chdir=deploy/takoform-edge-v1 apply
```

## Validation

```bash
tofu -chdir=deploy/takoform-edge-v1 init -backend=false -lockfile=readonly
tofu -chdir=deploy/takoform-edge-v1 validate
tofu -chdir=deploy/takoform-edge-v1 test
```
