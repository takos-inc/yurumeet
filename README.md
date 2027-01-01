# Yurumeet

Yurumeet is the talk-first full-stack messaging app for the Yurucommu family (`yurume` is the short client identifier used in server discovery, push registration, and build scripts).

It bundles a SolidJS talk-first UI with the shared `@takosjp/yurucommu-core` backend engine and `@takosjp/yurucommu-api` typed client SDK into a single-origin application supporting DMs, community chats, timeline, stories, notifications, search, profiles, and ActivityPub federation.

Repository: <https://github.com/takos-inc/yurumeet>

## Features

- Talk-first DMs and community chat UI paired with timeline, stories, bookmarks, notifications, search, and profiles
- Single-origin full-stack Worker serving both API and embedded UI
- Built-in browser Web Push (RFC 8291/8292) with VAPID keys derived from `ENCRYPTION_KEY`
- ActivityPub federation through `@takosjp/yurucommu-core`

## Launch Configurations

| Target                        | Entry Point                                                                      | Storage & Runtime                                                            |
| ----------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Takoform Edge v2 / Takoserver | [`deploy/takoform-edge-v2/`](deploy/takoform-edge-v2/README.md)                  | Takoform v1 Host using `takos-inc/edge` `~> 2.0` (native Edge Forms `2.0.0`) |
| Local development (mock)      | `bun run dev:mock`                                                               | In-memory mock API + Vite on `http://localhost:5174`                         |
| Local development (real API)  | `bun run dev` + [`.env.example`](.env.example)                                   | Vite on `http://localhost:5174` proxying to `YURUME_DEV_PROXY_TARGET`        |
| Docker Compose (self-host)    | [`deploy/docker/`](deploy/docker/README.md)                                      | Bun server + SQLite WAL + persistent volume (`/data`)                        |
| Cloudflare Workers (OpenTofu) | [`deploy/cloudflare/`](deploy/cloudflare/README.md) or root [`main.tf`](main.tf) | Your Cloudflare D1, R2, Workers KV, and Queues                               |
| Cloudflare Workers (Wrangler) | [`wrangler.jsonc`](wrangler.jsonc)                                               | Existing Cloudflare D1, R2, Workers KV, and Queues                           |

### 1. Takoform Edge v2 / Takoserver

Deploy onto any Takoform v1 (`takoform.com/v1`) Host implementing Edge Forms `2.0.0` (including Takoserver at `https://api.takoserver.com`) using [`deploy/takoform-edge-v2/`](deploy/takoform-edge-v2/README.md) (`takos-inc/edge` `~> 2.0`, matching [`.well-known/tcs.json`](.well-known/tcs.json)):

- `deploy/takoform-edge-v2/variables.tf` pins the `Worker/2.0.0` and `SQLiteMigration/2.0.0` descriptors by immutable Git commit URL and SHA-256 digest; each descriptor pins every payload URL and byte digest to its own immutable payload commit (direct HTTP 200, zero redirects, `identity` encoding). The current `v0.2.3` source is an unpublished candidate, not a release-lock entry. The Worker runs natively on Cloudflare-aligned bindings without an Edge v1 shim. Override those variables when deploying a custom build.
- Export `TAKOFORM_ENDPOINT="https://api.takoserver.com"`, `TAKOFORM_TOKEN`, and an active `TAKOFORM_ALLOWANCE_ID` with an explicit spending cap, plus your sign-in/secret `TF_VAR_*` inputs, then run `tofu -chdir=deploy/takoform-edge-v2 apply`.
- All secrets are delivered via write-only `private_inputs_wo` and never persisted in `edge_worker` state.

#### Legacy `deploy/takoform` Compatibility Tuple (Pending Live Qualification)

Public Takosumi managed install links on the marketing site stay disabled until live create, rollback, and destroy qualification completes. The retained repository source tuple for the legacy managed module is:

```json
{
  "url": "https://github.com/takos-inc/yurumeet.git",
  "ref": "<verified-release-tag>",
  "path": "deploy/takoform"
}
```

### 2. Local Development

Install [Bun](https://bun.sh/) (`>= 1.3`) and start Yurumeet with the built-in in-memory mock API:

```bash
bun install --frozen-lockfile
bun run dev:mock
```

Open <http://localhost:5174>. If port `8787` is busy, `dev:mock` selects the next free mock API port automatically.

To run only the Vite frontend against an existing Yurucommu/Yurumeet API (see [`.env.example`](.env.example)):

```bash
YURUME_DEV_PROXY_TARGET=http://localhost:8787 bun run dev
```

Development builds also resolve an alternate API origin in this precedence order:

1. `?server=https://your-yurucommu.example`
2. `VITE_YURUME_SERVER_URL` at build time
3. `localStorage["yurumeet.serverOrigin"]`
4. Same-origin fallback

When hosting the UI on a separate origin, add that origin to the server's `CSRF_ALLOWED_ORIGINS`.

### 3. Docker Compose (Self-Host)

Run Yurumeet as a single non-root (`bun`) container backed by SQLite WAL and local object storage via the product-owned entrypoint (`deploy/docker/server.ts`), with automatic migrations and fail-closed secret/auth validation:

```bash
cp deploy/docker/.env.example deploy/docker/.env
# Generate ENCRYPTION_KEY and YURUCOMMU_SESSION_HASH_SALT with `openssl rand -hex 32`,
# uncomment AUTH_PASSWORD_HASH (or configure OIDC), and set APP_URL in deploy/docker/.env
docker compose -f deploy/docker/compose.yml up -d --build
```

The container binds `127.0.0.1:3000` by default (`YURUMEET_BIND_HOST`) and health-checks `/readyz`. Verify with `curl -fsS http://127.0.0.1:3000/readyz`. See [`deploy/docker/README.md`](deploy/docker/README.md).

### 4. Cloudflare Workers (OpenTofu or Wrangler)

Build the production Worker bundle first (`dist/takos-worker.js`, embedding the Vite client build and core backend):

```bash
bun run build:takos-worker
```

- **Direct Cloudflare OpenTofu (`deploy/cloudflare/`)**: Provisions Worker, D1, KV, R2, delivery + DLQ Queues, consumers, and hourly Cron using `cloudflare/cloudflare` `5.19.1`. Apply D1 migrations with `bunx wrangler d1 migrations apply <project_name>-db --remote`. See [`deploy/cloudflare/README.md`](deploy/cloudflare/README.md).
- **Compatibility root OpenTofu (`main.tf`)**: Publishes a pinned release artifact; supports explicit `session_hash_salt` or `manage_session_hash_salt = true` for fresh installs. Keep `wrangler.jsonc` strict JSON (no comments or trailing commas) because root `main.tf` decodes it for compatibility date and flags.
- **Direct Wrangler (`wrangler.jsonc`)**: Connects `dist/takos-worker.js` to existing D1 (`migrations_table: "yurucommu_migrations"`), KV, R2, and Queues. Supply `ENCRYPTION_KEY`, `YURUCOMMU_SESSION_HASH_SALT`, and `AUTH_PASSWORD_HASH` (or OIDC secrets) via `wrangler secret put` — never place `YURUCOMMU_SESSION_HASH_SALT` in plaintext `vars`, and preserve its exact value across updates.

## Browser Notifications

Browser notifications are opt-in under Settings. The Worker sends standard Web Push (RFC 8291/8292) directly with VAPID keys derived from `ENCRYPTION_KEY` and advertised via `GET /api/notifications/pushers/config` (`web_push_instance_public_key`). No external gateway or manual VAPID key is needed for browsers.

For native mobile pushers, optionally configure `notification_push_gateway_url` and `notification_push_gateway_token`.

## Brand Assets & UI Conventions

- Keep the talk layout (`p-talk` / `c-talk-*` DOM structure, 78px sidebar, mobile slide behavior) aligned with the TakosUI assets under `src/assets/takosui/` and `site/assets/takosui/`.
- `public/yurumeet-logo.png`, `src/assets/yurumeet-logo.png`, and `site/assets/yurumeet-logo.png` must stay byte-identical (verified by `bun run lint`).
- Never import unpublished internal `yurucommu-core` source paths; use `@takosjp/yurucommu-api` and `@takosjp/yurucommu-core/server`.

## Verification & Checks

Run the complete portable repository gate before committing:

```bash
bun run check
```

This runs Prettier (`fmt:check`), TypeScript and brand asset checks (`lint`), core release floor validation (`check:core-release`), OpenTofu formatting/validation/tests across root, `deploy/cloudflare/`, `deploy/takoform-edge-v2/`, and `deploy/takoform/` (`check:opentofu`), unit/integration tests, Worker build, and native Miniflare release smokes (artifact, federation, foreign wire ID, and SSRF). Requires Bun `>= 1.3`, Node `>= 22` (CI pins `24.21.0`), and OpenTofu `>= 1.11`.

Additional checks:

```bash
bun run smoke:release-browser -- dist/takos-worker.js  # Chrome E2E against built Worker
docker compose -f deploy/docker/compose.yml config      # validate Docker Compose config (requires ENCRYPTION_KEY & YURUCOMMU_SESSION_HASH_SALT)
bun run deploy -- --contract                            # inspect maintainer deploy surfaces
```

## Maintainer Deploy Surfaces

Official publications go through the single deploy entrypoint (`bun run deploy -- --contract`):

- `bun run deploy -- yurumeet-worker` — code-only update of the maintainer Cloudflare Worker (strict JSON config via `YURUMEET_WRANGLER_CONFIG`, read-only D1 schema preflight, raw module SHA-256 readback)
- `bun run deploy -- yurumeet-worker-release [--dry-run|--execute]` — immutable GitHub Release publication
- `bun run deploy -- yurumeet-site --environment=integration|production` — `yurumeet.com` landing page publication (see [`site/DEPLOY.md`](site/DEPLOY.md))

The current Worker embeds Core 4.3.7, which requires migrations 0042 and 0043
and ships 0044.
The code-only `yurumeet-worker` deploy refuses this Worker before upload, because
it cannot prove that the previous Worker stopped writing before those migrations.
Use an activation path that stops the previous writer first. After 0042 or 0043
is applied, never reactivate a Worker built from Core 4.3.0 or earlier on that
database. An immutable
Worker Release is only a code artifact and does not qualify a particular D1.
Before manually restoring an older Deployment or activating a pinned release,
re-read the same bound D1 and verify its schema, migration ledger, and the
target Worker's issuer behavior. If history or readback is uncertain, retain
the matching Worker and repair forward. The printed rollback request is
conditional on this fresh check and is never executed automatically.

## Security & License

- **Security**: Authentication and secrets fail closed across Edge v2, Docker, and Cloudflare deployments; `ENCRYPTION_KEY`, `YURUCOMMU_SESSION_HASH_SALT`, and auth credentials are delivered via write-only `private_inputs_wo` on Edge v2. See [`SECURITY.md`](SECURITY.md) for vulnerability reporting.
- **License**: AGPL-3.0-only. See [`LICENSE`](LICENSE).
