# Adapting dsh-login to DSH 0.4.0-alpha.1

> Follow-up to [`docs/adapt-dsh-0.3.0-rc.1.md`](adapt-dsh-0.3.0-rc.1.md)
> (0.4.1). Watch cycle 2026-12-24. Peer-range widening + wire-surface
> reclassification, keeping **one build serving both the 0.3.x and 0.4.x
> lines**; **no architecture rewrite**. Still no native multi-user support
> upstream (§5).

## 1. Version detection

| source | value at detection (2026-12-24) |
|---|---|
| npm dist-tags | `@deepseek-ai/dsh` `latest` → 0.3.0-rc.4, `next` → 0.3.0-rc.5, `alpha` → **0.4.0-alpha.1**. `0.4.0-alpha.1` is the newest publishable line. |
| installed runtime | `@deepseek-ai/dsh@0.4.0-alpha.1` installed globally (Node 26.15.0); every nested `@deepseek-ai/*` package is 0.4.0-alpha.1; cordis 4.2.2-alpha.3, schemastery 3.20.2-alpha.3, cordis-plugin-include/loader 1.2.2-alpha.3. |
| semver fit | the six `dsh-*` peers all ended at `>=0.3.0-alpha.1 <0.4.0-0`, so **0.4.0-alpha.1 satisfied none of them**. `evaluatePluginCompatibility(pkg, {}, '0.4.0-alpha.1')` (from the 0.4 `dsh-app-boot`) returned unmet requirements for `dsh-client-connection`, `dsh-credentials`, `dsh-host-frontend-static`, `dsh-host-webserver`, `dsh-settings`, `dsh-web-frontend` (`exempted: false`), which makes the 0.4 profile preflight disable the plugin row. **Pre-0.3 support is dropped**: the six peers are now just the two lines `>=0.3.0-alpha.1 <0.4.0-0 || >=0.4.0-alpha.1 <0.5.0-0`, cordis is `~4.2.0-alpha.1` and schemastery `~3.20.0-alpha.1`. With that, `evaluatePluginCompatibility` returns `undefined` (compatible) for `0.3.0-alpha.1`, `0.3.0-rc.1`, `0.3.0-rc.5`, `0.4.0-alpha.1` and `0.4.0`, and **INCOMPATIBLE** for `0.2.3-alpha.2` (intended). |
| engines | unchanged at `^24.22.3 || >=26.13.1`, which already matches 0.4's floor. |
| devDeps | re-pinned to the 0.4.0-alpha.1 tuple (`@deepseek-ai/dsh`, `dsh-brand`, `dsh-client-connection`, `dsh-client-modules`, `dsh-credentials`, `dsh-host-frontend-static`, `dsh-host-webserver`, `dsh-scope`, `dsh-session`, `dsh-settings`, `dsh-web-frontend`), cordis `~4.2.2-alpha.3`, schemastery `~3.20.2-alpha.3`, cordis-plugin-include/loader `~1.2.2-alpha.3`. |
| lockfile | `package-lock.json` was stale at 0.3.19 (0.2.3-alpha.2 deps) and blocked a fresh resolution; it was deleted and regenerated from the 0.4 tuple (699 packages). |
| dump source | the 53 `lib/typert.remote-client.d.ts` artifacts of the installed 0.4.0-alpha.1 packages, copied into a `packages/`-shaped temp checkout and fed to `scripts/dump-wire-surface.mjs --version 0.4.0-alpha.1`. (0.3.0 had 52 — the extra one is `dsh-client-ui-worktree`.) |

## 2. What 0.4.0-alpha.1 actually changed

### 2.1 Wire surface: 326 → 335 methods (+19 / −10)

The snapshot (`tests/fixtures/wire-surface.json`) is regenerated from the
0.4.0-alpha.1 packages and pinned by `WIRE_SURFACE_DSH_VERSION`.

Retired (10):

| removed | replacement / fate | old bucket |
|---|---|---|
| `forgePanel.cancelWorktree`, `forgePanel.continueInProject`, `forgePanel.retryWorktree`, `forgePanel.stopCreation`, `forgePanel.worktreeBases`, `forgePanel.worktreeCleanup` | moved to the new `worktreeUi.*` namespace (`dsh-client-ui-worktree`) | user |
| `session.page` | dropped (no direct replacement; `session.follow` / `events` / `projections` remain) | user |
| `execHostOption.clearSelection`, `execHostOption.setSelection`, `execHostOption.state` | dropped; replaced by `execHostOption.connect` / `createWorkspace` / `watchHosts` | admin |

Added (19), classified by dsh-login's standing rule (session-scoped features
are user; host configuration, credentials, device/plugin management and
host-side code execution are admin) and cross-checked against upstream's
`dsh-experimental-liveshare/src/endpoint-classification.ts`:

- **user (16)**:
  - `worktreeUi.*` (10: `cancelWorktree`, `continueInProject`, `follow`,
    `requestWorktree`, `restoreWorktree`, `retryWorktree`, `revisit`,
    `stopCreation`, `worktreeBases`, `worktreeCleanup`) — every method takes a
    `sessionId: SessionId`; same Session-scoped trust shape as the
    `forgePanel.*` worktree methods they replace.
  - `agentPresets.label` — upstream `reader-session-read` ("the page labels a
    visible Session's preset"); it returns only the display `id` / `name` /
    `description` of the preset a Session already runs under. The authoring
    methods (`list` / `read` / `select` / `composed`) stay admin-only.
  - `session.resumeQueue` — wakes an idle Agent to consume its already-pending
    inbox; owner Session queue, same scope as `session.updateQueue`.
  - `userQuestions.holdTimeout`, `userQuestions.watchTimeout` — pause/observe
    the expiry of a pending question; resolved against the caller's own Agent,
    same scope as `userQuestions.answer` / `attachWait`.
  - `workspace.checkResources`, `workspace.updateEnvironment` — read which
    directories of a saved environment exist on the Host and replace that
    environment's resource list; same workspace scope as `create` / `rename` /
    `delete`.
- **admin (3)**: `execHostOption.connect`, `execHostOption.createWorkspace`,
  `execHostOption.watchHosts` — host execution-host connection plumbing
  (open a host connection, create a placeholder workspace directory, stream
  host handles), joining the already-admin `execHostOption.listDirectories`.

Resulting pinned 0.4 buckets: **198 user / 136 admin / 1 host-internal**, a
total disjoint coverage of all 335 methods.

### 2.2 One build for both 0.3.x and 0.4.x

Because the peer ranges admit every 0.3.x and 0.4.x line, the buckets keep the
10 methods retired in 0.4.0-alpha.1 in their old buckets and export them as
documented legacy sets:

- `LEGACY_0_3_USER_METHODS` (7): `session.page` + the six
  `forgePanel.*Worktree*` / `forgePanel.continueInProject` / `stopCreation`
  methods.
- `LEGACY_0_3_ADMIN_METHODS` (3): `execHostOption.clearSelection` /
  `setSelection` / `state`.

On 0.4 those endpoints do not exist, so the extra entries are inert; on 0.3
ordinary users keep `session.page` and the `forgePanel` worktree calls (which
the 0.3 UI calls), and admins keep the selection methods. Effective sizes:
`USER_ALLOWED` 205, `ADMIN_ONLY_METHODS` 139, `HOST_INTERNAL_METHODS` 1 (union
345). `tests/wire-surface.spec.ts` subtracts the legacy sets and still enforces
the pinned 0.4 surface exactly (335, no missing / no dead entries), and adds
tests that the 0.4 additions are classified and the 0.3-only methods stay
classified. `isKnownWireMethod` also recognizes the legacy names, so a 0.3
denial is not misreported as an upstream rename.

### 2.3 `agentPresets` became a mixed namespace

`agentPresets.label` is the first user-reachable method of that namespace, so
`ADMIN_ONLY_TWO_SEGMENT_DOMAINS` in `src/capabilities.ts` no longer lists
`agentPresets` (the legacy singular `agentPreset` stays). Removing it keeps the
invariant that the two-segment deny list never overlaps the advertised
ordinary-user domain surface; the namespace is now method-gated by the
allow-list, and `tests/capabilities.spec.ts` asserts that an ordinary user sees
`agentPresets.label` but not `agentPresets.select`. (`isUserDeniedTwoSegment`
is not on the enforcement path — the bridge and dispatch walls gate per
method.)

## 3. Seams checked — unchanged or verified

| seam | 0.4.0-alpha.1 status | evidence |
|---|---|---|
| `webserver/request` waterfall (root route), `authorize` / `index-inject` / `upgrade` events, fallback seat, `renderIndex` | unchanged | `dsh-host-webserver` source diff vs 0.3 is comments/type split only; published types still declare `webserver/request`; `registerFallback` present. |
| `connection:authentication` registry | renamed with a colon, still compatible | 0.4 declares `super(ctx, 'connection:authentication')` and `HostConnectionService` exposes `readonly authentication`; Cordis normalizes `.` → `:`, so dsh-login's `ctx.inject(['connection', 'connection.authentication'])`, `register(provider)` and `authenticate(request)` still hit it. |
| `connection.createPeer({ principal: { kind: 'owner' } })`, `PeerScope.dispose()` | unchanged | same signatures in `dsh-client-connection`. |
| `dispatchRpc` / `openWireStream` shadows | present | probed on the installed 0.4 package: `TypertGatewayService.prototype` still owns both methods; `dsh-api-gateway` source is byte-identical to 0.3. |
| `connection/request` bridge hook | unchanged | `http-bridge.ts` / `api-path.ts` identical to 0.3. |
| `web-runtime` row id in `cordis.patch.yml` | still present | the 0.4 `dsh-web-app` patch still declares the row (`id: web-runtime`) dsh-login disables. |
| `sessionController.create/list`, `workspaceRegistry.create`, `configEditor` | unchanged | same signatures in the 0.4 packages; `session.list` still returns `{ items }`. |
| `settings.update` | unchanged | `dsh-settings` identical to 0.3. |
| client `slots` / `locale` / `settings.section` / `sidebar.panellist` / `main` + `Button` / `Input` / `Modal` / `RiskConfirmation` | present | `dsh-client-ui-renderer`, `dsh-client-locale`, `dsh-client-ui-settings`, `dsh-client-ui-primitives` still declare them. |
| `__DSH_BOOT__` boot graph (`ui-gate.ts`) | unchanged shape | `dsh-client-modules` diff vs 0.3 is comments + one import path (`./client/manifest.ts` → `./protocol.ts`); `graphFor(principal)` still returns schema defaults for non-owners, and dsh-login's peers are owners. |
| `@deepseek-ai/dsh-web-frontend/dist/index.html` | resolvable | exports still `{ "./dist/*": "./dist/*", "./package.json": "./package.json" }`. |

Non-seam change that does not affect the plugin: 0.4's `dsh-web-app` no longer
provides the `webRuntime` service (only `webApp`); dsh-login provides both
itself and disables the upstream `web-runtime` row, so this is inert.

## 4. Verification (Node 26.15.0 + 0.4.0-alpha.1 devDeps)

- `npm install` from a fresh resolution: 699 packages; `npm run build` OK
  (`dist/index.js` 195.5 kb), `npm run verify:imports` OK, legacy runner
  `40 passed / 0 failed`.
- `vitest run`: **30 files pass / 1 fail, 451 / 457 tests**. The 6 failures are
  all in `tests/loopback-relay.spec.ts` and fail with
  `listen EADDRNOTAVAIL: address not available 127.0.0.2` — the sandbox does not
  allow binding that loopback alias; unrelated to this adaptation. The 8
  full-composition baseline failures carried over from the 0.3 cycle
  (`plugin-entry.spec.ts` 7 + `web-auth.spec.ts` 1) now **pass** on
  Node 26 + 0.4.0-alpha.1.
- `tests/wire-surface.spec.ts`: 205 / 139 / 1 + legacy 7 / 3; pinned 0.4
  coverage 335 exact; new 0.4 additions and 0.3 legacy tests pass.
- compatibility preflight: old manifest **INCOMPATIBLE** on 0.4.0-alpha.1; new
  manifest **compatible** on 0.3.0-rc.1, 0.3.0-rc.5, 0.4.0-alpha.1 and 0.4.0.
- runtime probe against the installed 0.4 packages:

```
gateway proto TypertGatewayService [ 'dispatchRpc', 'openWireStream' ]
webserver/request in types: true
registerFallback: true
connection:authentication: true
register/authenticate in auth types: true true
web-frontend dist/index.html exists: true
web-app provides webApp: true | webRuntime: false
```

## 5. Upstream multi-user status

Unchanged: DSH 0.4.0-alpha.1 still ships no native user accounts or login UI.
dsh-login remains the account / authentication layer. The 0.4 liveshare
endpoint-classification table (reader / owner-only) is an upstream viewer
policy, used here only as a hint for classifying the new wire methods.

## 6. Known limitations / follow-ups

- 0.4.0-alpha.1 is an alpha. When 0.4.0 beta/rc/final lands, re-run the watch:
  regenerate the snapshot, re-check the seam table, and re-run the suite.
- Support floor is **0.3.0-alpha.1**: pre-0.3 versions are no longer accepted
  by the peers (and the old 0.1.x/0.2.x peer unions were removed from
  `package.json`). The 0.3 legacy wire entries stay because 0.3.x is still
  supported; the runtime feature-detection shims that older lines used (e.g.
  the pre-`connection:authentication` cookie handshake) are harmless no-ops on
  0.3+ and were left in place.
- `package-lock.json` was regenerated from scratch (it had been stale since
  0.3.19), so its diff is large; CI's `npm ci` now resolves the 0.4 tuple.
- Version is still 0.4.1; no release bump, pack or publish was done in this
  cycle.
- The 6 `loopback-relay` failures are environment-specific (127.0.0.2 bind);
  re-run on a normal host to confirm.
- The legacy sets are a deliberate dual-line policy. If 0.3.x support is
  dropped later, delete the two legacy sets and the 10 entries from the
  buckets, then tighten the coverage test.
- The classes in §2.1 are deployment-policy decisions (e.g. `execHostOption.*`
  admin-only, `agentPresets.label` user). Revisit if upstream changes their
  trust shape.

## 7. Files changed

- `package.json` — six peers simplified to the two supported lines
  (`>=0.3.0-alpha.1 <0.4.0-0 || >=0.4.0-alpha.1 <0.5.0-0`; pre-0.3 unions
  dropped), cordis `~4.2.0-alpha.1`, schemastery `~3.20.0-alpha.1`;
  devDependencies re-pinned to the 0.4.0-alpha.1 tuple (cordis 4.2.2-alpha.3,
  schemastery 3.20.2-alpha.3, include/loader 1.2.2-alpha.3).
- `cordis.patch.yml`, `src/config.ts` — comments updated for the 0.3+ floor
  (no pre-0.3 handshake / degradation notes).
- `package-lock.json` — regenerated against the 0.4 tuple.
- `tests/fixtures/wire-surface.json` — regenerated 335-method snapshot for
  0.4.0-alpha.1.
- `src/api-filter.ts` — `WIRE_SURFACE_DSH_VERSION = '0.4.0-alpha.1'`, 16 user
  + 3 admin additions, `LEGACY_0_3_USER_METHODS` / `LEGACY_0_3_ADMIN_METHODS`,
  header and namespace notes.
- `src/capabilities.ts` — `agentPresets` removed from the two-segment admin
  deny list (mixed namespace, method-gated).
- `tests/wire-surface.spec.ts` — legacy-aware coverage/dead-entry checks,
  bucket counts (205 / 139 / 1 + 7 / 3 legacy), 335 snapshot length, new 0.4
  classification and 0.3 legacy tests.
- `tests/capabilities.spec.ts` — `agentPresets` mixed-domain expectations.
- `dist/index.js`, `dist/index.js.map` — rebuilt.
