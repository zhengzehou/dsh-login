import z from '@deepseek-ai/schemastery'

/** Plugin configuration for the dsh-login authentication gateway. */
export interface Config {
  /** Credential reference name for the password (e.g. 'DSH_LOGIN_PASSWORD'). */
  password: string
  /** Absolute path to index.html in the frontend dist directory. When empty,
   * resolved automatically from @deepseek-ai/dsh-web-frontend's exports. */
  distIndex: string
  /** Directory for dsh-login-owned data files (ownership index). When empty,
   * resolved to `<dshHome>/.dsh-login` at apply time. */
  dataDir: string
  /** Session lifetime in seconds (default: 604800 = 7 days). */
  sessionTtl: number
  /** Whether the gateway is active (default: true). When false, the plugin
   * registers no routes and the usual frontend fallback serves as usual. */
  enabled: boolean
  /** Whether dsh-login takes over the `webRuntime` service and the fallback
   * seat from the dsh-web-app `web-runtime` row (default: true). The shipped
   * cordis.patch.yml disables that row; enabling this without disabling it
   * makes the second fallback registration fail the boot. */
  takeOverWebRuntime: boolean
  /** Explicit trusted authorities (from --trusted-host), appended after the
   * LAN literals, exactly like dsh-web-app's resolveLanTrust. */
  trustedHosts: string[]
  /** Automatically learn the Host of any successful login and trust it for
   * the /api fence (persisted under <dataDir>/trusted-hosts.json). Default
   * true; set false to keep only loopback + trustedHosts (+ the LAN literals
   * when takeOverWebRuntime is on). */
  autoTrustHosts: boolean
  /** Provision a per-user default workspace for non-admin users on their
   * first /api access, so they get a usable workspace without the privileged
   * host.pickDirectory dialog. Enabled by default; an admin can toggle it at
   * runtime from the 设置-用户管理 panel (persisted separately, see
   * src/workspace-setting.ts). Each user's sandbox lives under
   * workspaceRoot/<username>; a blank starter session is seeded there so the
   * workspace is immediately visible in workspace.list (which only shows
   * workspaces holding that user's sessions). On every page refresh the plugin
   * rechecks the directory and registration, recreating them when deleted. */
  defaultWorkspace: boolean
  /** Filesystem root that holds each user's default-workspace sandbox. Empty
   * resolves to `<dshHome>/workspaces`. Only used when defaultWorkspace is on. */
  workspaceRoot: string
  /**
   * Compatibility with `@linxin666/dsh-remote-web-ui` (default true). When on,
   * dsh-login writes that plugin's settings to `{ enabled: true,
   * requirePairingForLan: false }` (live + persisted, merged — so its host
   * routes mount while the device-pairing gate stays off). Non-loopback
   * desktop traffic — e.g. a public FRP host — then rides the ordinary /api
   * channel dsh-login gates by the dsh_session cookie instead of remote-web-ui's
   * pairing gate (which otherwise 401s a model-dialog / history request).
   * No-op when remote-web-ui is not installed or not in the composition.
   * An admin can toggle it live from 设置-用户管理.
   */
  remoteWebUiCompat: boolean
  /** Public base URL of a tunnel / FRP host in front of this server (e.g.
   * `http://your.host:13080`), written into remote-web-ui's `publicBaseUrl`
   * so its `/api/pair/*` fence trusts that ordinary-user origin. Only applied
   * when remoteWebUiCompat is on; empty disables it. No-op when remote-web-ui
   * is not installed. */
  remoteWebUiPublicBaseUrl: string
  /**
   * Quietly deny methods an ordinary user may not call (default true). When
   * on, the /api bridge wall answers a denied POST with a wire-correct
   * `server-response` envelope carrying `{ ok: false, code: 'forbidden' }`
   * (HTTP 200) — it consumes the request body to echo the caller's rpcId, so
   * the browser surfaces an ordinary denied-RPC error instead of a
   * transport-failure splash. When off, the denial is a plain 403. This never
   * loosens authorization — only the shape of the denial.
   */
  quietDenials: boolean
  /**
   * Enforce the dsh-login session on the shared `/api` bridge (default true).
   * DSH ≥ 0.1.6-alpha.2 fires the `connection/request` waterfall on the native
   * connection row's `/api` route (option A: upstream owns the carrier); when
   * this is on, dsh-login listens on it and answers 401 unless the request
   * carries a valid dsh-login session cookie — so a logout (or expiry)
   * actually revokes /api access even though the browser keeps the
   * process-wide connection browser-auth cookie, and the per-user boundary no
   * longer rides that shared cookie. On DSH < 0.1.6-alpha.2 the event never
   * fires, so this silently degrades to the 0.2.1 behavior. The native
   * Host/Origin + browser-auth fence still runs first (upstream order), and
   * plugin-exact routes (dsh-login's /api/auth/*, remote-web-ui's
   * /api/pair/*) never reach the bridge. Turn off only for deployments that
   * serve the bridge to clients that cannot carry the dsh_session cookie
   * (e.g. remote-web-ui's paired-device proxy re-issues requests server-side
   * without it — pairing is by design a full-control credential outside the
   * dsh-login user model).
   */
  apiBridgeAuth: boolean
  /**
   * Whole-UI per-role gating (default true). When on, the gateway filters the
   * served index's `window.__DSH_BOOT__` boot graph for ordinary (non-admin)
   * users so admin-only client bundles never activate in their shell — the
   * page mounts exactly the roster a user is allowed to see (see
   * src/ui-gate.ts; the deny-list is capabilities.ADMIN_ONLY_UI_PLUGINS).
   * Presentation only: the /api allow-list and the remote isolation guard
   * remain the security boundary, and a dev-mode rebuild (pnpm run dev:web)
   * still re-syncs the full roster via HMR. When off, every authenticated
   * user gets the complete boot graph as before.
   */
  uiRoleGate: boolean
  /**
   * 外部登录信息接口地址（方案 A）。默认指向同站的
   * `/webapi/api/v1/dsh/auth/status`；相对路径按当前请求 Host/协议解析。
   * 显式设为空串时保留原有 UserStore 本地密码校验。非空时 /api/auth/login
   * 改为服务端调用该接口获取身份，失败返回 401（带 redirectUrl 时前端跳转）
   * 而不是发会话 Cookie。接口只由服务端调用，凭据与 token 不下发浏览器。
   */
  authApiUrl: string
  /**
   * 本地用户直接登录开关（默认 false）。false 时按 `authApiUrl`（默认
   * `/webapi/api/v1/dsh/auth/status`）走外部登录验证；true 时完全跳过外部
   * 接口，直接使用内置本地用户库校验用户名/密码并签发本地会话，未登录
   * 请求跳内置 `/login`（忽略 `loginRedirectUrl`）。
   */
  localAuth: boolean
  /**
   * Loopback 场景（浏览器用 localhost / 127.x / ::1 打开 DSH）专用的接口地址。
   * 非空时，Host 为 loopback 的请求改用它；留空则 loopback 也走 `authApiUrl`。
   * 典型用法：`http://localhost:5173/webapi/api/v1/dsh/auth/status` —— 本机开发
   * 时外部系统在另一个端口，相对路径会打到 DSH 自己而不是外部系统。
   */
  authApiLocalhostUrl: string
  /** 调用外部接口的 HTTP 方法：POST（默认，凭证在 JSON body）或 GET（凭证在 query）。 */
  authApiMethod: string
  /** 非空时附加 `Authorization: Bearer <token>` 请求头。 */
  authApiToken: string
  /** 需要从浏览器透传到外部接口的请求头名，如 ['authorization', 'cookie']。 */
  authApiForwardHeaders: string[]
  /** 外部接口调用超时（毫秒，默认 5000）。 */
  authApiTimeoutMs: number
  /** 响应中用户名字段路径，支持点分隔（默认 'username'）。 */
  authApiUserField: string
  /** 响应中管理员标记字段路径（默认 'isAdmin'）；非布尔值按 authApiAdminRoles 匹配。 */
  authApiAdminField: string
  /** 管理员角色候选值（默认 ['admin']）。 */
  authApiAdminRoles: string[]
  /**
   * 未登录/外部校验失败时跳转的登录页地址。默认指向外部系统登录页
   * `http://localhost:5173/databuff/`；显式设为空串时沿用内置的 '/login'。
   */
  loginRedirectUrl: string
  /**
   * Cookie 模式（嵌入场景）：不走登录表单。无本地会话时由网关把浏览器 Cookie
   * 透传给 authApiUrl 校验，成功即签发本地 dsh_session 并放行，失败跳
   * loginRedirectUrl。默认开启；显式设为 false 时回到登录表单校验流程。
   */
  authApiCookieMode: boolean
  /** Cookie 模式下校验接口的 HTTP 方法（GET 默认，凭证只在 Cookie 中）。 */
  authApiCheckMethod: string
  /**
   * 页面级实时角色校验（默认开启）。已有本地会话时，每次渲染 index 页面仍调用
   * 外部接口刷新 isAdmin；角色变化时换发会话 token 让 peer 身份缓存失效。
   * 关闭后退回"仅无会话时校验一次"的缓存语义。
   */
  authApiRealtimeCheck: boolean
  /**
   * 实时校验失败时的降级策略（默认 true）。true=一律按普通用户（isAdmin=false），
   * false=沿用会话里已缓存的角色。接口不可达时 true 更安全。
   */
  authApiFailClosed: boolean
  /**
   * DSH 在反向代理下的挂载前缀，如 `/dsh`（默认空串=站点根路径）。
   * 非空时插件会把它作为全局变量注入页面（window.__DSH_LOGIN_BASE__），
   * 客户端所有 /api 请求与登录跳转都自动加上该前缀，避免部署在子路径时
   * 请求打到代理根而拿不到插件路由。值必须以 / 开头，末尾斜杠会被去掉。
   */
  webBasePath: string
}

export const Config: z<Config> = z.object({
  password: z.string().required(),
  distIndex: z.string().default(''),
  dataDir: z.string().default(''),
  sessionTtl: z.natural().default(604800),
  enabled: z.boolean().default(true),
  takeOverWebRuntime: z.boolean().default(true),
  trustedHosts: z.array(String).default([]),
  autoTrustHosts: z.boolean().default(true),
  defaultWorkspace: z.boolean().default(true),
  workspaceRoot: z.string().default(''),
  remoteWebUiCompat: z.boolean().default(true),
  remoteWebUiPublicBaseUrl: z.string().default(''),
  quietDenials: z.boolean().default(true),
  apiBridgeAuth: z.boolean().default(true),
  uiRoleGate: z.boolean().default(true),
  authApiUrl: z.string().default('/webapi/api/v1/dsh/auth/status'),
  localAuth: z.boolean().default(false),
  authApiLocalhostUrl: z.string().default(''),
  authApiMethod: z.string().default('POST'),
  authApiToken: z.string().default(''),
  authApiForwardHeaders: z.array(String).default([]),
  authApiTimeoutMs: z.natural().default(5000),
  authApiUserField: z.string().default('username'),
  authApiAdminField: z.string().default('isAdmin'),
  authApiAdminRoles: z.array(String).default(['admin']),
  loginRedirectUrl: z.string().default(''),
  authApiCookieMode: z.boolean().default(true),
  authApiCheckMethod: z.string().default('GET'),
  authApiRealtimeCheck: z.boolean().default(true),
  authApiFailClosed: z.boolean().default(true),
  webBasePath: z.string().default(''),
})
