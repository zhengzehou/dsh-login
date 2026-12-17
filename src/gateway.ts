import type { ServerResponse, IncomingMessage } from 'node:http'
import { readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { serveStatic } from './serve-static.ts'
import { loginPath, mountPrefix, withBasePathVar } from './mount-path.ts'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { SessionStore } from './session.ts'
import { buildClearCookieHeader, buildCookieHeader, extractSessionToken } from './auth.ts'
import { applyUiGate } from './ui-gate.ts'
import type { Config } from './config.ts'
import type { WebIdentity } from './web-auth.ts'
import type { TrustedHosts } from './hosts.ts'
import type { ExternalAuthConfig, FetchLike } from './external-auth.ts'
import { fetchExternalSession, isExternalUnauthenticated, originFromRequest, pickExternalForRequest } from './external-auth.ts'
import type { UserStore } from './users.ts'

/**
 * Render index.html through the webserver's injection pipeline.
 *
 * Harness 0.1.1-rc.1 moved the boot manifest (the window.__ModuleLoader__ queue
 * facade, its parser preloads, and window.__DSH_BOOT__) from raw tapIndex
 * transforms into the structured injection table rendered only by
 * webServer.renderIndex. applyIndexTaps still exists but runs just the raw
 * taps, so calling it alone would serve an index with no module loader - the
 * shell then fails with "web boot: window.__ModuleLoader__ bootstrap facade is
 * missing". Prefer renderIndex and fall back to applyIndexTaps on harness
 * 0.1.0-rc.x, where it is the full pipeline.
 */
function indexRenderer(ctx: Context, distIndex: string): (peer?: unknown) => Promise<string> {
  return async (peer?: unknown): Promise<string> => {
    const body = await readFile(distIndex, 'utf8')
    const webServer = ctx.webServer as {
      renderIndex?: (html: string, peer: unknown) => string
      applyIndexTaps?: (html: string) => string
    }
    const render = webServer.renderIndex ?? webServer.applyIndexTaps?.bind(webServer)
    if (typeof render !== 'function') return body
    // DSH 0.2.3-alpha.1 threads the admitted PeerScope through every
    // index-inject listener (and clones it into each injected row's context).
    // The gateway hands it the Peer dsh-login claimed for this browser
    // session; the legacy principal stub keeps rc.5 lines (which only read
    // `principal.kind`) working, and covers the index when no Peer exists.
    const pagePeer = peer ?? { principal: { kind: 'owner' } }
    return render.call(webServer, body, pagePeer)
  }
}

/**
 * 在已渲染的 index.html 中按会话角色写入浏览器标记。外部接口返回的 isAdmin
 * 已存进本地会话，这里直接据会话注入同步脚本：管理员写入
 * localStorage.dsh_admin=zmzAdmin，普通用户清除旧值，避免切换身份后残留。
 * 脚本放在 head 末尾，确保应用启动代码读取前已完成。
 */
export function withAdminLocalStorageFlag(html: string, isAdmin: boolean): string {
  const script = isAdmin
    ? '<script>try{localStorage.setItem("dsh_admin","zmzAdmin")}catch(e){}</script>'
    : '<script>try{localStorage.removeItem("dsh_admin")}catch(e){}</script>'
  const headEnd = html.indexOf('</head>')
  if (headEnd >= 0) return html.slice(0, headEnd) + script + html.slice(headEnd)
  const bodyEnd = html.indexOf('</body>')
  if (bodyEnd >= 0) return html.slice(0, bodyEnd) + script + html.slice(bodyEnd)
  return script + html
}

/**
 * The upstream Connection service surface the index handshake relies on.
 * The core dsh-client-connection provides HostConnectionService, which keeps
 * the real BrowserAuth in its `browserAuth` field (its `launchToken` is a
 * plain runtime field despite the private TS annotation); alternative or
 * test connections may expose the same surface directly on the service.
 */
interface ConnectionAuth {
  authorizeIndex(req: IncomingMessage, res: ServerResponse): boolean
  browserAuth?: {
    isAuthenticated?(request: { headers: IncomingMessage['headers'] }, secure?: boolean): boolean
    launchToken?: unknown
  }
  isAuthenticated?(request: { headers: IncomingMessage['headers'] }, secure?: boolean): boolean
  launchToken?: unknown
}

/**
 * What the core writes during the captured server-side exchange: the status
 * line and the response headers of a response that is never sent anywhere.
 */
interface ExchangeCapture {
  readonly status: number
  readonly headers: Record<string, string | string[]>
}

/**
 * A minimal ServerResponse stand-in that records what the connection writes
 * during the server-side launch-token exchange (issue #10). The core (and
 * the connection surface generally) only calls `writeHead(code, headers)`
 * and `end(body?)` on it.
 */
function createCaptureResponse(): ServerResponse & ExchangeCapture {
  const headers: Record<string, string | string[]> = {}
  let status = 0
  const capture = {
    get status() {
      return status
    },
    get headers() {
      return headers
    },
    writeHead(code: number, writeHeaders?: Record<string, string | string[]>): void {
      status = code
      if (writeHeaders !== undefined) {
        for (const [name, value] of Object.entries(writeHeaders)) {
          headers[name.toLowerCase()] = value
        }
      }
    },
    setHeader(name: string, value: string | string[]): void {
      headers[name.toLowerCase()] = value
    },
    end(..._: unknown[]): void {},
  }
  return capture as unknown as ServerResponse & ExchangeCapture
}

/**
 * Run the core launch-token exchange server-side (issue #10) and return the
 * minted browser cookie, or undefined when the exchange did not mint one.
 *
 * A synthesized root request carrying the token is fed through the
 * connection's own `authorizeIndex` — the same entry the browser would hit
 * at `/?token=…` — with a capture response. The connection therefore owns
 * the entire cookie format, authority binding, and Secure handling;
 * dsh-login only replays the resulting `set-cookie`. No redirect and no
 * token ever reach the client.
 */
function mintCoreCookie(
  connection: ConnectionAuth,
  launchToken: string,
  req: IncomingMessage,
): string | string[] | undefined {
  const synthesized = {
    method: 'GET',
    url: `/?token=${encodeURIComponent(launchToken)}`,
    headers: req.headers,
  } as unknown as IncomingMessage
  const capture = createCaptureResponse()
  try {
    connection.authorizeIndex(synthesized, capture)
  } catch {
    return undefined
  }
  const cookie = capture.headers['set-cookie']
  return typeof cookie === 'string' || Array.isArray(cookie) ? cookie : undefined
}

/**
 * The index `authorizeIndex` callback handed to `serveStatic` (DSH ≥
 * 0.1.5-alpha.1 requires it). dsh-login validates its login wall in the
 * handler, so this forwards to the upstream Connection service's
 * `authorizeIndex`, which hands the browser its /api browser-session cookie
 * (the enabled `connection` row owns /api transport). When Connection is
 * absent from the fiber we accept, so a boot without it still serves.
 *
 * Fresh-device bootstrap (issue #3): the core BrowserAuth mints its
 * authority-bound cookie ONLY during the `GET /?token=<launchToken>`
 * exchange, and dsh-login's login wall never routes the browser through it —
 * a device that just logged in holds only `dsh_session`, so a bare index
 * forward would return the core's plain-text 401 ("dsh web authentication
 * required").
 *
 * Issue #10: the original fix bounced the browser to `/?token=<token>`,
 * which handed the process launch token to the remote client (Location
 * header → history, proxy logs) — and the same token is accepted by the
 * core's `GET /connect` for an owner-principal API credential, so any
 * logged-in user could escalate. The bootstrap now runs the same exchange
 * server-side (`mintCoreCookie`): the minted cookie is replayed onto the
 * index response and no redirect is issued, so the token never leaves the
 * process (only the local console print, as upstream delivers it). When the
 * exchange mints nothing the request falls through to the connection's own
 * answer — never back to a token-bearing redirect.
 *
 * The cookie probe receives the listener's own protocol decision
 * (`webServer.protocol === 'https:'`, the same derivation the core's
 * service wrapper applies): native-TLS listeners mint cookies bound to the
 * https-origin audience, which a secure-blind probe would never match.
 * Requests already carrying a token always forward (the connection owns the
 * real exchange), and connections without the browserAuth surface keep the
 * plain forward semantics.
 *
 * @returns true when the SPA index may be served; false when an upstream
 *   redirect/401 has already been written.
 */
function createAuthorizeIndex(ctx: Context): (req: IncomingMessage, res: ServerResponse) => boolean {
  return (req, res) => {
    const connection = ctx.get('connection') as (ConnectionAuth & { createPeer?: unknown }) | undefined
    if (connection === undefined) return true
    // DSH 0.2.3-alpha.1 removed `connection.authorizeIndex` and the
    // browser-session cookie handshake with it: the /api carriers now admit
    // through `connection.authentication`, where dsh-login registers its own
    // provider (src/web-auth.ts). The browser therefore already holds a Peer
    // by the time this gateway runs, and there is no core cookie to mint.
    // Detected by the registry, not by `createPeer`: 0.2.2-rc.5 already exposed
    // `createPeer` on the Host connection service, but still needs the legacy
    // browser-auth cookie handshake below for its `/api` carrier. The read is
    // guarded because cordis throws on a service property that was not
    // declared in this fiber's inject list.
    if (hasAuthenticationRegistry(connection)) return true
    if (typeof connection.authorizeIndex !== 'function') return true
    const auth = connection.browserAuth ?? connection
    const secure = (ctx.webServer as { protocol?: string } | undefined)?.protocol === 'https:'
    const hasTokenParam = req.url !== undefined && /[?&]token=/.test(req.url)
    if (
      !hasTokenParam &&
      typeof auth.isAuthenticated === 'function' &&
      !auth.isAuthenticated(req, secure) &&
      typeof auth.launchToken === 'string' &&
      auth.launchToken.length > 0
    ) {
      const minted = mintCoreCookie(connection, auth.launchToken, req)
      if (minted !== undefined) {
        res.setHeader('set-cookie', minted)
        return true
      }
      // The exchange minted nothing (e.g. no usable Host authority): fall
      // through to the connection's own answer below.
    }
    return connection.authorizeIndex(req, res)
  }
}

/** 网关的外部身份依赖；Cookie 模式（authApiCookieMode）下生效。 */
export interface GatewayExternalDeps {
  /** 页面刷新时复查当前用户默认工作区的目录/注册是否仍然存在。 */
  provisioner?: {
    ensureOnRefresh(user: { username: string; isAdmin: boolean }): Promise<void>
  } | undefined
  /** 外部接口配置，与 /api/auth/login 共用同一份。 */
  external?: ExternalAuthConfig | undefined
  /** Loopback（localhost / 127.x / ::1）访问时改用这份接口地址；未配置则沿用 external。 */
  externalLocalhost?: ExternalAuthConfig | undefined
  /** 自动信任成功校验请求的 Host（与登录接口同一套注册表）。 */
  hosts?: TrustedHosts | undefined
  autoTrust?: boolean | undefined
  /** 测试注入的 fetch 实现；生产不设置。 */
  fetchImpl?: FetchLike | undefined
  /** 外部身份自动登记到账号列表。可选以兼容旧调用方。 */
  users?: UserStore | undefined
}

/** 未登录时的跳转地址：配置了 loginRedirectUrl 用它，否则内置 /login（含挂载前缀）。 */
function loginLocation(req: IncomingMessage, config: Config): string {
  const configured = config.loginRedirectUrl
  return configured === undefined || configured === '' ? loginPath(req, config.webBasePath) : configured
}

/**
 * Create the gateway handler used as the webserver fallback. The dsh-login
 * login wall runs first: no valid dsh-login cookie → 302 to /login for any
 * fallback path (pages, assets, SPA routes). Authenticated requests are served
 * static files via the frontend-static `serveStatic`, whose `authorizeIndex`
 * runs the upstream Connection browser-session handshake so the restored
 * `connection` row accepts the SPA's /api calls.
 *
 * Uses registerFallback (not prefix /) because the WebServer's prefix match
 * checks 'pathname.startsWith(prefix + '/')' - for prefix '/' that becomes
 * '//', which no normal path starts with. A prefix '/' route only matches the
 * exact path '/'. The fallback handler catches everything no named route
 * claims, which is the correct catch-all behavior for the gateway.
 */
export function createGatewayHandler(
  ctx: Context,
  config: Config,
  store: SessionStore,
  identity?: WebIdentity,
  deps: GatewayExternalDeps = {},
): WebRoute['handler'] {
  const distRoot = dirname(config.distIndex)
  const renderIndex = indexRenderer(ctx, config.distIndex)
  const authorizeIndex = createAuthorizeIndex(ctx)
  // 默认接口地址是同站相对路径，按当前请求 Host 解析；协议优先取监听器
  // 的协议决策（与 createAuthorizeIndex 一致），可被 x-forwarded-proto 覆盖。
  const serverProtocol = (ctx.webServer as { protocol?: string } | undefined)?.protocol === 'https:' ? 'https' : 'http'

  return async (req: IncomingMessage, res: ServerResponse, admitted?: unknown) => {
    // Non-GET/HEAD without a matching named route is 405 (fallback-only
    // semantics: named routes own their method handling).
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405)
      res.end()
      return
    }
    let token = extractSessionToken(req.headers.cookie)
    let session = token === undefined ? undefined : store.verify(token)
    // 外部接口地址逐请求解析：浏览器以 localhost / 127.x / ::1 打开时用
    // authApiLocalhostUrl，其余用 authApiUrl。两份都为空 = 本地用户库模式。
    // 必须在每次请求内取，因为 Host 是请求级信息，启动时无法预知。
    const external = pickExternalForRequest(deps.external, deps.externalLocalhost, req.headers)
    // Cookie 模式：嵌入场景下浏览器没有本地会话，但已在外站登录。拿浏览器
    // Cookie 去问外部接口；成功则就地签发 dsh_session 并继续服务，失败才跳
    // 登录页。本地会话一旦建立，后续请求不再调用外部接口。
    if (session === undefined && config.authApiCookieMode && external !== undefined) {
      try {
        const identityFromApi = await fetchExternalSession(
          req.headers,
          { ...external, method: config.authApiCheckMethod },
          deps.fetchImpl,
          originFromRequest(req.headers, serverProtocol),
        )
        // 自动登记外部身份到账号列表（含禁用心智）：写凭据失败不能阻断放行。
        if (deps.users !== undefined) {
          const registered = await deps.users.upsertExternal(identityFromApi.username, identityFromApi.isAdmin).catch(() => undefined)
          // 本地禁用的账号即便外部接口放行也不建会话。
          if (registered === undefined) throw new Error('external account disabled')
        }
        const created = store.create(identityFromApi.username, identityFromApi.isAdmin)
        if (deps.autoTrust === true && deps.hosts !== undefined) {
          const host = req.headers.host
          if (typeof host === 'string' && host !== '') deps.hosts.learn(host)
        }
        res.setHeader('Set-Cookie', buildCookieHeader(created.token, config.sessionTtl))
        token = created.token
        session = created
      } catch {
        // 外部接口不可达 / 判定未登录：落到下面的 302 逻辑，不签发本地会话。
      }
    }
    if (session === undefined) {
      // 配置了指定登录页时直接跳过去（可以是同域路径，也可以是外部 SSO 站点）；
      // 未配置时保持原来的内置 /login。子路径部署（如反代挂在 /dsh/）下，
      // 代理通常剥掉前缀再转发，服务端看不到挂载点，只能靠标准的
      // X-Forwarded-Prefix 头补回前缀，否则浏览器会跳到站点根而不是插件。
      res.writeHead(302, { Location: loginLocation(req, config) })
      res.end()
      return
    }
    store.cleanup()
    const rawPath = new URL(req.url ?? '/', 'http://x').pathname
    // Under DSH 0.2.3-alpha.1 the webserver admits the request before the
    // fallback runs and passes its admitted PeerScope as the third argument.
    // When the fallback seat is declared `auth: 'anonymous'` (no live
    // session) there is no Peer; for a logged-in browser the plugin's own
    // provider already claimed one, and the index must render with it.
    const pagePeer = admitted ?? (
      token === undefined
        ? undefined
        : identity?.peerForSession(token, { username: session.user, isAdmin: session.isAdmin })
    )
    // 页面级实时角色校验：render 回调只在 index 文档触发（静态资源不走这里），
    // 所以每次打开/刷新页面都用外部接口的最新结果刷新 isAdmin。身份变化时换发
    // 新 token，让 web-auth 的 peer 缓存与 admit shadow 的 wrap 缓存按新 token
    // 重建，工作区过滤守卫随即按新角色生效。
    // 注意：此处 session/token/pagePeer 已在上面算好；实时刷新成功后要更新局部
    // 变量并重算 peer，否则 index 注入与 UI gate 仍用旧角色。
    let refreshedPeer: unknown = undefined
    /**
     * 页面刷新时的实时校验。
     * 返回 'unauthenticated' 表示外部接口**明确判定未登录**（401/403
     * 或取不到用户名）：调用方需要撤销本地会话并跳转登录页；
     * 接口不可达/5xx 仍按 authApiFailClosed 降级，返回 'ok'。
     */
    const refresh = async (): Promise<'ok' | 'unauthenticated'> => {
      if (!config.authApiRealtimeCheck || !config.authApiCookieMode || external === undefined) return 'ok'
      let fresh: { username: string; isAdmin: boolean } | undefined
      try {
        const identityFromApi = await fetchExternalSession(
          req.headers,
          { ...external, method: config.authApiCheckMethod },
          deps.fetchImpl,
          originFromRequest(req.headers, serverProtocol),
        )
        if (deps.users !== undefined) {
          const registered = await deps.users.upsertExternal(identityFromApi.username, identityFromApi.isAdmin).catch(() => undefined)
          if (registered === undefined) return 'ok' // 本地禁用账号：不刷新，沿用当前会话
        }
        fresh = { username: identityFromApi.username, isAdmin: identityFromApi.isAdmin }
      } catch (error) {
        // 明确未登录：不算“接口不可达”，必须拦截本地会话。
        if (isExternalUnauthenticated(error)) return 'unauthenticated'
        // 接口不可达：按 authApiFailClosed 决定降级策略。
        if (config.authApiFailClosed) fresh = { username: session.user, isAdmin: false }
        else return 'ok'
      }
      if (fresh === undefined) return 'ok'
      const changed = fresh.username !== session.user || fresh.isAdmin !== session.isAdmin
      if (!changed) return 'ok'
      // 撤销旧 token 并签发新会话：peer 缓存按 token 键控，换 token 即失效。
      store.revoke(token)
      const created = store.create(fresh.username, fresh.isAdmin)
      res.setHeader('Set-Cookie', buildCookieHeader(created.token, config.sessionTtl))
      token = created.token
      session = created
      // 重算页面 peer：让 index-inject 看到的新身份与会话一致。
      if (admitted === undefined && token !== undefined) {
        refreshedPeer = identity?.peerForSession(token, { username: session.user, isAdmin: session.isAdmin })
      }
      return 'ok'
    }

    // Whole-UI role gating (config.uiRoleGate): an ordinary user's index
    // ships with the admin-only client bundles removed from the boot graph,
    // so their shell never activates those plugins. renderIndex is invoked
    // by serveStatic only for the index document, and the session was just
    // verified above, so the per-request closure sees the live identity.
    // Admins (and deployments with the gate off) get the unmodified render.
    // 返回 null 表示已直接写出 302（外部接口判定未登录），serveStatic 不再写 200。
    const render = async (): Promise<string | null> => {
      const outcome = await refresh()
      if (outcome === 'unauthenticated') {
        // 外部接口明确判定未登录：撤销本地会话、清 Cookie 并跳登录页。
        if (token !== undefined) store.revoke(token)
        res.setHeader('Set-Cookie', buildClearCookieHeader())
        res.writeHead(302, { Location: loginLocation(req, config) })
        res.end()
        return null
      }
      // 只在 index 文档渲染时复查用户工作区：目录或工作区注册被删除后，
      // 页面刷新即重新创建/注册并播种会话，不需要用户手动清 Cookie 或发 /api 请求。
      if (deps.provisioner !== undefined) {
        try {
          await deps.provisioner.ensureOnRefresh({ username: session.user, isAdmin: session.isAdmin })
        } catch {
          // best-effort：工作区恢复失败不影响页面渲染，后续 /api 请求仍会重试。
        }
      }
      const renderPeer = refreshedPeer ?? pagePeer
      const body = config.uiRoleGate && !session.isAdmin
        ? await applyUiGate(await renderIndex(renderPeer))
        : await renderIndex(renderPeer)
      // 外部校验结果已经落在 session.isAdmin 上；把管理员标记同步给浏览器，
      // 普通用户则清掉可能残留的旧标记。注入放在 UI gate 之后，避免被门控改写。
      // 挂载前缀同源解析：配置优先，其次反向代理的 X-Forwarded-Prefix，
      // 这样未显式配置 webBasePath 时页面仍能拿到正确前缀。
      return withBasePathVar(
        withAdminLocalStorageFlag(body, session.isAdmin),
        mountPrefix(req, config.webBasePath),
      )
    }
    await serveStatic(
      decodeURIComponent(rawPath),
      res,
      distRoot,
      config.distIndex,
      () => authorizeIndex(req, res),
      render,
    )
  }
}

/**
 * Whether the connection service carries the 0.2.3-alpha.1 authentication
 * registry. Reading a service property that this fiber did not declare in its
 * `inject` list raises in cordis, so the probe is guarded: a throw means "not
 * available here", which is the rc.5 answer for the plugins that never
 * declared `connection.authentication`.
 */
function hasAuthenticationRegistry(connection: object): boolean {
  try {
    return (connection as { authentication?: unknown }).authentication !== undefined
  } catch {
    return false
  }
}