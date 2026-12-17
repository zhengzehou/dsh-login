/**
 * 外部登录信息接口适配层（方案 A）。
 *
 * 只负责「凭证 → 身份」这一段：在服务端调用配置的 HTTP 接口，把响应归一化成
 * dsh-login 已经在用的 `{ username, isAdmin }`。成功之后仍然由 login-api 创建
 * 本地 SessionStore 会话并下发 dsh_session Cookie，因此网关、/api 桥墙、
 * dispatch guard、所有权隔离、能力注入等下游逻辑完全不用改。
 *
 * 未配置 authApiUrl 时登录流程仍走原来的 UserStore 本地校验，本模块不参与。
 */
import { createHash } from 'node:crypto'

/** 浏览器请求头的最小可读形状（node:http 的 IncomingHttpHeaders 可直接传入）。 */
export type HeaderSource = Readonly<Record<string, string | string[] | undefined>>

/** 可注入的 fetch 形状；测试传入桩实现，生产用 globalThis.fetch。 */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>

/**
 * 从浏览器请求头推导当前站点 origin，用于把相对接口路径（如
 * `/webapi/api/v1/dsh/auth/status`）解析成绝对 URL。
 *
 * 优先信任反向代理写入的 `x-forwarded-proto`，否则用调用方给出的协议；
 * Host 来自当前请求头，因此相对路径天然指向同一站点。
 */
export function originFromRequest(headers: HeaderSource, fallbackProtocol = 'http'): string {
  const hostValue = headers.host
  const host = typeof hostValue === 'string'
    ? hostValue
    : Array.isArray(hostValue) ? hostValue[0] : undefined
  const forwarded = headers['x-forwarded-proto']
  const rawProtocol = typeof forwarded === 'string'
    ? forwarded.split(',')[0].trim()
    : fallbackProtocol
  const protocol = rawProtocol === 'http' || rawProtocol === 'https' ? rawProtocol : fallbackProtocol
  return `${protocol}://${host ?? 'localhost'}`
}

/** 绝对 URL 原样使用；相对路径按给定 origin 解析。失败抛 ExternalAuthError。 */
export function resolveAuthUrl(raw: string, origin?: string): URL {
  try {
    return new URL(raw)
  } catch {
    // 相对路径走下面的 origin 解析；其他非法值直接失败。
  }
  if (raw.startsWith('/') && origin !== undefined) {
    try {
      return new URL(raw, origin)
    } catch {
      // fall through
    }
  }
  throw new ExternalAuthError('外部登录接口地址无效')
}

/**
 * Host 头是否为 loopback —— `localhost`、`127.x.x.x`、`::1`（可带端口、可带方括号）。
 *
 * 浏览器访问 `http://localhost:3080` 与部署后经域名访问是两个完全不同的外部
 * 系统地址：前者通常指向本机开发服务器（如 databuff 的 5173），后者指向同站
 * 反向代理路径。因此外部接口地址必须按请求 Host 区分，不能只在启动时定死。
 */
export function isLoopbackHostHeader(host: string | string[] | undefined): boolean {
  const raw = Array.isArray(host) ? host[0] : host
  if (typeof raw !== 'string' || raw.trim() === '') return false
  const bare = raw.trim().toLowerCase()
  let hostname: string
  if (bare.startsWith('[')) {
    const end = bare.indexOf(']')
    hostname = end === -1 ? bare.slice(1) : bare.slice(1, end)
  } else if ((bare.match(/:/g) ?? []).length > 1) {
    // 未加方括号的 IPv6 字面量（如 `::1`）：冒号不止一个，整串就是主机名。
    hostname = bare
  } else {
    hostname = bare.split(':')[0] ?? ''
  }
  if (hostname === 'localhost' || hostname === '::1' || hostname === '0:0:0:0:0:0:0:1') return true
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)
}

/**
 * 按当前请求选择外部接口配置：loopback 访问优先用 `localhost` 那份，其余用
 * `primary`。未配置的那份为 undefined，意味着该场景保持本地用户库校验。
 *
 * @param primary - 普通（域名 / 反代）场景的配置，来自 `authApiUrl`。
 * @param localhost - loopback 场景的配置，来自 `authApiLocalhostUrl`。
 * @param headers - 当前请求头（只读 host）。
 */
export function pickExternalForRequest(
  primary: ExternalAuthConfig | undefined,
  localhost: ExternalAuthConfig | undefined,
  headers: HeaderSource,
): ExternalAuthConfig | undefined {
  if (localhost !== undefined && isLoopbackHostHeader(headers.host)) return localhost
  return primary
}

/** 外部接口的完整调用配置，由 plugin config 组装。 */
export interface ExternalAuthConfig {
  /** 接口地址（含 scheme 的绝对 URL）。 */
  url: string
  /** GET 或 POST；POST 时凭证放 JSON body，GET 时放 query。 */
  method: string
  /** 非空时附加 `Authorization: Bearer <token>`。 */
  token: string
  /** 需要从浏览器请求透传到外部接口的首部名（如 authorization、cookie）。 */
  forwardHeaders: readonly string[]
  /** 请求超时（毫秒）。 */
  timeoutMs: number
  /** 用户名在响应 JSON 中的路径，支持点分隔（如 data.user.name）。 */
  userField: string
  /** 管理员标记在响应 JSON 中的路径；布尔值直接采用，其他值按 adminRoles 匹配。 */
  adminField: string
  /** 非布尔管理员标记的候选值（如 role='admin'）。 */
  adminRoles: readonly string[]
}

/** 归一化后的身份：直接喂给 SessionStore.create。 */
export interface ExternalIdentity {
  username: string
  isAdmin: boolean
  /**
   * 角色列表（插件 API 透传用）：优先采用外部响应里的 role / roles 与
   * adminField 的非布尔值（保持原始字符串，去重、限量）；响应未提供角色时
   * 按 isAdmin 派生为 ['admin'] 或 ['user']。
   */
  roles: string[]
}

/** 外部接口调用失败（网络、状态码、响应结构不合法）。 */
export class ExternalAuthError extends Error {
  readonly status: number | undefined
  /**
   * 接口是否**明确判定未登录**：HTTP 401/403，或 2xx 响应却取不到非空用户名。
   * 为 false 时属于接口不可达/异常（网络错误、超时、5xx、非法 JSON），
   * 调用方应走失败降级而非踢出会话语义。
   */
  readonly unauthenticated: boolean
  constructor(message: string, status?: number, unauthenticated = false) {
    super(message)
    this.name = 'ExternalAuthError'
    this.status = status
    this.unauthenticated = unauthenticated
  }
}

/** 该错误是否表示外部接口明确判定“未登录”。 */
export function isExternalUnauthenticated(error: unknown): boolean {
  return error instanceof ExternalAuthError && error.unauthenticated
}

const USERNAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/

/**
 * 把外部账号名收敛成 dsh-login 内部安全标识。
 *
 * 所有权索引、工作区沙箱与用户列表都把 username 当键/路径段使用，外部系统的
 * 邮箱、中文名、带点账号不能原样进来。合法值原样保留；其他值做字符替换并附
 * 加 8 位 sha256 后缀，既可读又避免不同原始名折叠成同一个键。最长 32 字符。
 */
export function normalizeExternalUsername(raw: string): string {
  const value = raw.trim()
  if (USERNAME_PATTERN.test(value)) return value
  const digest = createHash('sha256').update(value).digest('hex').slice(0, 8)
  const stem = value
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 23)
  return `${stem === '' ? 'u' : stem}_${digest}`
}

/** 按点分隔路径读取 JSON 字段；任一层不是对象即返回 undefined。 */
export function readField(payload: unknown, path: string): unknown {
  if (path === '') return payload
  let current: unknown = payload
  for (const key of path.split('.')) {
    if (current === null || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[key]
  }
  return current
}

function matchesRole(value: unknown, roles: readonly string[]): boolean {
  if (typeof value === 'string' || typeof value === 'number') {
    const text = String(value).toLowerCase()
    return roles.some(role => role.toLowerCase() === text)
  }
  if (Array.isArray(value)) return value.some(item => matchesRole(item, roles))
  return false
}

/**
 * 从接口响应判定管理员。布尔字段直接采用；字符串/数组按 adminRoles 匹配；
 * 配置字段缺失时退回到常见的 role / roles 字段。
 */
export function isAdminFromPayload(payload: unknown, config: ExternalAuthConfig): boolean {
  const direct = readField(payload, config.adminField)
  if (typeof direct === 'boolean') return direct
  if (direct !== undefined && direct !== null) {
    if (typeof direct === 'string' || typeof direct === 'number' || Array.isArray(direct)) {
      return matchesRole(direct, config.adminRoles)
    }
  }
  return matchesRole(readField(payload, 'role'), config.adminRoles)
    || matchesRole(readField(payload, 'roles'), config.adminRoles)
}

/** 角色透传的数量与长度上限，避免外部响应夹带超长/超多角色值。 */
const MAX_ROLES = 32
const MAX_ROLE_LENGTH = 64

function pushRole(target: string[], value: string | number): void {
  if (target.length >= MAX_ROLES) return
  const text = String(value).trim()
  if (text === '' || text.length > MAX_ROLE_LENGTH) return
  if (!target.includes(text)) target.push(text)
}

function collectRoles(target: string[], value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      if (target.length >= MAX_ROLES) break
      if (typeof item === 'string' || typeof item === 'number') pushRole(target, item)
    }
    return
  }
  if (typeof value === 'string' || typeof value === 'number') pushRole(target, value)
}

/**
 * 从接口响应读取角色列表：透传 adminField（非布尔时）以及常见的
 * role / roles 字段，按出现顺序去重；未提供时返回空数组。
 */
export function rolesFromPayload(payload: unknown, config: ExternalAuthConfig): string[] {
  const roles: string[] = []
  const direct = readField(payload, config.adminField)
  if (typeof direct !== 'boolean') collectRoles(roles, direct)
  collectRoles(roles, readField(payload, 'role'))
  collectRoles(roles, readField(payload, 'roles'))
  return roles
}

/** 从接口响应中读出归一化的身份；未登录即抛带 unauthenticated 标记的错误。 */
function identityFromPayload(payload: unknown, config: ExternalAuthConfig): ExternalIdentity {
  const rawUsername = readField(payload, config.userField)
  if (typeof rawUsername !== 'string' || rawUsername.trim() === '') {
    throw new ExternalAuthError('外部登录接口未返回用户名', 401, true)
  }
  const isAdmin = isAdminFromPayload(payload, config)
  const roles = rolesFromPayload(payload, config)
  if (roles.length === 0) roles.push(isAdmin ? 'admin' : 'user')
  return {
    username: normalizeExternalUsername(rawUsername),
    isAdmin,
    roles,
  }
}

/** 发起外部请求并把 2xx JSON 响应归一化为身份。 */
async function requestIdentity(
  url: URL,
  init: RequestInit,
  fetchImpl: FetchLike,
  config: ExternalAuthConfig,
): Promise<ExternalIdentity> {
  let response: Response
  try {
    response = await fetchImpl(url.toString(), init)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new ExternalAuthError(`外部登录接口不可达: ${message}`)
  }
  if (!response.ok) {
    // 401/403 是外部系统明确拒绝（未登录/无权限）；5xx 等算接口异常，不踢会话。
    const unauthenticated = response.status === 401 || response.status === 403
    throw new ExternalAuthError(`外部登录接口返回 ${String(response.status)}`, response.status, unauthenticated)
  }
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new ExternalAuthError('外部登录接口未返回合法 JSON')
  }
  return identityFromPayload(payload, config)
}

/**
 * 调用外部接口获取登录信息。任何失败都抛 ExternalAuthError，调用方据此回
 * 401 + redirectUrl（或按配置跳到指定登录页），绝不降级成本地密码校验。
 *
 * @param credentials - 登录表单提交的账号密码。
 * @param headers - 浏览器请求头，用于按配置透传 SSO token / Cookie。
 * @param config - 接口调用配置。
 * @param fetchImpl - 可注入的 fetch 实现，默认使用运行时全局 fetch。
 * @param origin - 相对接口路径的解析基准（如 `http://host:port`）。
 */
export async function fetchExternalIdentity(
  credentials: { username: string; password: string },
  headers: HeaderSource,
  config: ExternalAuthConfig,
  fetchImpl: FetchLike = globalThis.fetch,
  origin?: string,
): Promise<ExternalIdentity> {
  const method = config.method.toUpperCase() === 'GET' ? 'GET' : 'POST'
  const url = resolveAuthUrl(config.url, origin)
  if (method === 'GET') {
    url.searchParams.set('username', credentials.username)
    url.searchParams.set('password', credentials.password)
  }

  const requestHeaders: Record<string, string> = { accept: 'application/json' }
  if (method === 'POST') requestHeaders['content-type'] = 'application/json'
  if (config.token !== '') requestHeaders.authorization = `Bearer ${config.token}`
  for (const name of config.forwardHeaders) {
    // 已由本模块设置的头（accept / content-type / authorization）优先，
    // 浏览器同名头不得覆盖服务端配置的 token，避免鉴权被外部输入干扰。
    if (Object.keys(requestHeaders).some(key => key.toLowerCase() === name.toLowerCase())) continue
    const value = headers[name.toLowerCase()]
    if (typeof value === 'string') requestHeaders[name] = value
    else if (Array.isArray(value)) requestHeaders[name] = value.join(', ')
  }

  const init: RequestInit = {
    method,
    headers: requestHeaders,
    signal: AbortSignal.timeout(Math.max(1, config.timeoutMs)),
  }
  if (method === 'POST') init.body = JSON.stringify({ username: credentials.username, password: credentials.password })

  return requestIdentity(url, init, fetchImpl, config)
}

/**
 * Cookie 模式（嵌入场景）：不带账号密码，仅把浏览器 Cookie 透传给外部校验
 * 接口，由对方判断当前访客是否已登录并返回身份。任何失败都抛
 * ExternalAuthError，网关据此跳到指定登录页，绝不签发本地会话。
 *
 * `cookie` 头总是透传；`forwardHeaders` 里的额外头仍按配置透传。服务端配置
 * 的 accept / content-type / authorization 优先，浏览器同名头不能覆盖它。
 *
 * @param headers - 浏览器请求头（node:http 的 IncomingHttpHeaders 可直接传入）。
 * @param config - 接口调用配置；`method` 为 Cookie 模式的校验方法（GET/POST）。
 * @param fetchImpl - 可注入的 fetch 实现，默认使用运行时全局 fetch。
 * @param origin - 相对接口路径的解析基准（如 `http://host:port`）。
 */
export async function fetchExternalSession(
  headers: HeaderSource,
  config: ExternalAuthConfig,
  fetchImpl: FetchLike = globalThis.fetch,
  origin?: string,
): Promise<ExternalIdentity> {
  const method = config.method.toUpperCase() === 'POST' ? 'POST' : 'GET'
  const url = resolveAuthUrl(config.url, origin)

  const requestHeaders: Record<string, string> = { accept: 'application/json' }
  if (method === 'POST') requestHeaders['content-type'] = 'application/json'
  if (config.token !== '') requestHeaders.authorization = `Bearer ${config.token}`
  for (const name of ['cookie', ...config.forwardHeaders]) {
    if (Object.keys(requestHeaders).some(key => key.toLowerCase() === name.toLowerCase())) continue
    const value = headers[name.toLowerCase()]
    if (typeof value === 'string') requestHeaders[name] = value
    else if (Array.isArray(value)) requestHeaders[name] = value.join(', ')
  }

  const init: RequestInit = {
    method,
    headers: requestHeaders,
    signal: AbortSignal.timeout(Math.max(1, config.timeoutMs)),
  }
  if (method === 'POST') init.body = '{}'

  return requestIdentity(url, init, fetchImpl, config)
}
