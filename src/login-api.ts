/**
 * Login/logout/setup API handlers for the multi-user flow.
 *
 * Login parses `{username, password}` and verifies against the UserStore
 * (scrypt hashes in the DSH credentials system). Setup is gated on
 * `users.isEmpty()` and creates the forced-admin first account, logging it
 * in immediately. The old single-password credential flow (announce +
 * credentials-storage helpers) was removed with the multi-user switch —
 * the old `password` config key remains configured but unused by these
 * handlers (it now only namespaces the `_USERS` credential ref).
 */
import type { ServerResponse, IncomingMessage } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { SessionStore } from './session.ts'
import type { UserStore } from './users.ts'
import type { TrustedHosts } from './hosts.ts'
import type { ExternalAuthConfig, FetchLike } from './external-auth.ts'
import { fetchExternalIdentity, originFromRequest, pickExternalForRequest } from './external-auth.ts'
import { readBody, sendJson } from './http-json.ts'
import { buildCookieHeader, buildClearCookieHeader, extractSessionToken } from './auth.ts'
import { loginPath } from './mount-path.ts'

/** Shared dependencies for the login/setup handlers. */
export interface LoginDeps {
  users: UserStore
  store: SessionStore
  /** Session lifetime in seconds; stamped onto the Set-Cookie Max-Age. */
  sessionTtl: number
  /** TrustedHosts registry; a successful login/setup auto-learns the Host. Optional for back-compat; learning is skipped when absent. */
  hosts?: TrustedHosts | undefined
  /** Whether auto-learning a successful login's Host is enabled (config.autoTrustHosts). */
  autoTrust?: boolean | undefined
  /**
   * 外部登录接口配置（方案 A）。非空时不再用 UserStore 校验密码，而是服务端
   * 调用该接口取回身份；为空时保持原来的本地多用户流程。
   */
  external?: ExternalAuthConfig | undefined
  /**
   * Loopback（localhost / 127.x / ::1）访问时改用的接口地址。非空时本机访问
   * 走它，其余访问仍走 `external`；两者都为空 = 本地多用户流程。
   */
  externalLocalhost?: ExternalAuthConfig | undefined
  /** 校验失败时回给前端的登录页地址；前端据此跳转。 */
  loginRedirectUrl?: string | undefined
  /** 测试注入的 fetch 实现；生产不设置。 */
  fetchImpl?: FetchLike | undefined
}

/** Parse and validate a `{username, password}` JSON body; null on bad input. */
async function parseCredentials(req: IncomingMessage): Promise<{ username: string; password: string } | null> {
  let body: string
  try {
    body = await readBody(req)
  } catch {
    return null
  }
  let parsed: { username?: unknown; password?: unknown }
  try {
    parsed = JSON.parse(body) as { username?: unknown; password?: unknown }
  } catch {
    return null
  }
  if (typeof parsed.username !== 'string' || typeof parsed.password !== 'string') return null
  return { username: parsed.username, password: parsed.password }
}

/** Best-effort: learn the request Host into the trusted registry. */
function learnRequestHost(req: IncomingMessage, hosts: TrustedHosts): void {
  const host = req.headers.host
  if (typeof host === 'string' && host.length > 0) hosts.learn(host)
}

/**
 * Create the POST /api/auth/login handler.
 *
 * 本地模式（默认）：`{username, password}` 与 UserStore 的 scrypt 哈希比对。
 * 外部模式（配置了 authApiUrl）：服务端调用外部接口取回 `{username,isAdmin}`；
 * 接口不可达、状态码非 2xx、响应缺少用户名一律 401，并在配置跳转地址时把
 * `redirectUrl` 一并返回给前端。两种模式成功后都走同一套会话下发逻辑。
 */
export function createLoginHandler(deps: LoginDeps): WebRoute['handler'] {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const creds = await parseCredentials(req)
    if (creds === null) {
      sendJson(res, 400, { error: 'bad request' })
      return
    }

    let username: string
    let isAdmin: boolean
    // 按本次请求的 Host 选接口：localhost / 127.x / ::1 用本机专用地址。
    const external = pickExternalForRequest(deps.external, deps.externalLocalhost, req.headers)
    if (external !== undefined) {
      try {
        const identity = await fetchExternalIdentity(
          creds,
          req.headers as Record<string, string | string[] | undefined>,
          external,
          deps.fetchImpl,
          originFromRequest(req.headers as Record<string, string | string[] | undefined>),
        )
        // 外部身份自动登记到账号列表；禁用账号依旧 fail-closed。
        const registered = await deps.users.upsertExternal(identity.username, identity.isAdmin).catch(() => undefined)
        if (registered === undefined) throw new Error('external account disabled')
        username = identity.username
        isAdmin = identity.isAdmin
      } catch {
        const body: { error: string; redirectUrl?: string } = { error: 'external authentication failed' }
        if (deps.loginRedirectUrl !== undefined && deps.loginRedirectUrl !== '') {
          body.redirectUrl = deps.loginRedirectUrl
        }
        sendJson(res, 401, body)
        return
      }
    } else {
      if (await deps.users.isEmpty()) {
        sendJson(res, 500, { error: 'no users configured' })
        return
      }
      const record = await deps.users.verify(creds.username, creds.password)
      if (record === undefined) {
        sendJson(res, 401, { error: 'invalid credentials' })
        return
      }
      username = record.username
      isAdmin = record.isAdmin
      // Best-effort audit stamp (shown in 设置-用户管理): never fail a
      // verified login over it. External identities have no local record.
      await deps.users.touchLastLogin(username).catch(() => {})
    }

    const session = deps.store.create(username, isAdmin)
    if (deps.autoTrust === true && deps.hosts !== undefined) learnRequestHost(req, deps.hosts)
    res.setHeader('Set-Cookie', buildCookieHeader(session.token, deps.sessionTtl))
    sendJson(res, 200, { ok: true })
  }
}

/**
 * Create the POST /api/auth/logout handler. Revokes the session (if present)
 * and clears the cookie.
 */
export function createLogoutHandler(store: SessionStore): WebRoute['handler'] {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const token = extractSessionToken(req.headers.cookie)
    if (token !== undefined) store.revoke(token)
    res.setHeader('Set-Cookie', buildClearCookieHeader())
    res.writeHead(200)
    res.end()
  }
}

/**
 * Create the GET /logout handler: revoke the session (if present), clear
 * the cookie, and redirect to /login. A convenience twin of the POST route
 * so a plain link can log the user out.
 */
export function createLogoutRedirectHandler(store: SessionStore, basePath = ''): WebRoute['handler'] {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const token = extractSessionToken(req.headers.cookie)
    if (token !== undefined) store.revoke(token)
    res.setHeader('Set-Cookie', buildClearCookieHeader())
    res.writeHead(302, { Location: loginPath(req, basePath) })
    res.end()
  }
}

/**
 * Create the POST /api/auth/setup handler. Only callable while no user
 * exists (first-time setup): creates the forced-admin account and logs it
 * in. Returns 403 once any user exists.
 */
export function createSetupHandler(deps: LoginDeps): WebRoute['handler'] {
  return async (req: IncomingMessage, res: ServerResponse) => {
    // 外部模式下账号由外部系统管理，首次初始化入口必须关闭，否则任何人都能
    // 借空用户库创建一个本地管理员。按请求 Host 判定，本机访问也算外部模式。
    if (pickExternalForRequest(deps.external, deps.externalLocalhost, req.headers) !== undefined) {
      sendJson(res, 403, { error: 'setup disabled in external auth mode' })
      return
    }
    // Security gate: only allow setup while the user store is empty.
    if (!(await deps.users.isEmpty())) {
      sendJson(res, 403, { error: 'users already exist' })
      return
    }
    const creds = await parseCredentials(req)
    if (creds === null || creds.password.length === 0) {
      sendJson(res, 400, { error: 'bad request' })
      return
    }
    let record
    try {
      // First account is always the forced admin.
      record = await deps.users.create(creds.username, creds.password, true)
    } catch {
      sendJson(res, 400, { error: 'bad request' })
      return
    }
    // First-time setup both creates the forced-admin account and signs it
    // in, so its last-login stamp starts at creation.
    await deps.users.touchLastLogin(record.username).catch(() => {})
    const session = deps.store.create(record.username, record.isAdmin)
    if (deps.autoTrust === true && deps.hosts !== undefined) learnRequestHost(req, deps.hosts)
    res.setHeader('Set-Cookie', buildCookieHeader(session.token, deps.sessionTtl))
    sendJson(res, 200, { ok: true })
  }
}
