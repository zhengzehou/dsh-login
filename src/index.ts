import { join } from 'node:path'
import type { Context as CordisContext } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { CredentialProvider } from '@deepseek-ai/dsh-credentials'
// Type-only: pulls in the `connection/request` Events augmentation (DSH
// ≥ 0.1.6-alpha.2) so the bridge wall below typechecks. Erased at build.
import type {} from '@deepseek-ai/dsh-client-connection'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { Config } from './config.ts'
import { Config as ConfigSchema } from './config.ts'
import { SessionStore } from './session.ts'
import { UserStore } from './users.ts'
import { OwnershipIndex } from './ownership.ts'
import { TrustedHosts } from './hosts.ts'
import { DefaultWorkspaceSetting } from './workspace-setting.ts'
import { BooleanSetting } from './boolean-setting.ts'
import { applyWithRetry, RemoteWebUiCompat, type RemoteWebUiCompatDeps } from './remote-web-ui-compat.ts'
import { createGatewayHandler } from './gateway.ts'
import { createRootRouteListener } from './root-route.ts'
import {
  createDshLoginAuthService,
  createWebIdentity,
  DSH_LOGIN_AUTH_SERVICE,
  sessionFromHeaders,
  type ConnectionLike,
  type HeaderSource,
  type WebIdentity,
} from './web-auth.ts'
import { createApiBridgeAuth } from './api-bridge-auth.ts'
import { installAdmitShadow, installDispatchShadows, type DispatchGuardDeps } from './dispatch-guard.ts'
import { WIRE_SURFACE_DSH_VERSION } from './api-filter.ts'
import { DefaultWorkspaceProvisioner, type WorkspaceRegistryLike } from './provision.ts'
import { createHostSessionApi, createHostSessionSource, tryGetService } from './host-session-access.ts'
import { probeOwnedSessionIds } from './bridge-list-filter.ts'
import { createLoginHandler, createLogoutHandler, createLogoutRedirectHandler, createSetupHandler } from './login-api.ts'
import { mountPrefix } from './mount-path.ts'
import type { ExternalAuthConfig } from './external-auth.ts'
import { createAdminRoutes } from './admin-api.ts'
import { createPluginApiRoutes } from './plugin-api.ts'
import { renderLoginPage, renderSetupPage } from './login-page.ts'
import { provideWebRuntime, resolveDistIndex } from './web-runtime.ts'
import { resolveDshHome } from './http-json.ts'
import { deriveCapabilities } from './capabilities.ts'
import { applyEnvOverrides } from './env-config.ts'
import { LoginDatabaseState } from './database-state.ts'
import { loadSharedWorkspaceRoot } from './shared-workspace.ts'
import {
  LOOPBACK_HOST,
  readLanAccessState,
  setLanAccess,
  type ConfigEditorLike,
  type LanAccessDeps,
  type WebServerLike,
} from './lan-access.ts'
import { LoopbackRelay } from './loopback-relay.ts'

/** Stable Cordis plugin name. */
export const name = 'dsh-login'

/** Hard dependencies: the web server and credentials services. */
export const inject = ['webServer', 'credentials']
export const provide = ['dshLoginOwnership', DSH_LOGIN_AUTH_SERVICE]

export { ConfigSchema as Config }

// Compatibility seam (option A, DSH ≥ 0.1.5-alpha.1): the REMOTE-layer
// per-user isolation guard. Re-exported from the host bundle so a deployment
// that wants per-user isolation can import `wrapRemoteGateway` /
// `createRemoteIsolation` FROM THIS PACKAGE and compose them over the native
// `typertGateway` (see docs/verify-option-A.md §B). Note: this is a
// composition primitive, NOT a runtime re-provide — dsh-login cannot
// hot-swap the live `typertGateway` service (duplicate-service error).
export { wrapRemoteGateway, createRemoteIsolation } from './remote-guard.ts'
export type {
  RemoteGateway,
  RemoteInvokeRequest,
  GuardUser,
  UserResolver,
  OwnedPredicate,
} from './remote-guard.ts'
// Deployment-side composition glue (option B): helper + types for wrapping a
// native `typertGateway` row with dsh-login's per-user isolation guard, keyed
// to the ownership sidecar dsh-login publishes as the `dshLoginOwnership`
// service below (see docs/compose-guard.md).
export {
  DSH_LOGIN_OWNERSHIP_SERVICE,
  createDshLoginIsolation,
  composeGuardedGateway,
  composeDshLoginGuard,
  getDshLoginOwnership,
} from './glue.ts'
export type { DshLoginIsolationDeps, WrappedRemoteGateway } from './glue.ts'

/** Minimal webserver shape the fallback-seat probe needs. */
interface FallbackHost {
  registerFallback(fallback: unknown): () => void
  /** Retained seat (private on the real service; probed by capability). */
  fallback?: unknown
}

/**
 * Claim the webserver fallback seat for the gateway handler.
 *
 * DSH 0.2.3-alpha.1 stores the seat as an object and honours its `auth` rule,
 * which is what lets a logged-in browser's index render see the admitted
 * `PeerScope`. rc.5 stores the handler itself and has no admission concept.
 * The two are told apart by what the service retained after the first
 * registration: a normalized seat still exposes `handler === <the function>`.
 * When the server normalized, the seat is replaced by the auth-aware form
 * (claimed while a dsh_session is live, anonymous otherwise, so /login still
 * loads and the gateway can answer its own 302).
 *
 * @param webServer - the webserver service.
 * @param handler - gateway fallback handler.
 * @param store - dsh-login session store.
 * @returns the disposer releasing the seat.
 */
function registerGatewayFallback(webServer: FallbackHost, handler: WebRoute['handler'], store: SessionStore, identity: WebIdentity): () => void {
  const seat = webServer.registerFallback(handler)
  const retained = webServer.fallback
  const normalized = typeof retained === 'object' && retained !== null && (retained as { handler?: unknown }).handler === handler
  if (!normalized) return seat
  seat()
  return webServer.registerFallback({
    handler,
    // Require a Peer only where this deployment can actually mint one: the
    // connection seam's provider is registered when `connection` loads. A
    // boot without it (tests, minimal hosts) keeps serving the shell, exactly
    // as the rc.5 path did, because the gateway still runs its own cookie wall.
    auth: (request: { headers: HeaderSource }) => {
      const session = sessionFromHeaders(request.headers, store)
      if (session === undefined) return 'anonymous'
      return identity.peerForSession(session.token, session.user) === undefined ? 'anonymous' : 'required'
    },
  })
}

/**
 * Register the multi-user authentication gateway on the web server:
 *
 * - Login/logout/setup JSON API (`{username, password}` against the
 *   UserStore — scrypt hashes stored under the `${password}_USERS`
 *   credential ref; the old single-password ref itself stays configured but
 *   is no longer used for authentication).
 * - Admin JSON API + `GET /admin` management page (admin sessions only).
 * - The identity-aware `/api` carrier takeover (`createConnectionPlugin`)
 *   mounted as a child plugin, and the OwnershipIndex sidecar with a
 *   teardown flush so pending ownership writes reach disk on stop/update.
 *
 * All route disposers are owned by the plugin fiber via ctx.effect for clean
 * teardown on stop/update/undefine. dsh-login takes over the webRuntime
 * service and the fallback seat from dsh-web-app's web-runtime row (which
 * the shipped cordis.patch.yml disables) and serves the frontend dist
 * through the authenticated gateway.
 */
export async function apply(ctx: CordisContext, rawConfig: Config): Promise<void> {
  // 环境变量覆盖 cordis.yml；只影响外部登录相关字段，其余行为不变。
  const config = applyEnvOverrides(rawConfig)
  if (!config.enabled) return
  const dataDir = config.dataDir === '' ? join(resolveDshHome(), '.dsh-login') : config.dataDir
  // Persisted session store: sessions survive a process restart (so an already
  // open SPA's /api calls are not suddenly 401'd — the in-memory-only store
  // invalidated every cookie on reload). Tokens live in <dataDir>/sessions.json
  // (0o600). Session TTL still applies on load, so stale records are dropped.
  const store = new SessionStore(config.sessionTtl, join(dataDir, 'sessions.json'))
  const users = new UserStore(ctx.credentials, credentialRef(`${config.password}_USERS`))
  const ownership = new OwnershipIndex(join(dataDir, 'ownership.json'))
  ctx.provide('dshLoginOwnership', ownership)
  const hosts = new TrustedHosts(join(dataDir, 'trusted-hosts.json'))
  // Live + persisted "默认用户工作空间" toggle: starts from config.defaultWorkspace
  // (default on) and can be flipped by an admin at runtime from the settings
  // panel. The provisioner reads it per request, so the toggle binds immediately.
  const defaultWorkspaceSetting = new DefaultWorkspaceSetting(join(dataDir, 'settings.json'), config.defaultWorkspace)
  // Live + persisted "remote-web-ui 兼容" toggle: when on (default), dsh-login
  // writes @linxin666/dsh-remote-web-ui's requirePairingForLan to false so
  // non-loopback (public FRP) desktop traffic rides dsh-login's /api channel
  // instead of remote-web-ui's device-pairing gate. No-op if remote-web-ui is
  // not installed. The toggle is settings-backed + hot-reloaded by that plugin,
  // so flipping it at runtime takes effect immediately and persists.
  const remoteWebUiSetting = new BooleanSetting(join(dataDir, 'settings-remote-web-ui.json'), config.remoteWebUiCompat, 'remote-web-ui')
  const sidebarSetting = new BooleanSetting(join(dataDir, 'settings-sidebar.json'), true, 'sidebar')
  let sharedState: LoginDatabaseState | undefined
  const credentialProvider = ctx.credentials as CredentialProvider & { readonly name?: string }
  if (credentialProvider.name === 'credentials-runtime') {
    const logger = (ctx as unknown as { logger?: { warn?: (message: string) => void } }).logger
    sharedState = await LoginDatabaseState.open(credentialProvider, {
      sessions: store.snapshot(),
      ownership: ownership.snapshot(),
      hosts: hosts.snapshot(),
      settings: {
        'default-workspace': defaultWorkspaceSetting.get(),
        'remote-web-ui': remoteWebUiSetting.get(),
        sidebar: sidebarSetting.get(),
      },
    }, (message, error) => {
      const detail = error instanceof Error ? error.message : String(error)
      const output = `${message}: ${detail}`
      if (typeof logger?.warn === 'function') logger.warn(output)
      else console.warn(output)
    })
    store.attachSharedState(sharedState)
    ownership.attachSharedState(sharedState)
    hosts.attachSharedState(sharedState)
    defaultWorkspaceSetting.attachSharedState(sharedState)
    remoteWebUiSetting.attachSharedState(sharedState)
    sidebarSetting.attachSharedState(sharedState)
  }
  const remoteWebUiCompat = new RemoteWebUiCompat({
    getSettings: () => ctx.get('settings') as unknown as ReturnType<RemoteWebUiCompatDeps['getSettings']>,
  })
  const distIndex = config.distIndex === '' ? resolveDistIndex() : config.distIndex
  // 本地用户直接登录模式（localAuth=true）：完全关闭外部认证接口与外部
  // 失败跳转地址，登录/会话验证一律走内置 UserStore + /login；默认 false
  // 保持按 authApiUrl（默认 /webapi/api/v1/dsh/auth/status）外部验证。
  const localAuth = config.localAuth === true
  const effectiveLoginRedirectUrl = localAuth ? '' : config.loginRedirectUrl
  const gatewayConfig = { ...config, distIndex, loginRedirectUrl: effectiveLoginRedirectUrl }
  // 方案 A：配置了接口地址即进入外部身份模式；为空时 behavior 与原来完全一致。
  // 这里只组装纯数据配置，不在此处发请求，避免影响插件启动时序。
  // 两份配置共用其余字段，只有 url 不同：`externalAuth` 用于域名/反代访问，
  // `externalAuthLocalhost` 用于浏览器以 localhost / 127.x / ::1 打开时。
  // 具体的“这次请求用哪份”由 external-auth 的 pickExternalForRequest 按 Host
  // 逐请求判定（index 渲染、/api/auth/login 均如此）。
  const externalBase = {
    method: config.authApiMethod,
    token: config.authApiToken,
    forwardHeaders: config.authApiForwardHeaders,
    timeoutMs: config.authApiTimeoutMs,
    userField: config.authApiUserField,
    adminField: config.authApiAdminField,
    adminRoles: config.authApiAdminRoles,
  }
  const externalAuth: ExternalAuthConfig | undefined = localAuth || config.authApiUrl === '' ? undefined : {
    ...externalBase,
    url: config.authApiUrl,
  }
  const externalAuthLocalhost: ExternalAuthConfig | undefined = localAuth || config.authApiLocalhostUrl === '' ? undefined : {
    ...externalBase,
    url: config.authApiLocalhostUrl,
  }
  // 宿主可选服务 dshLoginAuth：除原有会话校验外，另外提供「不依赖本地会话」
  // 的身份判定（管理员会话或实时调外部认证接口），供 dsh-webapi 管理面做
  // 管理员控制（API Key 配置页/接口），不要求浏览器先持有 dsh_session；
  // 同时通过 whoami/isAdmin 与其他插件共享登录态（插件 HTTP API 复用同一实例）。
  const loginAuth = createDshLoginAuthService(store, {
    external: () => externalAuth,
    externalLocalhost: () => externalAuthLocalhost,
    checkMethod: () => config.authApiCheckMethod,
  })
  ctx.provide(DSH_LOGIN_AUTH_SERVICE, loginAuth)
  const loginDeps = {
    users,
    store,
    sessionTtl: config.sessionTtl,
    hosts,
    autoTrust: config.autoTrustHosts,
    external: externalAuth,
    externalLocalhost: externalAuthLocalhost,
    loginRedirectUrl: effectiveLoginRedirectUrl,
  }

  // Capture the webRuntime LAN literals so the /api takeover trusts the
  // bound LAN addresses automatically (the shipped connection row read them
  // from webRuntime too; dsh-login's own fence used to see only the static
  // config list, which is why LAN IPs and frp public hosts needed hand-listing).
  const runtime = config.takeOverWebRuntime ? provideWebRuntime(ctx, config.trustedHosts) : undefined

  // Per-user default-workspace provisioning: the provisioner resolves the
  // host session surface lazily (sessionController first, typertGateway as
  // fallback) and the durable workspace registry lazily, because neither
  // service is guaranteed to be registered at dsh-login's apply time. It
  // reads the defaultWorkspace toggle live so the admin switch binds without
  // a restart.
  const sharedRootWarn = (message: string): void => {
    const logger = (ctx as unknown as { logger?: { warn?: (msg: string) => void } }).logger
    if (typeof logger?.warn === 'function') logger.warn(message)
    else console.warn(message)
  }
  const workspaceRoot = config.workspaceRoot === ''
    ? (await loadSharedWorkspaceRoot(sharedRootWarn)) ?? join(resolveDshHome(), 'workspaces')
    : config.workspaceRoot
  const provisioner = new DefaultWorkspaceProvisioner({
    workspaceRoot,
    getApi: createHostSessionApi(ctx),
    ownership,
    getRegistry: () => tryGetService<WorkspaceRegistryLike>(ctx, 'workspaceRegistry'),
    enabled: () => defaultWorkspaceSetting.get(),
  })
  // Publish the live ownership sidecar as a service so a deployment row
  // (docs/compose-guard.md) can compose dsh-login's isolation guard over the
  // native typertGateway without reaching into dsh-login internals. Declared
  // in the composing row's `inject` so the composition runs after dsh-login.
  const loginPageRoute: WebRoute = {
    kind: 'exact',
    path: '/login',
    // DSH 0.2.3-alpha.1 admission: every route defaults to `required`, so the
    // login wall's own pages must declare themselves reachable without a Peer
    // (otherwise the webserver answers 503 before the cookie check runs).
    // rc.5 lines ignore the field.
    auth: 'anonymous',
    handler: async (req, res) => {
      // 外部模式下没有本地用户库，只渲染登录表单；本地模式首次使用仍显示
      // 初始化设密表单。setup 接口本身在外部模式下也会返回 403。
      // 挂载前缀同源解析（配置 → X-Forwarded-Prefix），登录页表单才能把
      // 请求发回插件而不是站点根。
      const basePath = mountPrefix(req, config.webBasePath)
      const html = (externalAuth === undefined && externalAuthLocalhost === undefined && await users.isEmpty())
        ? renderSetupPage(basePath)
        : renderLoginPage(basePath)
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(html)
    },
  }

  // Browser identity for the DSH 0.2.3-alpha.1 connection seam: one tagged
  // owner Peer per live dsh_session, registered as a credential provider on
  // `connection.authentication` below.
  const identity = createWebIdentity(ctx, store)
  const gatewayHandler = createGatewayHandler(ctx, gatewayConfig, store, identity, {
    provisioner,
    external: externalAuth,
    externalLocalhost: externalAuthLocalhost,
    hosts,
    autoTrust: config.autoTrustHosts,
    users,
  })

  // 局域网访问开关：每次请求懒解析 webServer / configEditor（旧 DSH 可能没有
  // configEditor），写入走 profile 补丁 + Loader 热重载，因此无需整机重启；
  // 没有 configEditor 时管理路由返回 501 与可粘贴的 yaml。
  const getOptional = (key: string): unknown => (ctx as unknown as { get(name: string): unknown }).get(key)
  const warnLog = (message: string, error?: unknown): void => {
    const logger = (ctx as unknown as { logger?: { warn?: (...args: unknown[]) => void } }).logger
    if (typeof logger?.warn === 'function') logger.warn(message, error)
    else console.warn(message, error)
  }
  // DSH 只允许绑定一个具体地址；改绑局域网 IP 后 127.0.0.1 就没人监听。
  // 回环转发在 127.0.0.1:<同端口> 接受本机连接并原样转发到 LAN 地址，两个
  // 地址因此同时可用（连 Host 头都是回环，/api 信任围栏直接放行）。
  const relay = new LoopbackRelay({
    readTarget: () => {
      const webServer = getOptional('webServer') as WebServerLike | undefined
      if (webServer === undefined || typeof webServer.port !== 'number' || webServer.port <= 0) return undefined
      const host = typeof webServer.host === 'string' && webServer.host !== '' ? webServer.host : LOOPBACK_HOST
      return { host, port: webServer.port }
    },
    warn: warnLog,
  })
  const lanAccessDeps: LanAccessDeps = {
    getWebServer: () => ctx.get('webServer') as unknown as WebServerLike,
    getEditor: () => getOptional('configEditor') as ConfigEditorLike | undefined,
    getPatchPath: () => {
      const editor = getOptional('configEditor') as ConfigEditorLike | undefined
      if (typeof editor?.documentPath === 'string' && editor.documentPath !== '') return editor.documentPath
      const profile = getOptional('profileContext') as { patchPath?: string } | undefined
      return profile?.patchPath ?? ''
    },
    warn: warnLog,
    relay,
  }
  const lanAccess = {
    state: () => {
      // 顺手对齐一次：面板刷新期间若绑定在别处被热重载改了，转发也能跟上。
      void relay.sync()
      return readLanAccessState(lanAccessDeps)
    },
    set: async (enabled: boolean) => {
      try {
        return await setLanAccess(lanAccessDeps, enabled)
      } catch (error) {
        lanAccessDeps.warn('dsh-login: 局域网访问切换失败', error)
        throw error
      }
    },
  }
  // 回环转发生命周期：启动即对齐（补丁里已持久化 LAN 绑定则立即恢复 127.0.0.1），
  // 之后定期对齐以跟上外部改配置/热重载；插件卸载时一并关闭释放端口。
  ctx.effect(() => {
    const timer = setInterval(() => { void relay.sync() }, 3000)
    void relay.sync()
    return async () => {
      clearInterval(timer)
      await relay.shutdown()
    }
  }, 'dsh-login: loopback relay')

  ctx.effect(() => ctx.webServer.register(loginPageRoute), 'dsh-login: /login')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/auth/setup',
    auth: 'anonymous',
    handler: createSetupHandler(loginDeps),
  }), 'dsh-login: /api/auth/setup')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/auth/login',
    auth: 'anonymous',
    handler: createLoginHandler(loginDeps),
  }), 'dsh-login: /api/auth/login')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/auth/logout',
    auth: 'anonymous',
    handler: createLogoutHandler(store),
  }), 'dsh-login: /api/auth/logout')
  // Link-friendly logout: same revocation, but answers with a redirect so
  // plain <a href="/logout"> entries (e.g. the admin page topbar) work.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/logout',
    auth: 'anonymous',
    handler: createLogoutRedirectHandler(store, config.webBasePath),
  }), 'dsh-login: /logout')
  for (const route of createAdminRoutes({ users, store, hosts, defaultWorkspaceSetting, remoteWebUiSetting, sidebarSetting, remoteWebUiCompat, onRemoteWebUiApply: (enabled) => applyWithRetry(remoteWebUiCompat, enabled, config.remoteWebUiPublicBaseUrl, 3, 50), lanAccess })) {
    ctx.effect(() => ctx.webServer.register({ ...route, auth: 'anonymous' }), `dsh-login: ${route.path}`)
  }
  // 插件对外 API（/api/dsh-login/v1/*）：exact 路由优先于网关 fallback，
  // 匿名请求直接拿到结构化登录态而不是 302 跳登录页。
  for (const route of createPluginApiRoutes({ auth: loginAuth })) {
    ctx.effect(() => ctx.webServer.register({ ...route, auth: 'anonymous' }), `dsh-login: ${route.path}`)
  }
  // Boot-time application of the remote-web-ui compatibility toggle. Deferred
  // so it never blocks startup; applyWithRetry keeps retrying a few hundred ms
  // in case remote-web-ui's settings namespace registers after dsh-login does.
  const bootCompat = applyWithRetry(remoteWebUiCompat, remoteWebUiSetting.get(), config.remoteWebUiPublicBaseUrl)
  void bootCompat
  // The gateway claims the fallback seat (not prefix /) because the
  // WebServer's prefix match only catches the exact path '/' for a '/'
  // prefix. The fallback catches everything no named route claims.
  //
  // DSH 0.2.3-alpha.1 added per-seat admission: an object seat can declare an
  // `auth` rule, and only an admitted Peer is handed to the handler (the
  // index render needs it). rc.5 stores the bare handler with no auth concept,
  // so the seat is chosen by probing what the server retained.
  ctx.effect(
    () => registerGatewayFallback(ctx.webServer as unknown as FallbackHost, gatewayHandler, store, identity),
    'dsh-login: gateway fallback',
  )

  // DSH 0.2.3-alpha.2 keeps the core exact `/` route added in alpha.1
  // (remote-connection's browser pairing page) in front of the fallback seat,
  // so a named route — not the wall — owns the bare root. `webserver/request`
  // is a waterfall emitted before named-route dispatch, which lets the same
  // gateway handler answer `/` (login wall or rendered index) while every
  // other path keeps its existing route/fallback handling.
  ctx.effect(
    () => ctx.on('webserver/request', createRootRouteListener(gatewayHandler)),
    'dsh-login: root route hook',
  )

  // The alpha.1 connection seam: /api carriers admit through
  // `connection.authentication`, so dsh-login registers a provider that maps
  // a live dsh_session cookie to its own tagged owner Peer. Registered lazily
  // (the connection service may load after this plugin). On rc.5 connections
  // there is no `authentication` registry and this is a no-op; the admit
  // shadow below keeps covering that line.
  ctx.inject(['connection', 'connection.authentication'], (fork) => {
    fork.effect(
      () => identity.register(fork.connection as unknown as ConnectionLike),
      'dsh-login: connection authentication provider',
    )
  })

  // DSH ≥ 0.1.6-alpha.2: the native connection row fires `connection/request`
  // on its shared /api route before bridging. dsh-login registers a wall
  // (default on, config.apiBridgeAuth) so /api requires a live dsh-login
  // session — logout/expiry actually revokes the bridge even though the
  // process-wide browser-auth cookie persists. `global: true` keeps the
  // listener firing regardless of any context filter at the emit site; on
  // DSH < 0.1.6-alpha.2 the event never fires and this is a harmless no-op.
  if (config.apiBridgeAuth) {
    // Diagnostics for a stale allow-list: a denial of a method this build does
    // not know about means upstream renamed something (the issue #4 failure
    // mode). Warn once per method so a rename is visible in the host log
    // instead of only in the user's browser console.
    const reported = new Set<string>()
    const reportUnknownMethod = (method: string, username: string): void => {
      if (reported.has(method)) return
      reported.add(method)
      const message = `dsh-login: /api/${method} was denied for '${username}' but is not part of the DSH ${WIRE_SURFACE_DSH_VERSION} wire surface this build knows — upstream may have renamed it; refresh src/api-filter.ts (node scripts/dump-wire-surface.mjs)`
      const logger = (ctx as unknown as { logger?: { warn?: (msg: string) => void } }).logger
      if (typeof logger?.warn === 'function') logger.warn(message)
      else console.warn(message)
    }
    // Owned-set resolution for response filtering: best-effort probe over the
    // sidecar closure plus the caller's live session list. A failed probe
    // degrades to sidecar-only filtering (or none when the sidecar is empty).
    const ownedProvider = (username: string) => probeOwnedSessionIds(username, ownership, createHostSessionSource(ctx))
    ctx.effect(
      () => ctx.on('connection/request', createApiBridgeAuth({
        store,
        ownership,
        quietDenials: config.quietDenials,
        ownedProvider,
        provisioner,
        onUnknownMethod: reportUnknownMethod,
      }), { global: true }),
      'dsh-login: /api bridge auth wall',
    )
  }

  // Issue #11: streaming methods (`workspace.follow`, `session.follow`, …)
  // ride the Remote stream mux WebSocket, which the bridge wall above never
  // sees. The dispatch-seam guard shadows the connection service's `admit`
  // (so the mux upgrade requires a live dsh-login session too) and the
  // gateway's `dispatchRpc` / `openWireStream` (so tagged browser peers are
  // checked against the wire surface and per-id ownership, and
  // `workspace.follow` trees are filtered per user). Untagged peers —
  // launch-token CLI/SDK sessions and host-internal callers — pass through
  // untouched. Same feature gate as the wall: this is the isolation
  // boundary, not a standalone feature.
  if (config.apiBridgeAuth) {
    const warnLog = (message: string): void => {
      const logger = (ctx as unknown as { logger?: { warn?: (msg: string) => void } }).logger
      if (typeof logger?.warn === 'function') logger.warn(message)
      else console.warn(message)
    }
    const guardDeps = {
      store,
      ownership,
      sessionSource: () => createHostSessionSource(ctx),
    }
    ctx.inject(['connection', 'typertGateway'], (fork) => {
      fork.effect(() => {
        const uninstallAdmit = installAdmitShadow(fork.connection, guardDeps, warnLog)
        const uninstallDispatch = installDispatchShadows(tryGetService(fork, 'typertGateway'), guardDeps, warnLog)
        return () => {
          uninstallAdmit()
          uninstallDispatch()
        }
      }, 'dsh-login: dispatch-seam guard')
    })
  }

  // Per-identity capability baseline, injected at render time. index-inject
  // fires before any specific user's request, so this declares the ordinary-
  // user surface as a static, safe default (the common case for dsh-login);
  // clients that need the exact identity (an admin, a special account) fetch
  // GET /api/auth/capabilities, which is authoritative. UI-plugin boot code
  // can read window.__DSH_SESSION__ to skip features the current user cannot
  // use instead of probing (and being denied on) them.
  const cap = deriveCapabilities({ username: '', isAdmin: false })
  const sessionBaselineScript = `window.__DSH_SESSION__={username:null,isAdmin:false,capabilities:${JSON.stringify(cap)}};`
  ctx.effect(() => ctx.on('webserver/index-inject', (table: Array<{ kind: string; placement: string; text: string }>) => {
    table.push({ kind: 'script', placement: 'head', text: sessionBaselineScript })
  }), 'dsh-login: capability baseline injection')

  // Teardown: flush pending local files or shared database writes before
  // stopping the state synchronizer.
  // Claimed browser Peers are released first: their abort signals belong to
  // this plugin's lifetime.
  ctx.effect(() => () => {
    identity.disposeAll()
    if (sharedState !== undefined) return sharedState.close()
    return Promise.all([store.flush(), ownership.flush(), hosts.flush(), defaultWorkspaceSetting.flush(), remoteWebUiSetting.flush(), sidebarSetting.flush()])
  }, 'dsh-login: sessions + ownership + hosts + settings flush')
}
