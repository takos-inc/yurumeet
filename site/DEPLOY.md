# Publishing the Yurumeet Website

`site/` contains the static landing page for `yurumeet.com` (no separate build step). The application UI source lives in `src/` and is bundled into the Yurumeet Worker.

Publish through the repository deploy entrypoint:

```bash
bun run deploy -- yurumeet-site --environment=integration
bun run deploy -- yurumeet-site --environment=production
```

- `integration` accepts the current worktree (including non-`main` or uncommitted changes).
- `production` requires a clean `main` matching freshly fetched `origin/main`.
- Both environments run `bun run check:site` once, record the SHA-256 digest of `site/index.html`, upload to Cloudflare Pages (`yurumeet-website`), and verify byte-identical readbacks from the immutable Pages deployment URL (and `https://yurumeet.com` in `production`).
- Failures distinguish `PRE_UPLOAD_FAILURE` from `POST_UPLOAD_INDETERMINATE` without automatic retries or rollbacks.

Do not bypass this entrypoint with raw `wrangler pages deploy`, which omits provenance digests and post-upload readback checks. Shared deployment rules live in `takos-control` (`engineering.policy.json`).

## Hosting Target

Cloudflare Pages project: `yurumeet-website` with custom domains `yurumeet.com` and `www.yurumeet.com`:

```text
CNAME  yurumeet.com (@) -> yurumeet-website.pages.dev
CNAME  www.yurumeet.com -> yurumeet-website.pages.dev
```

## Scope

`https://yurumeet.com` is the product landing page only — not a centrally hosted Yurumeet runtime. Self-hosters build and deploy their own instance via Docker Compose, Cloudflare Workers, or Takoform Edge v1.
