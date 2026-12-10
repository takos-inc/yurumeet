# Self-Hosting Yurumeet with Docker Compose

Run Yurumeet as a single container backed by SQLite WAL and local disk storage on a persistent Docker volume (`/data`). Database migrations from `@takosjp/yurucommu-core` run automatically on startup.

## Quick Start

```bash
cp deploy/docker/.env.example deploy/docker/.env
```

Edit `deploy/docker/.env` and set:

- `ENCRYPTION_KEY`: 64 lowercase hex characters (`openssl rand -hex 32`)
- `YURUCOMMU_SESSION_HASH_SALT`: high-entropy secret (`openssl rand -hex 32`); keep unchanged across upgrades
- `AUTH_PASSWORD_HASH`: admin password or PBKDF2 `salt:hash` (or configure OIDC)
- `APP_URL`: public URL without a trailing slash (use `https://...` behind a TLS reverse proxy and set `TAKOS_TRUST_PROXY=true`)

Build and start:

```bash
docker compose -f deploy/docker/compose.yml up -d --build
```

Verify readiness:

```bash
curl -fsS http://localhost:3000/healthz
curl -fsS http://localhost:3000/readyz
```

## Persistence & Backups

All persistent state lives in the `yurumeet_data` volume mounted at `/data`:

- `/data/yurumeet.db`: SQLite database (WAL mode)
- `/data/storage/`: Uploaded images, videos, and avatars

Back up `/data` together with your `ENCRYPTION_KEY` and `YURUCOMMU_SESSION_HASH_SALT`.
