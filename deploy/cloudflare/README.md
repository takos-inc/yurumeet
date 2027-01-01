# Direct Cloudflare OpenTofu Module (`deploy/cloudflare`)

`deploy/cloudflare` deploys Yurumeet directly onto your Cloudflare account using the official `cloudflare/cloudflare` provider (`5.19.1`).

## Resources Provisioned

| Role                          | Cloudflare Resource                            | Worker Binding                                  |
| ----------------------------- | ---------------------------------------------- | ----------------------------------------------- |
| HTTP service                  | Worker (named from `app_url` or `worker_name`) | —                                               |
| SQL database                  | D1 (`<project_name>-db`, no read replication)  | `DB`                                            |
| Key-value store               | Workers KV (`<project_name>-kv`)               | `KV`                                            |
| Media storage                 | R2 (`<project_name>-media`)                    | `MEDIA`                                         |
| Delivery queue                | Queue (`<project_name>-delivery`)              | `DELIVERY_QUEUE`                                |
| Dead-letter queue             | Queue (`<project_name>-delivery-dlq`)          | `DELIVERY_DLQ`                                  |
| Queue consumers               | Worker consumer on each queue                  | `queue` handler                                 |
| Scheduled retention           | Hourly Cron Trigger (`0 * * * *`)              | `scheduled` handler                             |
| Public URL                    | `workers.dev` or Workers Custom Domain         | `APP_URL`                                       |
| Encryption key & session salt | `random_bytes` (or caller-supplied secrets)    | `ENCRYPTION_KEY`, `YURUCOMMU_SESSION_HASH_SALT` |

The Worker runs on `YURUCOMMU_RUNTIME_LANE=cloudflare` with the same compatibility date (`2026-07-16`) and flags (`nodejs_compat`, `global_fetch_strictly_public`) as [`wrangler.jsonc`](../../wrangler.jsonc).

## Usage

1. Build the Worker bundle:

```bash
bun install --frozen-lockfile
bun run build:takos-worker
```

2. Apply with OpenTofu:

```bash
export CLOUDFLARE_API_TOKEN="..." # Workers Scripts, D1, KV, R2, Queues edit + account/subdomain read

tofu -chdir=deploy/cloudflare init
tofu -chdir=deploy/cloudflare apply \
  -var cloudflare_account_id="<account-id>" \
  -var cloudflare_workers_subdomain="<workers-dev-subdomain>" \
  -var project_name="<name>" \
  -var app_url="https://<name>.<workers-dev-subdomain>.workers.dev" \
  -var auth_password_hash="<PBKDF2 salt:hash or bootstrap password>"
```

3. Apply the SQL migrations from `@takosjp/yurucommu-core` to the provisioned D1 database using the shared `yurucommu_migrations` ledger table (`wrangler.jsonc`):

```bash
bunx wrangler d1 migrations apply "<name>-db" --remote
```

4. Verify readiness:

```bash
curl -fsS "https://<name>.<workers-dev-subdomain>.workers.dev/healthz"
curl -fsS "https://<name>.<workers-dev-subdomain>.workers.dev/readyz"
```

## Notes

- **Existing database or rollback**: The current Core 4.3.6 Worker requires
  migrations 0042 and 0043 and ships 0044; Workers built from Core 4.3.0 or earlier do not
  enforce the issuer pin introduced by 0043. Before using this direct
  OpenTofu path with an existing D1, or restoring an older Worker, read the
  bound database's `sqlite_schema` for `takosumi_oidc_issuer` and the
  `yurucommu_migrations` ledger for `0043_takosumi_oidc_issuer.sql` (also the
  earlier unpublished `0042_takosumi_oidc_issuer.sql`). If either exists or
  the read is uncertain, use a matching newer Worker or forward repair. This
  direct OpenTofu module does not perform a live schema preflight, and the
  maintainer's code-only deploy refuses the Core 4.3.6 Worker.
- **Custom domain**: Set `app_url = "https://talk.example.com"` and `cloudflare_zone_id = "<32-hex-zone-id>"`. `workers.dev` is automatically disabled so the instance has one canonical origin.
- **Secrets**: `encryption_key` and `session_hash_salt` generate once via `random_bytes` if omitted; supply existing values when adopting an existing instance and preserve them across updates.
- **Destroying**: `tofu -chdir=deploy/cloudflare destroy` removes the Worker, D1 database, KV namespace, Queues, and R2 bucket (empty the R2 bucket first).
