/**
 * Pure physical-layer permission predicates for the dsh-login gateway.
 *
 * In DSH ≥ 0.1.5-alpha.1 dsh-login no longer takes over the `/api` carrier
 * (see docs/adapt-dsh-0.1.5.md, option A): the native `connection` +
 * `api-gateway` transport owns `/api`, and dsh-login composes its login wall
 * and — via the remote/controller layer — its per-user ownership enforcement on
 * top. What remains here is the pure, package-independent predicate surface that
 * `capabilities.ts`, the `/api` bridge wall and the remote guard rely on.
 *
 * ── 0.3.6: the allow-list is now the *real* wire surface ─────────────────────
 * Until 0.3.5 this set still carried the pre-0.1.5 `RpcMethodMap` spellings
 * (`session.history`, `session.models`, `llm.providers`, `skill.list`,
 * `goal.*`, `respond`, `host.describe`, …). Upstream had long since renamed
 * every one of them, so ~20 entries were dead and the live methods they were
 * meant to describe were denied — which is exactly what issue #4 reports
 * (choosing a model, picking a workspace directory, and the settings→models
 * page all landed on a `forbidden` envelope for ordinary users).
 *
 * The lists below are transcribed from the typert wire registry of DSH
 * 0.4.0-alpha.1 (`TypertRemoteMap`, one `'<namespace>/<method>'` key per
 * endpoint, 335 in total). The 0.3.0 line was 326 methods; 0.4.0 adds 19 and
 * retires 10. The new `worktreeUi.*` namespace takes over the Session-scoped
 * worktree lifecycle methods that used to live under `forgePanel.*`
 * (`cancelWorktree`, `continueInProject`, `retryWorktree`, `stopCreation`,
 * `worktreeBases`, `worktreeCleanup`) and mirrors the worktree UI streams
 * (`follow`, `revisit`, `requestWorktree`, `restoreWorktree`); `session.page`
 * is retired; `execHostOption.*` drops the host selection pair and gains
 * `connect` / `createWorkspace` / `watchHosts` (execution-host plumbing,
 * admin-only); `agentPresets.label`, `session.resumeQueue`,
 * `userQuestions.watchTimeout` / `holdTimeout` and
 * `workspace.checkResources` / `updateEnvironment` join the per-user surface.
 *
 * ── one build, two wire lines (0.3.x + 0.4.x) ───────────────────────────────
 * The `dsh-*` peer ranges admit every 0.3.x and 0.4.x line, so the buckets
 * below are the union of both: the 10 methods retired in 0.4.0-alpha.1 stay
 * in their old buckets (see {@link LEGACY_0_3_USER_METHODS} /
 * {@link LEGACY_0_3_ADMIN_METHODS}) so an ordinary user on a 0.3 profile
 * keeps `session.page` and the `forgePanel.*` worktree calls. On 0.4 those
 * endpoints do not exist, so the extra entries are inert. The coverage test
 * subtracts the legacy sets and still requires the 0.4 surface to be
 * classified exactly.
 *
 * The 0.2.3-alpha.1 baseline that introduced this exhaustive approach was
 * 264 methods; alpha.1 added 38 and removed one (`forgePanel.branches`).
 * The additions were four new namespaces —
 * `connectorAccounts` (host connector credentials), `remoteConnection`
 * (pairing/QR login and host network exposure), `pluginEvents` (the live
 * plugin-graph stream) and `sessionStatus` (the per-session read/unread mark
 * stream) — plus the global `forgePanel.review*` family (a code-host review
 * controller addressed by URL, not by Session, whose host credentials can
 * merge any pull request), `permissionPresets.set` (the per-session approval
 * policy write behind the picker) and four session-scoped forge panel reads
 * (`changesLens`, `extensions`, `revisit`, `worktreeBases`). They
 * are a **total, disjoint classification** of that surface:
 *
 *   - {@link USER_ALLOWED}        – per-user, session/agent-scoped features.
 *   - {@link ADMIN_ONLY_METHODS}  – host configuration, credentials, plugin
 *                                   management, admin UI surfaces, host-side
 *                                   code execution.
 *   - {@link HOST_INTERNAL_METHODS} – never browser-initiated (first-use host
 *                                   plumbing); denied to ordinary users and not
 *                                   advertised to admins either.
 *
 * `USER_ALLOWED ∪ ADMIN_ONLY_METHODS ∪ HOST_INTERNAL_METHODS` must equal the
 * pinned registry plus the documented 0.3 legacy entries. tests/wire-surface.spec.ts
 * enforces that against the vendored snapshot (tests/fixtures/wire-surface.json)
 * and, when a harness checkout is reachable, against the live registry — so an
 * upstream rename fails the build instead of silently denying a user feature.
 */

export interface AuthUser { username: string; isAdmin: boolean }

/** DSH release the snapshots in this file were transcribed from. */
export const WIRE_SURFACE_DSH_VERSION = '0.4.0-alpha.1'

/**
 * The user-facing wire surface: every method an ordinary (non-admin) user may
 * call through the `/api` carrier.
 *
 * Rule of thumb: a method belongs here when it acts *within* the caller's own
 * user scope — their sessions, workspaces, goals, terminals, uploads, speech
 * preferences, scheduled runs — or reads a catalog the client needs to render
 * (llm provider/model catalogs, permission presets, skills, slash commands).
 * Anything that reconfigures the instance, exposes operator credentials, or
 * executes host-side code is in {@link ADMIN_ONLY_METHODS} instead.
 *
 * Note: the wall only gates POST (the unary RPC carrier). Stream methods
 * (`*.follow`, `terminal.attach`, `userQuestions.attachWait`, …) travel over
 * the `/api/events.mux` WebSocket, but they are listed here anyway so the
 * remote guard — which denies at the dispatch layer, streams included — stays
 * consistent with the bridge wall.
 */
export const USER_ALLOWED: ReadonlySet<string> = new Set([
  // ── session: the conversation surface ─────────────────────────────────────
  // `page` replaced the old `session.history` (retired upstream in
  // 0.4.0-alpha.1; kept here as a 0.3 legacy entry); `selectModel` is the
  // model picker; `control` is the per-session steering stream; `projections`
  // is the timeline projection. 0.4.0 adds `resumeQueue`, which wakes an idle
  // Agent to consume its already-pending inbox in original order.
  // ── workspace: the sidebar tree (read + the user's own mutations) ─────────
  // `follow` is the tree snapshot stream (the old `workspace.list`); every
  // mutation carries ids the guard ownership-checks. 0.4.0 adds
  // `checkResources` / `updateEnvironment`: reading which directories of a
  // saved environment exist on the Host and replacing that environment's
  // resource list — the same workspace scope as `create`/`rename`/`delete`.
  // ── goals: per-session goal tracking (renamed from `goal.*`) ──────────────
  // ── subagents: the caller's own agent subtree ─────────────────────────────
  // 0.2.2-rc.2 renames `interruptByParent` → `interruptByUser` (the human
  // interrupting their own tree; same session scope).
  // ── agentTeams: the caller's own root session's Team mode ─────────────────
  // 0.2.2-rc.2 adds the single-method namespace: toggling Team tools for the
  // root Session (`agentId: SessionId`, resolved and ownership-checked like
  // `session.*`; descendants are rejected server-side).
  // ── actionCards: user actions on in-chat cards ─────────────────────────────
  // `act` applies one verb to one card of the displayed Session; the Gateway
  // resolves `agent` server-side from the Session id, so it reaches only the
  // caller's own conversation (same trust shape as `terminal.*`).
  // ── forgePanel: the per-session git worktree / change-request panel ────────
  // Every method below is Session-scoped (first wire arg `sessionId: SessionId`,
  // a resource the Gateway resolves and the remote guard ownership-checks): it
  // inspects the Session's own checkout, follows, reviews or merges the
  // Session's bound change requests (0.2.2-alpha.3 adds the CI-checks read
  // `changeRequestChecks` and the review publisher `submitReview`; 0.2.2-rc.2
  // adds the commit/review/diff-base/reviewer reads, the review writer
  // `changeRequestReviewWrite`, the branch update, rerun-checks, per-file
  // viewed state and worktree cleanup — the same trust shape as the
  // already-admitted `merge`/`markReady`/`submitReview`, since they act on the
  // Session's own code host exactly like merging does),
  // and creates/enters worktrees for that Session — the same
  // trust shape as `terminal.*` (the agent can already run git/shell for the
  // user inside the Session's world). Host-wide secrets are not touched; the
  // sign-in probe reports only the state of the code host of the Session's
  // own checkout.
  //
  // 0.2.3-alpha.1 moves the *global* review controller (every `review*` method,
  // addressed by repository URL with no Session resource) into the same
  // namespace. Those are NOT Session-scoped: they act through the host's forge
  // credentials on whatever pull request the URL names, `reviewMerge` included,
  // so they are classified admin-only below. The four alpha.1 additions kept
  // here (`changesLens`, `extensions`, `revisit`, `worktreeBases`) are
  // Session-scoped reads like their neighbours. `forgePanel.branches` was
  // retired upstream in this release.
  // 0.4.0-alpha.1 moves the worktree lifecycle out of this namespace into the
  // new `worktreeUi.*` (`cancelWorktree`, `continueInProject`, `retryWorktree`,
  // `stopCreation`, `worktreeBases`, `worktreeCleanup`): those six retired
  // `forgePanel.*` spellings stay here as 0.3 legacy entries. `worktreeUi.*`
  // also carries the Session-scoped `follow` / `revisit` / `requestWorktree` /
  // `restoreWorktree` streams (same trust shape as the forgePanel ones that
  // remain above), so the whole namespace is user-reachable.
  // ── llm: the provider/model catalogs the picker renders ───────────────────
  // (`llm.providers`/`llm.models` never existed on this wire line; these are
  // the real names — discovery is what settings→models failed on in issue #4.)
  // ── skills: the slash-command skill list (`skills.list`) ──────────────────
  // ── job: the background job controller ────────────────────────────────────
  // ── terminal: the sidebar terminal ────────────────────────────────────────
  // Every method is session-agent-scoped by the Gateway (the `agent` argument
  // is supplied server-side, never by the browser), so it stays inside the
  // caller's own agent subtree — the same trust boundary as `session.prompt`
  // (an agent can already run shell for the user). `list`/`retain` address a
  // session explicitly and are ownership-checked. NOTE: since 0.1.6-alpha.2
  // user terminals run with the execution environment's system-user
  // permissions (no Agent sandbox); a stricter deployment subtracts these
  // (docs/adapt-dsh-0.1.6-alpha.2.md §4).
  // ── remoteAccess: the client's own grant snapshot stream ──────────────────
  // The gateway always allows it and it answers with only the caller's own
  // grants, so admitting it keeps the mount silent on every page load.
  // ── document preview: read-only Files surface + Office rendering kit ───────
  // Each call carries the scoped session identity (workspaceFileScopeId),
  // resolved and ownership-checked by the Gateway. No write method is exposed.
  // 0.2.2-rc.2 renames `officeToPdf` → `officeKit` (same two methods, same
  // `workspaceFileScopeId` scope).
  // ── speech: per-user dictation preferences + transcription ────────────────
  // `configure` persists the caller's own recognizer settings.
  // ── schedule: the user's own scheduled runs ───────────────────────────────
  // 0.2.2-alpha.3 reshaped the surface: the retired `update`/`delete` pair is
  // folded into `edit` (one call updates or deletes a task), and `create`,
  // `run` (deliver one task now), `view` (read one task) and `deliveryLimits`
  // (the recurrence picker's interval constraint) join the already-admitted
  // `catalog`/`list`/`history` reads. Same trust shape as before: tasks are
  // addressed by id on the Host's shared schedule domain (upstream models no
  // per-task ownership — the pre-existing reads already expose it), and the
  // host-wide sweep `deleteInactive` stays admin-only.
  // ── composer + pickers the GUI calls on ordinary-user pages ───────────────
  // `directoryPicker.*` is the "add workspace" directory chooser
  // (`ui-workspace/src/client/navigation.ts`), i.e. issue #4 symptom 1. It is
  // admitted because the capability class is already open to ordinary users
  // (`terminal.*` runs shell as the same system user), and because the
  // dangerous half — registering the picked directory — stays guarded:
  // `workspace.create` is confined to the caller's sandbox by the workspace
  // mutation guard, so a pick outside it is rejected at that call, not here.
  // ── attachments, references, feedback, telemetry ──────────────────────────
  // `permissionPresets.set` (0.2.3-alpha.1) switches the approval policy of the
  // caller's own Session through `switchPreset`; `sessionStatus.mark` /
  // `sessionStatus.follow` read and write the per-Session read/unread state
  // (the Gateway resolves `sessionId` and `ctx.remoteAccess.allows` filters the
  // stream), so both stay inside the same per-user scope as `session.*`.
  // ── chain-of-thought translation (a per-user reading aid) ─────────────────
  // ── pluginRecommendations: the enable-official-plugin card's text ──────────
  // `describe` reads the catalog text behind one logged card; `agent` is
  // Gateway-resolved and the `callId` must name a live card of that Session,
  // so it is session-scoped like `actionCards.act`.
  // ── dynamicCordisRunner: the in-app Cordis plugin workbench ──────────────
  // Deployment policy (dsh-login 0.3.29): this namespace runs host-side plugin
  // code through an in-browser workbench. Upstream classifies the whole
  // namespace as owner/operator surface; dsh-login now admits it for ordinary
  // users so the bundled Cordis panel can boot without `forbidden` errors.
  // SECURITY TRADE-OFF: every signed-in user can now define/run plugin code on
  // the host. Only enable this where all users are trusted operators (the
  // allow-list is global, not per-user). The rest of the admin surface stays
  // closed. See README.zh.md「Cordis 工作台」.
  // ── the agent's ask-the-user dialog ───────────────────────────────────────
  // 0.4.0 adds `holdTimeout` / `watchTimeout`: pausing and observing the expiry
  // of a pending question. Both are resolved against the caller's own Agent,
  // the same scope as `answer` / `attachWait`.
  // ── toolResults: the Session's own tool-result trajectory stream ──────────
  // ── deepseek-chat-import: the conversation-archive importer's limits ───────
  // 0.2.2-rc.3 adds the chat-import feature (#8342). `limits` reports the
  // upload constraints the browser checks before posting an exported archive;
  // upstream declares the surface owner-only, and under dsh-login every
  // signed-in browser user is an owner principal, so the read always
  // succeeds — a harmless per-user read, same trust shape as the
  // schedule/session catalog reads. The archive upload itself is an HTTP POST
  // route (`/api/deepseek-chat-import/archive`), not a wire method, so it is
  // outside this registry's scope.
  'actionCards.act', 'agentPresets.label', 'agentTeams.setEnabled', 'appCast.dismiss', 'appCast.events', 'appCast.retry',
  'commands.execute', 'commands.list', 'cotTranslation.limits', 'cotTranslation.translate', 'deepseekChatImport.limits',
  'desktopFiles.applications', 'desktopFiles.canOpen', 'desktopFiles.open', 'directoryPicker.createDirectory', 'directoryPicker.list',
  'directoryPicker.pick', 'dynamicCordisRunner.getClientCode', 'dynamicCordisRunner.inventory', 'dynamicCordisRunner.invoke', 'dynamicCordisRunner.reportClientGuardFailure',
  'dynamicCordisRunner.reportRenderFailure', 'dynamicCordisRunner.resolveInspectQuery', 'dynamicCordisRunner.resolveRequestRun', 'dynamicCordisRunner.runHostHalf', 'dynamicCordisRunner.settleUserRun',
  'dynamicCordisRunner.stopFromPanel', 'dynamicCordisRunner.syncInspectManifest', 'dynamicCordisRunner.undefineFromPanel', 'fileReferences.list', 'fileUploads.upload',
  'forgePanel.cancelWorktree', 'forgePanel.changeRequestChecks', 'forgePanel.changeRequestCommits', 'forgePanel.changeRequestDiff', 'forgePanel.changeRequestReview',
  'forgePanel.changeRequestReviewWrite', 'forgePanel.changeRequestStates', 'forgePanel.changeRequestText', 'forgePanel.changeRequestViewed', 'forgePanel.changesLens',
  'forgePanel.continueInProject', 'forgePanel.diffBases', 'forgePanel.dismiss', 'forgePanel.extensions', 'forgePanel.follow',
  'forgePanel.localCommits', 'forgePanel.localDiff', 'forgePanel.localText', 'forgePanel.markReady', 'forgePanel.merge',
  'forgePanel.refresh', 'forgePanel.requestReviews', 'forgePanel.requestWorktree', 'forgePanel.rerunChecks', 'forgePanel.restoreWorktree',
  'forgePanel.retryWorktree', 'forgePanel.reviewerCandidates', 'forgePanel.revisit', 'forgePanel.setFileViewed', 'forgePanel.stopCreation',
  'forgePanel.submitReview', 'forgePanel.track', 'forgePanel.updateBranch', 'forgePanel.worktreeBases', 'forgePanel.worktreeCleanup',
  'frameForwarding.events', 'frameForwarding.viewport', 'goals.clear', 'goals.complete', 'goals.create',
  'goals.edit', 'goals.get', 'goals.pause', 'goals.resume', 'job.follow',
  'job.kill', 'job.list', 'llm.discoverModels', 'llm.listConfigurableProviders', 'llm.listProviders',
  'messageFeedback.delete', 'messageFeedback.list', 'messageFeedback.put', 'models.catalog', 'models.initializeDefaultModel',
  'officeKit.generation', 'officeKit.render', 'officePreview.availability', 'officePreview.command', 'officePreview.events',
  'officePreview.info', 'officePreview.input', 'officePreview.open', 'officePreview.pagePreview', 'officePreview.paint',
  'officePreview.part', 'officePreview.presentation', 'officePreview.reconnect', 'officePreview.release', 'officePreview.retain',
  'officePreview.selection', 'officePreview.values', 'officePreview.viewport', 'permissionPresets.catalog', 'permissionPresets.set',
  'pluginRecommendations.describe', 'productAnalytics.enabled', 'productAnalytics.report', 'productAnalytics.watchPolicy', 'readAloud.configure',
  'readAloud.follow', 'readAloud.plan', 'readAloud.sample', 'readAloud.synthesize', 'remoteAccess.follow',
  'schedule.catalog', 'schedule.create', 'schedule.deliveryLimits', 'schedule.edit', 'schedule.history',
  'schedule.list', 'schedule.run', 'schedule.view', 'session.attachment', 'session.cancel',
  'session.control', 'session.create', 'session.events', 'session.follow', 'session.fork',
  'session.list', 'session.observeEvent', 'session.observeProjections', 'session.observeState', 'session.page',
  'session.projections', 'session.prompt', 'session.rename', 'session.resumeQueue', 'session.search', 'session.selectModel',
  'session.state', 'session.updateQueue', 'session.wait', 'sessionAutoResume.decide', 'sessionAutoResume.watch',
  'sessionFeedback.record', 'sessionReferenceResolver.candidates', 'sessionStatus.follow', 'sessionStatus.mark', 'skills.list',
  'speech.cancelPreparation', 'speech.catalog', 'speech.configure', 'speech.follow', 'speech.prepare',
  'speech.transcribe', 'subagents.interruptByUser', 'subagents.prompt', 'subagents.selectModelByUser', 'terminal.attach',
  'terminal.close', 'terminal.create', 'terminal.environment', 'terminal.handBack', 'terminal.list',
  'terminal.rename', 'terminal.retain', 'terminal.shells', 'terminal.watch', 'toolResults.watch',
  'userQuestions.answer', 'userQuestions.attachWait', 'userQuestions.holdTimeout', 'userQuestions.watchTimeout', 'workspace.archiveAllSessions', 'workspace.archiveSession', 'workspace.checkResources', 'workspace.create',
  'workspace.delete', 'workspace.follow', 'workspace.insertBefore', 'workspace.insertSessionBefore', 'workspace.pinSession',
  'workspace.rename', 'workspace.unarchiveSession', 'workspace.unpinSession', 'workspace.updateEnvironment', 'workspaceFiles.changes', 'workspaceFiles.list',
  'workspaceFiles.read', 'workspaceFiles.readBytes', 'workspaceFiles.search', 'workspaceFiles.stat',
  'worktreeUi.cancelWorktree', 'worktreeUi.continueInProject', 'worktreeUi.follow', 'worktreeUi.requestWorktree', 'worktreeUi.restoreWorktree',
  'worktreeUi.retryWorktree', 'worktreeUi.revisit', 'worktreeUi.stopCreation', 'worktreeUi.worktreeBases', 'worktreeUi.worktreeCleanup'
])

/**
 * Instance-level wire surface: never reachable by an ordinary user.
 *
 * Grouped by why:
 *  - `account`              – the process-wide upstream DeepSeek Platform grant
 *                             (sign-in/out, balance, profile): operator data.
 *  - `credentials`          – secret storage describe/set/unset.
 *  - `settings`             – host configuration documents.
 *  - `agentPresets`         – preset definitions (system prompts + plugin
 *                             composition) get injected into new sessions; they
 *                             are authoring surface, kept admin-only even
 *                             though the client half reads/selects them.
 *                             0.4.0's `agentPresets.label` is the exception:
 *                             it reads only the display name/description of
 *                             the preset a Session already runs under, so it
 *                             sits in USER_ALLOWED.
 *  - `execHostOption`       – host execution-host configuration and connection
 *                             plumbing: directory listing, and 0.4.0's
 *                             `connect` / `createWorkspace` / `watchHosts`
 *                             (open a host connection, create a placeholder
 *                             workspace directory, stream host handles). The
 *                             0.3 selection pair (`state` / `setSelection` /
 *                             `clearSelection`) is kept as a legacy admin entry.
 *  - `pluginManager` / `pluginMarket` / `pluginInventory` /
 *    `pluginRegistryProbe`  – install/enable/remove bundles, rewrite the
 *                             instance-wide market index list, enumerate the
 *                             host's plugin tree.
 *  - `liveshareShares`      – publishing sessions to external viewers through
 *                             the Liveshare server, the host's relay
 *                             connection and owner identity, and the share
 *                             audit trail (upstream declares the whole surface
 *                             "owner-only").
 *  - `mcpManager` / `web`   – host-wide MCP server lifecycle and the
 *                             instance's registered web search/fetch provider
 *                             registry (0.2.2-rc.2 additions).
 *  - `dynamicCordisRunner`  – runs arbitrary host-side plugin code. NOTE: since
 *    0.3.29 this namespace is admitted to ordinary users (see USER_ALLOWED) as
 *    a deliberate deployment policy; it remains admin-only upstream.
 */
export const ADMIN_ONLY_METHODS: ReadonlySet<string> = new Set([
  // dynamicCordisRunner.* moved to USER_ALLOWED in 0.3.29 (see its note there).
  // ── mcpManager: host-wide MCP server lifecycle (0.2.2-rc.2) ────────────────
  // Probe by server name, restart, and watch every managed server's view.
  // MCP servers are instance configuration, so the whole namespace is
  // operator territory (same reasoning as `settings.*`).
  // ── web: the host's search/fetch provider registry (0.2.2-rc.2) ────────────
  // `listProviders` is read-only, but it enumerates the instance's registered
  // web providers — a host configuration view; the selection itself lives in
  // settings, which is already admin-only.
  // ── cuaAccess: host-native permission and application consent controls ────
  // The whole surface drives the HOST machine (macOS privacy prompts through
  // the native helper, the shared application-consent store, and the
  // host-wide PTC profile edit behind `enablePersistentPtc`), so it stays
  // operator territory even though the client page lives in a Session.
  // ── liveshareShares: the host's share publishing and relay management ──────
  // Upstream declares the whole surface the "Owner-only Remote surface over
  // the share-management operations": publishing Sessions to external viewers
  // through the Liveshare server, the host's relay connection, its owner
  // identity and the share audit trail. That is operator territory in a
  // multi-user deployment (external exposure + host-wide state), so the whole
  // namespace stays admin-side; a future user-scoped subset would need
  // per-share ownership checks dsh-login does not model yet.
  // `deleteInactive` sweeps every ended task across the whole Host domain
  // (no Session scope on the wire), so it is an operator action even though
  // the rest of `schedule.*` is the caller's own surface.
  // ── 0.2.3-alpha.1: the global code-host review controller ────────────────
  // The `review*` family is the same forge panel service, but addressed by
  // repository URL with no Session resource: it lists, reads, stages and
  // SUBMITS/MERGES pull requests through the host's own code-host credentials
  // (`reviewMerge`, `reviewRerunChecks`), i.e. it can touch repositories no
  // Session owns. Operator territory, like `liveshareShares.*`.
  // ── connectorAccounts: host connector credentials (0.2.3-alpha.1) ────────
  // Start/cancel/watch the sign-in flows of the host's configured connectors
  // (code host, cloud storage, …); the tokens belong to the instance, not to a
  // browser user.
  // ── remoteConnection: host network pairing (0.2.3-alpha.1) ───────────────
  // Pairing requests, QR/login URLs and connection status of the Host's
  // remote-access service: exposing the host to other devices is operator
  // territory (the same boundary `liveshareShares.*` sits behind).
  // ── pluginEvents: the host plugin-graph stream (0.2.3-alpha.1) ───────────
  // `follow` streams every plugin-graph/rebuild event of the instance (the
  // client-hmr surface). In a multi-user deployment the boot manifest is what
  // dsh-login's whole-UI role gate filters, so handing non-admins the live
  // graph would let them re-activate bundles the gate omits; admin-only.
  'account.cancelSignIn', 'account.getBalance', 'account.getNotificationContent', 'account.getNotifications', 'account.getProfile',
  'account.getState', 'account.hasRunningAccountTasks', 'account.reportNotificationEvent', 'account.signOut', 'account.startSignIn',
  'account.watch', 'account.watchExpiry', 'agentPresets.composed', 'agentPresets.list', 'agentPresets.read',
  'agentPresets.select', 'connectorAccounts.cancel', 'connectorAccounts.start', 'connectorAccounts.watch', 'connectors.importServers',
  'connectors.removeServer', 'connectors.saveServer', 'connectors.scanImports', 'connectors.setServerEnabled', 'connectors.watchServers',
  'credentials.describe', 'credentials.set', 'credentials.unset', 'cuaAccess.animationsAvailable', 'cuaAccess.applicationIcons',
  'cuaAccess.applications', 'cuaAccess.enablePersistentPtc', 'cuaAccess.openSettings', 'cuaAccess.previewAvailable', 'cuaAccess.ptcConfiguration',
  'cuaAccess.requestPermission', 'cuaAccess.retryApproval', 'cuaAccess.revoke', 'cuaAccess.sessionAppIcon', 'cuaAccess.sessionApps',
  'cuaAccess.setSystemInputBlocked', 'cuaAccess.systemInputConfiguration', 'cuaAccess.systemStatus', 'deviceHub.list', 'deviceHub.presence',
  'deviceHub.reportBrowserDetails', 'deviceHub.reportRecognition', 'deviceHub.requestLogout', 'execHostOption.clearSelection', 'execHostOption.connect',
  'execHostOption.createWorkspace', 'execHostOption.listDirectories', 'execHostOption.setSelection', 'execHostOption.state', 'execHostOption.watchHosts',
  'forgePanel.hostReadiness', 'forgePanel.localWrite', 'forgePanel.providerHosts',
  'forgePanel.reviewActivity', 'forgePanel.reviewChangeRequest', 'forgePanel.reviewChangeState', 'forgePanel.reviewChecks', 'forgePanel.reviewComment',
  'forgePanel.reviewCommits', 'forgePanel.reviewCount', 'forgePanel.reviewDescription', 'forgePanel.reviewDiff', 'forgePanel.reviewLists',
  'forgePanel.reviewMarkReady', 'forgePanel.reviewMerge', 'forgePanel.reviewPoll', 'forgePanel.reviewRefresh', 'forgePanel.reviewRequestReviews',
  'forgePanel.reviewRerunChecks', 'forgePanel.reviewReviewerCandidates', 'forgePanel.reviewSetAutoMerge', 'forgePanel.reviewSetViewed', 'forgePanel.reviewStage',
  'forgePanel.reviewSubmit', 'forgePanel.reviewText', 'forgePanel.reviewThreadWrite', 'forgePanel.reviewThreads', 'forgePanel.reviewUpdateBranch',
  'forgePanel.reviewViewed', 'forgePanel.setAutoMerge', 'liveshareShares.addSessions', 'liveshareShares.audit', 'liveshareShares.capabilities',
  'liveshareShares.create', 'liveshareShares.identity', 'liveshareShares.list', 'liveshareShares.reconnect', 'liveshareShares.relay',
  'liveshareShares.removeSessions', 'liveshareShares.setCapabilities', 'liveshareShares.setPrimarySession', 'liveshareShares.setRelay', 'liveshareShares.stop',
  'liveshareShares.testPublish', 'liveshareShares.testRelay', 'liveshareShares.updatePermissions', 'mcpManager.probe', 'mcpManager.restart',
  'mcpManager.watch', 'pluginEvents.follow', 'pluginInventory.list', 'pluginManager.cancelInstall', 'pluginManager.inspect',
  'pluginManager.installBundle', 'pluginManager.listBundles', 'pluginManager.listPlugins', 'pluginManager.listVersionExemptions', 'pluginManager.listVersions',
  'pluginManager.readBundleDetail', 'pluginManager.registries', 'pluginManager.removeBundle', 'pluginManager.setBundleEnabled', 'pluginManager.setPluginEnabled',
  'pluginManager.setVersionExemption', 'pluginManager.updateBundle', 'pluginManager.waitForInstall', 'pluginMarket.listIndexes', 'pluginMarket.readEntryDetail',
  'pluginMarket.search', 'pluginMarket.setIndexes', 'pluginRegistryProbe.fastest', 'remoteConnection.cancel', 'remoteConnection.create',
  'remoteConnection.decidePairing', 'remoteConnection.loginUrl', 'remoteConnection.pairingRequests', 'remoteConnection.status', 'schedule.deleteInactive',
  'settings.describe', 'settings.mutate', 'settings.openSettingsDocument', 'settings.replace', 'settings.update',
  'web.listProviders'
])

/**
 * Host-internal methods: neither a user action nor an admin UI action. They
 * exist for first-use host plumbing (`workspace.initializeDefault` derives both
 * the directory name and title server-side), so they are denied to ordinary
 * users and deliberately not advertised anywhere.
 */
export const HOST_INTERNAL_METHODS: ReadonlySet<string> = new Set([
  'workspace.initializeDefault'
])

/**
 * 0.3-only wire methods that DSH 0.4.0-alpha.1 retired. They stay inside the
 * buckets above so one build serves both wire lines: on 0.4 the endpoints do
 * not exist (the entries are inert), on 0.3 they keep their old
 * user / admin classification. They are deliberately NOT part of the 0.4
 * snapshot coverage check in tests/wire-surface.spec.ts.
 */
export const LEGACY_0_3_USER_METHODS: ReadonlySet<string> = new Set([
  'forgePanel.cancelWorktree',
  'forgePanel.continueInProject',
  'forgePanel.retryWorktree',
  'forgePanel.stopCreation',
  'forgePanel.worktreeBases',
  'forgePanel.worktreeCleanup',
  'session.page',
])

export const LEGACY_0_3_ADMIN_METHODS: ReadonlySet<string> = new Set([
  'execHostOption.clearSelection',
  'execHostOption.setSelection',
  'execHostOption.state',
])

/**
 * The complete wire surface these buckets classify (including the 0.3 legacy
 * entries, which no longer exist on 0.4). Kept as a derived union so the three
 * sets above have one build-time invariant to satisfy and callers have one
 * place to ask "is this a method this build knows about?".
 */
export const WIRE_SURFACE: ReadonlySet<string> = new Set([
  ...USER_ALLOWED,
  ...ADMIN_ONLY_METHODS,
  ...HOST_INTERNAL_METHODS,
])

/** How a wire method is classified for an ordinary user. */
export type WireMethodClass = 'user' | 'admin' | 'host-internal' | 'unknown'

/** Classify one wire method against the buckets in this module. */
export function classifyWireMethod(method: string): WireMethodClass {
  if (USER_ALLOWED.has(method)) return 'user'
  if (ADMIN_ONLY_METHODS.has(method)) return 'admin'
  if (HOST_INTERNAL_METHODS.has(method)) return 'host-internal'
  return 'unknown'
}

/**
 * Whether the method is part of the wire surface this build knows about. An
 * `unknown` answer for a real `/api` call usually means upstream renamed a
 * method the allow-list still spells the old way — the exact failure mode issue
 * #4 hit — so the bridge wall reports those for diagnosis.
 */
export function isKnownWireMethod(method: string): boolean {
  return WIRE_SURFACE.has(method)
}

/** May an ordinary (non-admin) user call this wire method? */
export function isUserAllowed(method: string): boolean {
  return USER_ALLOWED.has(method)
}
