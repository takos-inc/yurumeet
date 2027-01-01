# Self-Hosting Yurumeet with Docker Compose

Run Yurumeet as a single non-root (`bun`) container backed by SQLite WAL and local disk storage on a persistent Docker volume (`/data`). The product-owned Bun entrypoint (`deploy/docker/server.ts`) applies `@takosjp/yurucommu-core` migrations on startup, runs the regular clean-up at startup and then every hour, enforces fail-closed secret and auth checks, and serves the Yurumeet wire identity and document security policy.

## Quick Start

```bash
cp deploy/docker/.env.example deploy/docker/.env
```

Edit `deploy/docker/.env` and set all required values:

- `ENCRYPTION_KEY`: 64 hex characters (`openssl rand -hex 32`)
- `YURUCOMMU_SESSION_HASH_SALT`: high-entropy secret (`openssl rand -hex 32`); keep unchanged across upgrades
- One authentication method: uncomment and set `AUTH_PASSWORD_HASH` (PBKDF2 `salt:hash` or strong one-time bootstrap secret) **or** configure `OIDC_ISSUER_URL` + `OIDC_CLIENT_ID` (and optional `OIDC_CLIENT_SECRET` / `OIDC_OWNER_SUB`)
- `APP_URL`: public URL without a trailing slash (use `https://...` behind a TLS reverse proxy and set `TAKOS_TRUST_PROXY=true`)

Both Compose and `deploy/docker/server.ts` fail closed if `ENCRYPTION_KEY`, `YURUCOMMU_SESSION_HASH_SALT`, or an authentication method is missing or invalid.

Build and start (bound to `127.0.0.1:3000` by default; override with `YURUMEET_BIND_HOST` if needed):

```bash
docker compose -f deploy/docker/compose.yml up -d --build
```

Verify readiness and product discovery:

```bash
curl -fsS http://127.0.0.1:3000/readyz
curl -fsS http://127.0.0.1:3000/.well-known/yurucommu
```

## Persistence & Backups

All persistent state lives in the `yurumeet_data` volume mounted at `/data` (owned by `bun:bun`):

- `/data/yurumeet.db`: SQLite database (WAL mode)
- `/data/storage/`: Uploaded images, videos, and avatars

Back up `/data` together with your `ENCRYPTION_KEY` and `YURUCOMMU_SESSION_HASH_SALT`.
