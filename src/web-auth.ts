/**
 * Browser identity for the DSH 0.2.3-alpha.1 connection seam.
 *
 * Why this exists
 * ---------------
 * Under the rc.5-era connection service dsh-login handed the browser its /api
 * credential itself: the gateway replayed the core's `GET /?token=` exchange
 * server-side (`mintCoreCookie`) and then forwarded every index request to
 * `connection.authorizeIndex`. DSH 0.2.3-alpha.1 deleted that surface
 * (`browser-auth.ts` is gone; the browser cookie now belongs to the
 * `@deepseek-ai/dsh-host-authentication-token` plugin) and replaced it with
 * `connection.authentication`: an ordered registry of credential verifiers.
 * The webserver's admission path (`webserver/authorize` bail → HostConnection
 * source fence → `authentication.authenticate`) asks that registry who a
 * request speaks for, and the accepted `PeerScope` is what every carrier
 * (the `/api` Fetch route, the `/api/remote.mux` upgrade) hands to the RPC
 * dispatch layer.
 *
 * dsh-login therefore registers a provider of its own: a request carrying a
 * live `dsh_session` cookie authenticates to an owner Peer tagged with the
 * dsh-login user, and every other request falls through to the next provider
 * (the core browser/API-token providers keep working for CLI and SDK use).
 * No live session means no Peer, so the connection layer answers 401 before
 * any bridge or dispatch code runs — the login wall keeps its meaning.
 *
 * The claimed peer is cached per session token: the carrier, the dispatch
 * guard and the index render then all see the same Peer object for the same
 * browser session, which is what upstream identity checks (`client.peer !==
 * peer`) and dsh-login's own `peerUser()` tag expect.
 */

import type { Context } from '@deepseek-ai/cordis'
import { extractSessionToken } from './auth.ts'
import { tagPeer, type PeerUser } from './dispatch-guard.ts'
import type { Session, SessionStore } from './session.ts'
import {
  fetchExternalSession,
  isExternalUnauthenticated,
  originFromRequest,
  pickExternalForRequest,
  type ExternalAuthConfig,
  type FetchLike,
} from './external-auth.ts'

/** Request headers as either the Fetch `Headers` or a node:http record. */
export type HeaderSource = Headers | Readonly<Record<string, string | readonly string[] | undefined>>

export const DSH_LOGIN_AUTH_SERVICE = 'dshLoginAuth'

export interface DshLoginIdentity {
  username: string
  isAdmin: boolean
}

/** 完整登录身份（插件 API 用）：基础身份 + 角色列表 + 来源。 */
export interface DshLoginUser extends DshLoginIdentity {
  /** 角色列表：外部接口透传原始 role/roles，本地用户按 isAdmin 派生。 */
  roles: string[]
  /** 身份来源：本地 dsh_session 会话或外部实时校验。 */
  source: 'local' | 'external'
}

/** 登录态三态：已登录 / 明确未登录 / 无法判定（外部接口不可达且无本地会话）。 */
export type DshLoginAuthState = 'authenticated' | 'anonymous' | 'unavailable'

/** whoami 的返回结构（同时作为 HTTP /api/dsh-login/v1/session 的响应体）。 */
export interface DshLoginWhoAmI {
  state: DshLoginAuthState
  authenticated: boolean
  /** 本次判定是否未经降级：实时校验成功、外部明确拒绝，或纯本地模式直接命中/未命中。 */
  verified: boolean
  user: DshLoginUser | null
  /** 本地 dsh_session 的过期时间戳（仅在存在本地会话时有值）。 */
  expiresAt?: number
  /** 判定时刻（毫秒时间戳）。 */
  checkedAt: number
  /** 未登录或降级原因：no-session / external-unauthenticated / external-unavailable。 */
  reason?: string
}

export interface DshLoginAuthService {
  /** 服务契约版本：新增字段为加法，破坏性改动升版本。 */
  version: 1
  /** 本地会话校验（仅看 dsh_session Cookie），供既有链路使用。 */
  authenticate(headers: HeaderSource | undefined): DshLoginIdentity | undefined
  /**
   * 不依赖本地会话的身份判定：管理员会话直接返回；否则用请求自带的外部
   * 登录 Cookie 实时调外部认证接口，返回当前访客身份（含 isAdmin）。
   * 供管理面（如 API Key 配置页）按管理员权限控制，不要求已有 dsh_session。
   * 未配置外部接口或接口不可达时退回本地会话身份（可能为 undefined）。
   */
  resolveIdentity(headers: HeaderSource | undefined): Promise<DshLoginIdentity | undefined>
  /**
   * 插件 API：解析请求的完整登录态（含用户名、isAdmin、角色透传）。
   * 配置了外部接口时每次调用都实时请求外部认证接口，外部结果是事实来源；
   * 外部明确未登录即返回 anonymous；外部不可达时退回本地会话（verified=false），
   * 无本地会话则返回 unavailable。永不抛错。
   */
  whoami(headers: HeaderSource | undefined): Promise<DshLoginWhoAmI>
  /** 插件 API：当前请求是否为已登录管理员（按 whoami 结果判定）。 */
  isAdmin(headers: HeaderSource | undefined): Promise<boolean>
}

/** 外部认证接口解析选项（供 resolveIdentity 使用）。 */
export interface DshLoginAuthOptions {
  /** 普通（域名/反代）场景的外部认证配置 */
  external?: () => ExternalAuthConfig | undefined
  /** loopback 场景的外部认证配置 */
  externalLocalhost?: () => ExternalAuthConfig | undefined
  /** Cookie 模式校验方法（GET/POST） */
  checkMethod?: () => string
  /** 测试可注入的 fetch 实现 */
  fetchImpl?: FetchLike
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    dshLoginAuth: DshLoginAuthService
  }
}

/** Minimal Peer surface this module creates and reads (a superset is fine). */
export interface PeerScopeLike {
  readonly id: string
  readonly principal: unknown
  dispose(): Promise<void>
}

/** The connection-service surface this module feature-detects. */
export interface ConnectionLike {
  createPeer?(options: {
    readonly principal: { readonly kind: 'owner' }
    readonly interactions?: 'answer' | 'none'
  }): PeerScopeLike
  authentication?: {
    register(provider: {
      authenticate(request: { readonly headers: HeaderSource }): PeerScopeLike | undefined
    }): () => Promise<void>
  }
}

/** Identity cache bound: one Peer per live session token, oldest evicted first. */
const PEER_CACHE_LIMIT = 256

/**
 * Read one header from either header representation.
 * @param headers - Fetch `Headers` or a node:http header record.
 * @param name - lower-case header name.
 * @returns the header value, or undefined when absent.
 */
function readHeader(headers: HeaderSource | undefined, name: string): string | undefined {
  if (headers === undefined) return undefined
  const get = (headers as Headers).get
  if (typeof get === 'function') return get.call(headers, name) ?? undefined
  const record = headers as Readonly<Record<string, string | readonly string[] | undefined>>
  const value = record[name]
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.join('; ')
  return undefined
}

/**
 * Resolve the dsh-login user behind a request's cookie header.
 * @param headers - request headers from the webserver or the connection fence.
 * @param store - dsh-login session store (the identity authority).
 * @returns the session token and its user, or undefined when unauthenticated.
 */
export function sessionFromHeaders(
  headers: HeaderSource | undefined,
  store: SessionStore,
): { token: string; user: PeerUser } | undefined {
  const token = extractSessionToken(readHeader(headers, 'cookie'))
  if (token === undefined) return undefined
  const session = store.verify(token)
  if (session === undefined) return undefined
  return { token, user: { username: session.user, isAdmin: session.isAdmin } }
}

/** 本地会话的完整身份（角色按 isAdmin 派生，与本地用户库模型一致）。 */
function localUser(session: Session): DshLoginUser {
  return {
    username: session.user,
    isAdmin: session.isAdmin,
    roles: [session.isAdmin ? 'admin' : 'user'],
    source: 'local',
  }
}

/** 读取请求 Cookie 对应的本地会话（含过期时间）。 */
function localSession(headers: HeaderSource | undefined, store: SessionStore): Session | undefined {
  const token = tokenFromHeaders(headers)
  return token === undefined ? undefined : store.verify(token)
}

function tokenFromHeaders(headers: HeaderSource | undefined): string | undefined {
  return extractSessionToken(readHeader(headers, 'cookie'))
}

export function createDshLoginAuthService(
  store: SessionStore,
  options: DshLoginAuthOptions = {},
): DshLoginAuthService {
  const whoami = async (headers: HeaderSource | undefined): Promise<DshLoginWhoAmI> => {
    const source: HeaderSource = headers ?? {}
    const checkedAt = Date.now()
    const local = localSession(headers, store)
    const external = pickExternalForRequest(
      options.external?.(),
      options.externalLocalhost?.(),
      source,
    )
    // 纯本地用户库模式：没有外部接口，本地会话就是权威。
    if (external === undefined) {
      if (local === undefined) {
        return {
          state: 'anonymous',
          authenticated: false,
          verified: true,
          user: null,
          checkedAt,
          reason: 'no-session',
        }
      }
      return {
        state: 'authenticated',
        authenticated: true,
        verified: true,
        user: localUser(local),
        expiresAt: local.expiresAt,
        checkedAt,
      }
    }
    // 外部接口模式：每次调用都实时校验，外部结果是事实来源。
    try {
      const identity = await fetchExternalSession(
        source,
        { ...external, method: options.checkMethod?.() ?? external.method },
        options.fetchImpl,
        originFromRequest(source, 'http'),
      )
      return {
        state: 'authenticated',
        authenticated: true,
        verified: true,
        user: {
          username: identity.username,
          isAdmin: identity.isAdmin,
          roles: identity.roles,
          source: 'external',
        },
        ...(local !== undefined && local.user === identity.username ? { expiresAt: local.expiresAt } : {}),
        checkedAt,
      }
    } catch (error) {
      if (isExternalUnauthenticated(error)) {
        // 外部明确判定未登录：即使本地还有旧会话也如实报告匿名。
        return {
          state: 'anonymous',
          authenticated: false,
          verified: true,
          user: null,
          checkedAt,
          reason: 'external-unauthenticated',
        }
      }
      // 外部不可达：有本地会话则降级使用本地会话身份（verified=false）；
      // 连本地会话也没有则返回 unavailable，让调用方决定如何处理。
      if (local !== undefined) {
        return {
          state: 'authenticated',
          authenticated: true,
          verified: false,
          user: localUser(local),
          expiresAt: local.expiresAt,
          checkedAt,
          reason: 'external-unavailable',
        }
      }
      return {
        state: 'unavailable',
        authenticated: false,
        verified: false,
        user: null,
        checkedAt,
        reason: 'external-unavailable',
      }
    }
  }

  return {
    version: 1,
    authenticate(headers) {
      return sessionFromHeaders(headers, store)?.user
    },
    async resolveIdentity(headers) {
      const session = sessionFromHeaders(headers, store)?.user
      // 管理员会话直接放行，避免每次管理面请求都打外部接口。
      if (session?.isAdmin === true) return session
      const source: HeaderSource = headers ?? {}
      const external = pickExternalForRequest(
        options.external?.(),
        options.externalLocalhost?.(),
        source,
      )
      if (external !== undefined) {
        try {
          const identity = await fetchExternalSession(
            source,
            { ...external, method: options.checkMethod?.() ?? external.method },
            options.fetchImpl,
            originFromRequest(source, 'http'),
          )
          // 外部接口是角色的事实来源：直接采用外部返回的身份（管理员或普通用户）。
          // 保持既有契约只返回基础身份（roles 走 whoami / HTTP 插件 API）。
          return { username: identity.username, isAdmin: identity.isAdmin }
        } catch {
          // 外部接口不可达/未登录：退回本地会话身份；都没有则交给 admin token 兜底。
        }
      }
      return session
    },
    whoami,
    async isAdmin(headers) {
      return (await whoami(headers)).user?.isAdmin === true
    },
  }
}

/**
 * The per-plugin identity authority: session cookie → tagged owner Peer.
 *
 * One instance lives on the plugin fiber. It creates peers lazily (the
 * connection service may load after dsh-login) and drops them with the
 * plugin's own teardown; an evicted peer is disposed so its abort signal and
 * any connection-registration it carried are released.
 */
export interface WebIdentity {
  /**
   * Claim (or reuse) the tagged Peer for one live session token.
   * @param token - `dsh_session` cookie value already verified by the caller.
   * @param user - identity the Peer is tagged with.
   * @returns the Peer, or undefined when the connection seam is unavailable.
   */
  peerForSession(token: string, user: PeerUser): PeerScopeLike | undefined
  /**
   * Resolve a request to its Peer (provider body).
   * @param headers - request headers.
   * @returns the Peer for a live session, otherwise undefined.
   */
  authenticate(headers: HeaderSource | undefined): PeerScopeLike | undefined
  /**
   * Register the provider on the connection service.
   * @param connection - the loaded connection service.
   * @returns the disposer withdrawing the registration.
   */
  register(connection: ConnectionLike): () => void
  /** Dispose every cached Peer (plugin teardown). */
  disposeAll(): void
}

/**
 * Create the identity authority for one plugin fiber.
 * @param ctx - plugin context; the connection service is read lazily.
 * @param store - dsh-login session store.
 * @returns the identity authority.
 */
export function createWebIdentity(ctx: Context, store: SessionStore): WebIdentity {
  const peers = new Map<string, PeerScopeLike>()

  const connection = (): ConnectionLike | undefined => ctx.get('connection') as ConnectionLike | undefined

  function peerForSession(token: string, user: PeerUser): PeerScopeLike | undefined {
    const existing = peers.get(token)
    if (existing !== undefined) return existing
    const service = connection()
    if (typeof service?.createPeer !== 'function') return undefined
    if (peers.size >= PEER_CACHE_LIMIT) {
      const oldest = peers.keys().next()
      if (!oldest.done) {
        const evicted = peers.get(oldest.value)
        peers.delete(oldest.value)
        if (evicted !== undefined) void evicted.dispose().catch(() => {})
      }
    }
    const peer = service.createPeer({ principal: { kind: 'owner' } })
    tagPeer(peer, user)
    peers.set(token, peer)
    return peer
  }

  function authenticate(headers: HeaderSource | undefined): PeerScopeLike | undefined {
    const session = sessionFromHeaders(headers, store)
    if (session === undefined) return undefined
    return peerForSession(session.token, session.user)
  }

  function register(service: ConnectionLike): () => void {
    const authentication = service.authentication
    if (authentication === undefined) return () => {}
    const off = authentication.register({ authenticate: (request) => authenticate(request.headers) })
    return () => {
      void off().catch(() => {})
    }
  }

  function disposeAll(): void {
    const cached = [...peers.values()]
    peers.clear()
    for (const peer of cached) void peer.dispose().catch(() => {})
  }

  return { peerForSession, authenticate, register, disposeAll }
}
