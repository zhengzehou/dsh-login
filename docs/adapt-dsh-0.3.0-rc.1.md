# Adapting dsh-login to DSH 0.3.0-rc.1

> Follow-up to [`docs/adapt-dsh-0.2.3-alpha.2.md`](adapt-dsh-0.2.3-alpha.2.md)
> (0.3.20). Watch cycle 2026-12-14. Static re-pin + wire-surface reclassification;
> **no architecture rewrite**. Still no native multi-user support upstream (§5).

## 1. Version detection

| source | value at detection (2026-12-14) |
|---|---|
| npm dist-tags | `@deepseek-ai/dsh` `latest` → **0.3.0-rc.1**, `next` → 0.3.0-rc.1, `alpha` → 0.3.0-alpha.1. `0.3.0-rc.1` is the newest publishable line. |
| published versions | 0.3.0 adds `0.2.3-alpha.3`, `0.2.3-alpha.4`, `0.3.0-alpha.1`, `0.3.0-rc.1` above the previously tracked 0.2.3-alpha.2. |
| git tags | `dsh-v0.3.0-alpha.1`, `dsh-v0.3.0-rc.1` present locally in `E:\workspace\vscode\dsh\deepseek-harness`. |
| semver fit | dsh-login 0.3.29 shipped all six `dsh-*` peers as `>=0.2.3-alpha.1 <0.3.0-0`, so **0.3.0 did not satisfy any of them** — the plugin could not be resolved on a 0.3.0 profile. `cordis ~4.2.0-alpha.1` / `schemastery ~3.20.0-alpha.1` still admit the now-stable 4.2.0 / 3.20.0, but devDeps were re-pinned to the release tuple. |
| engines | DSH 0.3.0 requires `^24.22.3 || >=26.13.1`; dsh-login declared `^22.19.0 || >=24.0.0`. Raised to match. The machine's default node is 22.23.4; verification used the installed **Node 24.22.3** at `C:\Users\zhengmingzhi\AppData\Local\Programs\node-24.22.3`. |
| dump source | npm tarballs of `@deepseek-ai/dsh@0.3.0-rc.1` installed into an isolated dir (`D:\WorkBuddy\dsh-030-probe`), then copied the 52 `lib/typert.remote-client.d.ts` artifacts into a `packages/`-shaped checkout for `scripts/dump-wire-surface.mjs --version 0.3.0-rc.1`. |

## 2. What 0.3.0 actually changed

Two changes matter to dsh-login; the rest of the 9552-file diff is vendor/version
stamping and unrelated product work.

### 2.1 Wire surface: 264 → 326 methods (+69 / −7)

This is the first line move since 0.2.3-alpha.1 that changes the wire registry.
The new snapshot (`tests/fixtures/wire-surface.json`) is regenerated from the
0.3.0-rc.1 `@deepseek-ai` packages and pinned by `WIRE_SURFACE_DSH_VERSION`.

Retired (7):

| removed | replacement / fate | old bucket |
|---|---|---|
| `session.modelCatalog` | `models.catalog` | user |
| `session.initializeDefaultModel` | `models.initializeDefaultModel` | user |
| `session.canOpenWorkspacePath`, `session.openWorkspacePath`, `session.workspacePathApplications` | dropped | user |
| `claudeCodeMods.pressBand`, `claudeCodeMods.watchBand` | dropped | admin |

The two `models.*` renames are the important ones: `session.modelCatalog` is the
exact method issue #4 was filed about (choosing a model landed on a `forbidden`
envelope for ordinary users). Left unpatched, 0.3.0 would have reintroduced that
regression. `tests/wire-surface.spec.ts` and `tests/api-bridge-auth.spec.ts`
issue-#4 cases were updated to the new spelling.

Added (69), classified by dsh-login's standing rule — session-scoped features are
user; host configuration, credentials, device/plugin management and host-side
code execution are admin:

- **user (36)**: `appCast.*` (3), `desktopFiles.*` (3), `frameForwarding.*` (2),
  `models.catalog` / `models.initializeDefaultModel`, `officePreview.*` (14),
  `readAloud.*` (5), `sessionAutoResume.*` (2), `subagents.selectModelByUser`,
  `terminal.handBack`, `workspace.archiveAllSessions`.
- **admin (33)**: `agentPresets.composed`, `connectors.*` (6), `cuaAccess.*` (6),
  `deviceHub.*` (5), `execHostOption.*` (4), `forgePanel.*` host/review writes (8),
  `liveshareShares.*` management (3).

Resulting buckets: **189 user / 136 admin / 1 host-internal**, a total disjoint
coverage of all 326 methods (verified by `tests/wire-surface.spec.ts`).

### 2.2 Remote browser auth became device-scoped

0.3.0's `packages/client/remote-connection` gained `remote-sessions.ts` and
`remote-credentials.ts`: browser authentication is no longer a single cookie
mapped to one owner Peer. It now registers a device-fingerprint-aware provider
on `connection.authentication`, binds owners to `deviceHub`, adds a
`webserver/upgrade` listener, and can revoke a logged-in device. Two new config
fields (`browserLogout`, `logoutRealm`) and a new `dsh-device-hub` package came
with it.

This was the main compatibility risk: `connection.authentication` is an ordered
registry (first live Peer wins), so a provider that claims a request before
dsh-login's would bypass the per-user identity tag. §4 shows it does not.

## 3. Seams checked — byte-stable or verified

| seam | 0.3.0 status | evidence |
|---|---|---|
| `webserver/request` waterfall (root route, 0.3.20 fix) | unchanged | `packages/host/webserver/src/index.ts:68` and `:654` are byte-identical to 0.2.3-alpha.2; the published `lib/types/index.d.ts` still declares `'webserver/request'`. |
| `connection.authentication` registry | unchanged | `packages/client/connection/src/authentication.ts` has no diff; `register()` still appends and returns a disposer. |
| `connection.createPeer({ principal: { kind: 'owner' } })` | unchanged | signature present in `rpc.ts` / `rpc-host.ts`; `createPeer` still exists. |
| `dispatchRpc` / `openWireStream` (issue #11 stream guard) | present | `packages/api/gateway/src/index.ts` defines both; runtime probe on the installed 0.3.0-rc.1 gateway returns `function` for both prototypes. |
| `webserver/index-inject` / `webserver/authorize` | unchanged | `packages/host/webserver/src` has zero diff across the whole 0.2.3-alpha.2 → 0.3.0-rc.1 range. |
| `connection/request` bridge hook | unchanged | no diff in `packages/client/connection/src/authentication.ts`; the hook relies on the same registry. |

Non-seam changes that do not affect the plugin: `http-bridge.ts` now avoids a
body-bearing `Request` for GET/HEAD in streaming body mode; `remote-connection`
index/login pages/pairing were substantially rewritten but mount the same
`webserver/request` and exact `/` route shapes.

## 4. Live verification (Node 24.22.3 + 0.3.0-rc.1)

Isolated verification copy at `D:\WorkBuddy\dsh-login-030-verify`: project source
re-copied without `node_modules`/`dist`, `package-lock.json` removed, then
`npm install` under Node 24.22.3 resolved the exact 0.3.0-rc.1 tuple
(cordis 4.2.0, schemastery 3.20.0, loader/include 1.2.0, all `@deepseek-ai/*`
at 0.3.0-rc.1). `npm run build` succeeded on Node 24.

A focused seam script (`verify-seams.mjs`) ran against the real installed
packages with these results:

```
[provider] upstream calls = 1 | peer = p1 | user = {"username":"alice","isAdmin":false} | anon = 401
[dispatch] dispatchRpc = function | openWireStream = function
[root] webserver/request in webserver types = true
```

Interpretation:

- **Provider order is safe.** With an upstream provider registered first
  (returning `undefined` for a `dsh_session` cookie, as remote-connection's
  device-fingerprint provider does), the real `ConnectionAuthentication`
  registry falls through to dsh-login's provider, which mints a tagged owner
  Peer. An anonymous request is still rejected with 401.
- **The stream guard still has its targets** on the real gateway object.
- **The root-route waterfall event is still declared** by the webserver.

Full suite under this environment: **26 passed / 2 failed files, 384 / 392
tests** — the same 8 failures as the pre-change baseline on Node 22
(`plugin-entry.spec.ts` 7 + `web-auth.spec.ts` 1, all full-composition assertions
answering 404/401). They reproduce identically on the untouched tree, are not
caused by the 0.3.0 re-pin, and are treated as a pre-existing fixture/setup
issue (see §6).

## 5. Upstream multi-user status

Unchanged: DSH 0.3.0 still has no native user accounts or login UI. Its RBAC and
device-scoped browser sessions address non-owner Peers (Remote viewers, paired
devices); dsh-login's users all arrive as owner Peers and remain the account /
authentication layer. The device-hub work in 0.3.0 is host-device management,
not a multi-user model.

## 6. Known limitations / follow-ups

- The 8 full-composition baseline failures are not resolved here. Before
  claiming a fully green 0.3.0 profile, the `cordis.yml` fixture used by
  `plugin-entry.spec.ts` / `web-auth.spec.ts` under loader 1.2.0 needs a separate
  fix — those tests 404 on `/api/auth/setup` even on the untouched tree.
- `src/api-filter.ts` was regenerated by a script that gathered the original
  per-namespace comments at the top of each Set. Semantics are intact, but the
  comments no longer sit next to the methods they describe; tidy if desired.
- A packed 0.3.30 tarball with these changes has **not** been published or
  installed into the user's `~/.dsh` profile. This cycle is source-only.
- The classes in §2.1 are deployment-policy decisions (e.g. `deviceHub.*` and
  `forgePanel.*` admin-only). Revisit if upstream changes their trust shape.

## 7. Files changed

- `package.json` — engines, six peer unions, devDependencies tuple.
- `tests/fixtures/wire-surface.json` — regenerated 326-method snapshot.
- `src/api-filter.ts` — version constant, three reclassified buckets, header note.
- `tests/wire-surface.spec.ts` — bucket sizes, snapshot size, renamed issue-#4 cases.
- `tests/api-bridge-auth.spec.ts` — renamed issue-#4 endpoint.
