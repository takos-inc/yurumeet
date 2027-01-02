# Changelog

## Unreleased

## 0.2.10 - 2027-01-02

- On Cloudflare Workers, a visitor or another server that disconnects early no
  longer makes the requests of others fail. Requests share some work, such as
  reading the key of an account on another server. When the one that had started
  it left, the others that waited for it failed until Cloudflare replaced that
  Worker instance, so for example posts from that account were not accepted.
- Build the Worker from the published Core/API `4.3.9` pair. No migration is
  added. When updating from a version before `0.2.3`, follow the update
  requirements in the `0.2.3` release notes first.

## 0.2.9 - 2027-01-01

- **Update soon if your instance stores its data in Cloudflare D1.** Since
  `0.2.3`, replies from other servers to a post that your instance has were
  not stored: D1 refused the write, and the other server received `503`. They
  are stored again. A reply arrives by itself if the other server is still
  trying to deliver it. Otherwise, its author has to send it again.
- Rejecting a request with many messages from another server works on D1 again.
  It has failed since `0.2.3`.
- The Docker build was not affected.
- Build the Worker from the published Core/API `4.3.8` pair. No migration is
  added. When updating from a version before `0.2.3`, follow the update
  requirements in the `0.2.3` release notes first.

## 0.2.8 - 2027-01-01

- **Update soon if people can deploy apps to your instance with
  `POST /api/apps/:name/deploy`.** A deploy now needs an access token that the
  instance's sign-in service issued to this instance's OIDC client, for a
  person who has an account here. Sign in to the instance with OIDC once before
  the first deploy.
- When an account is deleted, the apps it deployed are deleted with it. A
  deploy for an account that is being deleted is refused with `409`. An account
  with more than 500 deployed files takes several passes: repeat the deletion
  until it succeeds, or leave the rest to the hourly clean-up.
- Apps of accounts that were deleted before this update stay online. To remove
  them, read the
  [Core notes on hosted apps](https://github.com/takos-inc/yurucommu-core/blob/v4.3.7/docs/design/durable-account-deletion.md#hosted-apps).
  Copies in browsers and caches can outlive the deletion, for up to an hour, or
  up to a year for files below an app's `assets/` directory.
- The paths, contents and content types of a deploy are all checked before the
  first file is written. If one is invalid, nothing is written.
- If the subject of a person at your sign-in service has characters other than
  letters, digits, `-`, `_`, `.` and `~`, that person can no longer deploy, and
  the apps deployed with it are no longer served. Takosumi Accounts issues no
  such subject.
- The Docker build supports this too. Its file storage still cannot hold a path
  that ends in `.meta.json`, contains `\`, or looks like `./a` or `a//b`. Such a
  deploy fails with `500`, and the files written before it stay.
- Build the Worker from the published Core/API `4.3.7` pair. No migration is
  added. When updating from a version before `0.2.3`, follow the update
  requirements in the `0.2.3` release notes first.

## 0.2.7 - 2027-01-01

- **Update every instance soon.** Edits and deletions of posts and messages now
  reach only the people who could see the original. Replace the running
  version: do not run an older Worker version next to this one.
- When a community is made private, the follows from other servers end. The
  instance sends them nothing more from that community and takes no posts from
  them. The hourly clean-up does the same for communities that are already
  private. If you open the community again, people on other servers have to
  follow it again.
- Copies that other servers already have cannot be taken back.
- Group chat messages are now edited and deleted only in the chat.
- A post to followers or to a community is sent again when its delivery was
  lost. On an instance installed from `deploy/takoform-edge-v2`, this includes
  posts from before `0.2.6` that did not go out.
- The Docker build now runs the regular clean-up at start and then every hour,
  as the other install methods do. It removes expired stories and uploads that
  were never used, and it sends deliveries that a restart interrupted. The
  first run after the update can have more to do than later ones.
- Build the Worker from the published Core/API `4.3.6` pair. No migration is
  added. When updating from a version before `0.2.3`, follow the update
  requirements in the `0.2.3` release notes first.

## 0.2.6 - 2027-01-01

- **Update every instance installed from `deploy/takoform-edge-v2`.** Its
  background delivery did not work. The Host chooses the queue names, but the
  module gave the Worker other names, so the Worker refused every queued
  message. Posts, follows and messages did not reach other servers, community
  posts did not reach member inboxes, and push notifications were not sent.
  Other install methods were not affected.
- To update, apply this version of the module with the same settings. Coming
  from `0.2.5`, only the Worker's settings change; the queues, the database and
  the files stay as they are. When updating from a version before `0.2.3`,
  follow the update requirements in the `0.2.3` release notes first.
- After the update, follows, replies, direct messages and reactions that were
  still waiting for other servers start to go out within about an hour. Posts
  to followers and posts to communities from before the update are not sent
  again, and push notifications that waited longer than about an hour may be
  lost.
- The Worker file and the migrations are the same as in `0.2.5`.

## 0.2.5 - 2027-01-01

- When a handle is released and registered again, the new holder no longer
  receives the previous holder's direct messages, posts addressed to them, or
  community memberships. People who wrote to the previous holder keep that
  conversation as a separate thread.
- Add migration `0044` (former recipient names). It makes the same separation
  once for existing direct messages and followers-only posts, where the stored
  rows prove that they were written to the previous holder. It deletes nothing.
  If a name was registered again before this update and the old rows give no
  such evidence, those rows are left as they are. If you ever recreated an
  account row by hand, read the
  [Core migration guide](https://github.com/takos-inc/yurucommu-core/blob/v4.3.5/migrations/README.md#migration-0044-and-reused-names)
  before applying it.
- Build the Worker from the published Core/API `4.3.5` pair. When updating from
  a version before `0.2.3`, follow the update requirements in the `0.2.3`
  release notes first.

## 0.2.4 - 2026-12-31

- Build the Worker from the published Core/API `4.3.4` pair. No migration is
  added. When updating from a version before `0.2.3`, follow the update
  requirements in the `0.2.3` release notes first.
- Accept signed-in realtime connections only from the app's own origin.
- Stop using the following lists of locked accounts for recommendations. Some
  people see fewer suggestions or lower mutual counts.

## 0.2.3 - 2026-12-31

- **Before updating an instance that already has Takosumi sign-in users**,
  register the original issuer once in its database, as described in the
  [Core migration guide](https://github.com/takos-inc/yurucommu-core/blob/v4.3.2/migrations/README.md).
  Without it, data and current sessions stay intact, but nobody, including the
  owner, can sign in with Takosumi again after signing out. Leave the instance
  on its current version if you cannot verify the original issuer or run that
  statement. New installations need no step.
- Build the Worker from the published Core/API `4.3.2` pair.
- Answer `404` for a deleted local account, hide private accounts in the actor
  list from people without a relationship to them, and clear the rows left under
  a freed handle when it is registered again.
- Add migrations through `0043`, including `0042` (scoped staged-media
  references) and `0043` (Takosumi sign-in issuer). Once those two are applied,
  do not reactivate a Worker built from Core `4.3.0` or earlier on that
  database; repair forward with a newer version.
- Direct users to the app owner if their sign-in provider needs verification.
  An ordinary login failure still offers a manual retry.
- Isolate hosted pages in a sandbox, validate attachment URLs before rendering
  them, and keep private media out of shared caches.
- Limit retained Docker KV data and reject malformed QR contact links.
- Keep the full QR code and profile identity visible in mobile landscape.

## 0.2.2 - 2026-12-25

- Adopt Core/API 4.2.1. A fresh managed install creates its first owner
  again: since 2026-10-29 Takosumi Accounts adds `app_role` to the signed
  `takosumi` ID-token claim, which Core 4.2.0 and earlier refused, so the first
  sign-in was rejected. Existing instances were unaffected. Migrations are
  unchanged.

- Adopt Core/API 4.2.0. The server sends standard Web Push itself with a VAPID
  key derived from `ENCRYPTION_KEY`, so browser notifications need no push
  gateway or hand-entered key. The service worker shows Declarative Web Push
  and opens only same-origin pages. The ignored
  `notification_push_web_push_public_key` variable and the `VITE_YURUME_*`
  build-time push fallback are removed; the gateway URL remains for native app
  pushers. Migrations are unchanged (35 files, byte-identical to Core 4.1.14).

## 0.2.0 - 2026-10-12

- Adopt the published Core/API 4.1.14 and its 35-migration schema bundle,
  including authentication revocation, media deletion fencing and guarded SQL
  fixes. Existing deployments must preserve their session hash salt and
  encryption key and follow the owning schema/update procedure.
- Validate the full-stack Worker through native D1, Queue and browser fixtures,
  including federation signatures, actor binding, delivery retries, foreign
  activity identifiers and private-network request refusals.
- Rehearse populated v0.1.2-to-current password and synthetic OIDC update/restore
  paths without changing a real installation. These fixtures do not establish
  a real issuer, physical-device or production-runtime qualification.
- Publish an immutable Worker from one clean source commit, verify the exact
  candidate and downloaded bytes, and append the actual release lock after
  publication. Managed installation remains closed pending Host conformance.

- Raise the `@takosjp/yurucommu-core` / `-api` floor to 4.1.5 and make
  `bun run check:core-release` part of `bun run check`, so a release that lacks
  a required export fails a commit instead of a deployment.
- Compose the Worker entry through the declared runtime lane, and let the engine
  own public-origin establishment. The product-local `APP_URL` shim used to make
  the origin always look configured, so the canonical origin was never pinned in
  KV and background deliveries had no origin at all.
- Give the portable lane a schema authority: a generated migration bundle with
  per-file digests, the Worker bytes embedded as module content, and the one
  Takoform override that keeps a D1-safe migration atomic on a host that
  enforces foreign keys.
- Rewrite `deploy/takoform/` onto Takoform provider 4.0.0. Every resource type
  the old module declared had been withdrawn, so no install could have run.
- Describe both modules in a `takosumi.com/v2.4` repository manifest and retire
  `install-options.json`.
- Own the two deploy surfaces that had no entrypoint: `yurumeet-worker-release`
  (create-only, immutable GitHub Release with exact readback) and
  `yurumeet-site` (Cloudflare Pages with immutable and public readback).
- Chain `bun run check:opentofu` into `bun run check` and install OpenTofu in
  CI. Nothing in the gate had looked at the OpenTofu modules, which is why a
  module pinning a withdrawn vocabulary stayed green.

## 0.1.2 - 2026-07-19

- Publish the optional Capsule Source Options chooser for the existing
  Cloudflare OpenTofu module.

## 0.1.1 - 2026-07-16

- Make Takosumi migration-only activation materialize core dependencies on a fresh runner checkout.

## 0.1.0 - 2026-07-16

- Ship the first Yurumeet talk-first fullstack Worker release.
- Support Takosumi Accounts OIDC alongside bootstrap password login.
- Include home, talk, timeline, Story, profile, community, notification, bookmark, moderation, and browser push surfaces.
- Add direct Cloudflare and Takosumi-managed OpenTofu deployment paths.
- Add a post-deploy functional probe for shell, health, discovery, authentication, timeline, talk contacts, and notifications.
