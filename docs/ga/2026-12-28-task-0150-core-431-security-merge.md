# TASK-0150 security merge and Core 4.3.1 candidate evidence

2026-12-28 UTC. Local verification after merging Yurumeet `origin/main` `8464e0fb` into `feature/task0150-continuity`. The merged source adds hosted-app CSP isolation, credential-aware private media caching, Docker KV expiry sweeps, and regression tests. No tag, push, deployment, or public package update was made.

## Edge artifact identity

The checked-in Edge Worker remains the exact payload already pinned by
`worker-manifest.json`: commit `9eb3a2a502b564c11f6b7fd5575c43ff4aa4af25`,
SHA-256 `6cebae0f583b259d7a4de5bd7a716583ffe344e82bc20ca9f7720c7420f048a1`.
The manifest and OpenTofu defaults retain their existing immutable reference.
The merged source is rebuilt for local verification, but no new public payload
reference is made before the coordinated Core/API release.

## Public Core 4.3.0 result

With the checked-in public 4.3.0 dependency lock, `bun run check` passed format,
lint, Core release checks, OpenTofu validation/tests, 676 tests and the dev-mock
self-test. The generated Worker smoke passed. The following federation smoke
failed in `direct-message-and-private-read` because the sender's DM history
returned zero matching messages instead of one. A focused rerun failed at the
same phase. This is the known Core 4.3.0 cross-instance DM regression; the
4.3.0 result remains red.

`bun run test:takoform-edge-v2` passed: 6 tests and 653 assertions, including
the committed payload and immutable descriptor checks.

## Local Core 4.3.1 candidate

The candidate came from clean Core/API source HEAD `1ef7524a7`, in disposable
local package tarballs. Their SHA-256 values were:

- Core: `411312944bdf238224fc7160eb7733d1da14a37f77ea38ccdaae663b56cb61be`
- API: `cad736f8f68b13bb1facb9445f69a5f35ecbe6a425a66fa1551c5a72640c007e`

All 42 packaged Core migration files matched that source byte for byte. A
disposable Yurumeet source copy generated the 42-entry schema bundle and Worker
using Vite 6.4.3. Candidate Worker SHA-256:
`346605804b8f62dcc19c918de3aaff5e09266783b578b67ce107a6ef111337f8`.

The following isolated local workerd checks passed against that Worker and its
42-migration bundle:

- Release artifact smoke, including closed D1/KV/R2 restore and OIDC storage
  restore.
- Two-instance federation smoke, including a delivered and read-gated direct
  message, plus owner isolation and refusal of digest/actor tampering.
- Three-peer foreign-wire-ID smoke and SSRF smoke.
- Historical v0.1.2 password and OIDC update fixtures: 19 old ledger rows were
  preserved, 19 migrations skipped, and 23 applied to reach 42. OIDC prior
  issuer/session continuity and password re-login checks passed.

The historical fixture projection and OIDC migration-name check were adjusted
only in the disposable copy to describe 4.3.1's separate `0042` media and
`0043` issuer migrations. No 4.3.1 package version, integrity, URL, or lock was
written to the product repo. This is local candidate evidence; public npm,
Store/Host delivery, real issuer credentials, and live operator stores were not
changed or qualified.
