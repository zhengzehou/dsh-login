/**
 * LAN access switch — move the DSH webserver off loopback without hand-editing
 * the profile patch.
 *
 * DSH ≥ 0.2.1-alpha.2 binds a *concrete* IP literal only: the webserver schema
 * rejects wildcard (`0.0.0.0` / `::`) binds, because "binding every interface
 * would expose remote code execution to the network". That is why the stock
 * profile listens on `127.0.0.1` and a phone / another LAN machine cannot open
 * the GUI. dsh-login adds the login wall, so exposing the port is meaningful —
 * but the harness still refuses the wildcard literal.
 *
 * The switch therefore picks the harness-legal address:
 *   - `0.0.0.0` when the running webserver schema still accepts a wildcard
 *     (older harness versions), exactly as the deployment snippet asks;
 *   - otherwise the machine's LAN IPv4 literal (what DSH ≥ 0.2.1-alpha.2
 *     requires for network access).
 *
 * Persistence goes through the native `configEditor` service: it rewrites the
 * `webserver` row in `<profile>/cordis.patch.yml` (creating the file when it is
 * absent), under the profile file lock, and hot-reconciles the Loader — the
 * server rebinds without a full DSH restart. A harness without `configEditor`
 * gets a 501 from the admin route with the exact YAML to paste.
 */
import { networkInterfaces } from 'node:os'
import type { LoopbackRelayLike } from './loopback-relay.ts'

/** The webserver schema's all-interfaces literal. */
export const WILDCARD_HOST = '0.0.0.0'

/** The stock loopback literal. */
export const LOOPBACK_HOST = '127.0.0.1'

/** Minimal webserver surface this module reads. */
export interface WebServerLike {
  readonly host?: string
  readonly port?: number
}

/** Minimal Loader entry surface (cordis-plugin-loader `Entry`). */
export interface ConfigEditorEntryLike {
  readonly options: {
    readonly id: string
    readonly name?: string
    readonly config?: Record<string, unknown>
  }
  readonly fiber?: unknown
}

/** Minimal `configEditor` service surface (dsh-config-editor). */
export interface ConfigEditorLike {
  readonly documentPath?: string
  entries(): ConfigEditorEntryLike[]
  edit(
    entry: ConfigEditorEntryLike,
    change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void>
}

/** Dependencies resolved lazily at request time (services may load after us). */
export interface LanAccessDeps {
  getWebServer(): WebServerLike | undefined
  getEditor(): ConfigEditorLike | undefined
  /** Active profile patch path, for the manual-instructions fallback. */
  getPatchPath(): string
  /** Host log sink for a failed background apply. */
  warn(message: string, error?: unknown): void
  /** LAN address resolver; injectable for tests (defaults to the OS interfaces). */
  detectLanHost?(): string | undefined
  /** Loopback relay that keeps 127.0.0.1 reachable while LAN-bound. */
  relay?: LoopbackRelayLike
}

/** Answer shape of GET /api/auth/admin/settings/lan-access. */
export interface LanAccessState {
  /** Whether the live listener is reachable from outside this machine. */
  enabled: boolean
  /** The address the server is bound to right now. */
  boundHost: string
  /** Live listen port (null before a bind). */
  port: number | null
  /** Whether the harness accepts a wildcard (`0.0.0.0`) bind. */
  wildcard: boolean
  /** Address a flip to `enabled` would write (wildcard first, else LAN IPv4). */
  host: string | null
  /** Detected LAN IPv4 literal, when the machine has one. */
  lanHost: string | null
  /** Whether the native configEditor is available for a hot rewrite. */
  hotApply: boolean
  /** Active profile patch file (`~/.dsh/profiles/<name>/cordis.patch.yml`). */
  patchPath: string
  /** Whether the plugin's 127.0.0.1 relay is listening right now. */
  loopbackRelay: boolean
  /** A working 127.0.0.1 URL, or null when loopback is unreachable. */
  loopbackUrl: string | null
  /** Whether a relay controller exists to keep 127.0.0.1 alive while LAN-bound. */
  relayAvailable: boolean
}

/** Which rule produced the applied address. */
export type LanAccessMode = 'wildcard' | 'lan-ip' | 'loopback'

/** Result of a successful flip. */
export interface LanAccessResult {
  host: string
  mode: LanAccessMode
}

/** Raised when the harness has no `configEditor`, so the route can answer 501. */
export class LanAccessUnsupportedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LanAccessUnsupportedError'
  }
}

/**
 * Whether a bind address is loopback-only (unreachable from the network).
 * Mirrors the harness's own loopback notion: 127/8, `::1`, the IPv4-mapped
 * forms, and the `localhost` spelling.
 */
export function isLoopbackBind(host: string | undefined): boolean {
  if (host === undefined || host === '') return true
  const value = host.trim().toLowerCase()
  if (value === 'localhost' || value === '::1' || value === '[::1]') return true
  if (value.startsWith('127.')) return true
  if (value.startsWith('::ffff:127.')) return true
  return false
}

/** Virtual-adapter name hint; ranked below physical NICs when both exist. */
const VIRTUAL_INTERFACE = /vEthernet|VMware|VirtualBox|Hyper-V|Loopback|docker|br-|veth|utun|Tailscale|ZeroTier|WSL/i

/** Rank one candidate; lower is better. */
function lanScore(candidate: { name: string; address: string }): number {
  let score = VIRTUAL_INTERFACE.test(candidate.name) ? 100 : 0
  if (/^192\.168\./.test(candidate.address)) return score
  if (/^10\./.test(candidate.address)) return score + 1
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(candidate.address)) return score + 2
  return score + 3
}

/**
 * Pick the most plausible LAN IPv4 from interface candidates: private ranges
 * first (192.168/16, 10/8, 172.16/12), physical NICs ahead of virtual adapters,
 * link-local (169.254/16) ignored.
 */
export function rankLanAddress(candidates: readonly { name: string; address: string }[]): string | undefined {
  const usable = candidates.filter(candidate => candidate.address !== '' && !candidate.address.startsWith('169.254.'))
  if (usable.length === 0) return undefined
  const ranked = [...usable].sort((a, b) => lanScore(a) - lanScore(b))
  return ranked[0]?.address
}

/** Detect this machine's primary LAN IPv4 literal, when it has one. */
export function detectLanAddress(): string | undefined {
  const candidates: Array<{ name: string; address: string }> = []
  for (const [name, interfaces] of Object.entries(networkInterfaces())) {
    for (const iface of interfaces ?? []) {
      if (iface.family !== 'IPv4' || iface.internal) continue
      candidates.push({ name, address: iface.address })
    }
  }
  return rankLanAddress(candidates)
}

/**
 * Probe the live webserver schema for wildcard-bind support. The class keeps
 * its `Config` schema as a static, so the running service tells us exactly
 * which rule this harness enforces — no version table to maintain. A schema
 * that throws (0.2.1-alpha.2+) means the wildcard literal would abort the boot
 * and must not be written.
 */
export function supportsWildcardBind(webServer: unknown): boolean {
  const schema = (webServer as { constructor?: { Config?: unknown } } | undefined)?.constructor?.Config
  if (typeof schema !== 'function') return false
  try {
    ;(schema as (config: Record<string, unknown>) => unknown)({ host: WILDCARD_HOST, port: 1 })
    return true
  } catch {
    return false
  }
}

/** Whether a config value is a raw `!!js` expression kept by the Loader. */
function isJsExpression(value: unknown): boolean {
  return value !== null && typeof value === 'object' && typeof (value as { __jsExpr?: unknown }).__jsExpr === 'string'
}

/** Bracket an IPv6 literal for use in a URL; plain IPv4 / hostnames pass through. */
function hostForUrl(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

/**
 * The loopback URL that works right now, if any: the bound literal itself for
 * a loopback bind, 127.0.0.1 (/ ::1) under a wildcard, and 127.0.0.1 while the
 * relay is up on a concrete LAN bind. Null means the server is LAN-only.
 */
export function reachableLoopbackUrl(boundHost: string, port: number | null, relayActive: boolean): string | null {
  if (port === null) return null
  const host = boundHost.trim().toLowerCase()
  if (isLoopbackBind(host)) return `http://${hostForUrl(boundHost)}:${String(port)}`
  if (host === '0.0.0.0') return `http://${LOOPBACK_HOST}:${String(port)}`
  if (host === '::' || host === '[::]') return `http://[::1]:${String(port)}`
  if (relayActive) return `http://${LOOPBACK_HOST}:${String(port)}`
  return null
}

/** Read the switch state from the live services. */
export function readLanAccessState(deps: LanAccessDeps): LanAccessState {
  const webServer = deps.getWebServer()
  const boundHost = typeof webServer?.host === 'string' && webServer.host !== '' ? webServer.host : LOOPBACK_HOST
  const port = typeof webServer?.port === 'number' ? webServer.port : null
  const wildcard = supportsWildcardBind(webServer)
  const lanHost = (deps.detectLanHost ?? detectLanAddress)() ?? null
  const relayActive = deps.relay?.status().active === true
  return {
    enabled: !isLoopbackBind(boundHost),
    boundHost,
    port,
    wildcard,
    host: wildcard ? WILDCARD_HOST : lanHost,
    lanHost,
    hotApply: deps.getEditor() !== undefined,
    patchPath: deps.getPatchPath(),
    loopbackRelay: relayActive,
    loopbackUrl: reachableLoopbackUrl(boundHost, port, relayActive),
    relayAvailable: deps.relay !== undefined,
  }
}

/**
 * Rewrite the `webserver` row's `host` in the active profile patch.
 *
 * `next` is the full raw config (the Loader keeps `!!js` expressions as
 * `{ __jsExpr }`), so the row's port/tls/compression companions survive the
 * whole-config replacement a patch performs. Disabling writes the inherited
 * host back; when it matches the layer below, the config editor drops the
 * override entirely and the bundle default (`ctx.webStartup.host ?? loopback`)
 * applies again.
 */
export async function setLanAccess(deps: LanAccessDeps, enabled: boolean): Promise<LanAccessResult> {
  const editor = deps.getEditor()
  if (editor === undefined) {
    throw new LanAccessUnsupportedError('dsh-login: 当前 DSH 没有 configEditor 服务，无法在线改写绑定地址')
  }
  const entry = editor.entries().find(row => row.options.id === 'webserver')
  if (entry === undefined) throw new Error('dsh-login: 组合中找不到 webserver 配置行，无法修改绑定地址')

  let target = LOOPBACK_HOST
  let mode: LanAccessMode = 'loopback'
  if (enabled) {
    if (supportsWildcardBind(deps.getWebServer())) {
      target = WILDCARD_HOST
      mode = 'wildcard'
    } else {
      const lan = (deps.detectLanHost ?? detectLanAddress)()
      if (lan === undefined) throw new Error('dsh-login: 未检测到局域网 IPv4 地址，无法开放局域网访问')
      target = lan
      mode = 'lan-ip'
    }
  }

  let applied = target
  // 关闭时先把回环转发停掉并释放 127.0.0.1:<port>，否则 webserver 重新绑回
  // 回环会 EADDRINUSE；pause 也会挡住定期同步在切换窗口里把它又拉起。编辑
  // 失败回滚到 LAN 绑定时，resume 会按真实绑定重新拉起转发。
  const relay = deps.relay
  if (!enabled && relay !== undefined) await relay.pause()
  try {
    await editor.edit(entry, (current, inherited) => {
      const next = { ...current }
      if (enabled) {
        next.host = target
        return next
      }
      const fallback = inherited.host
      // Preserve the layer's expression (CLI `--host` aware) when present.
      next.host = typeof fallback === 'string' || isJsExpression(fallback) ? fallback : LOOPBACK_HOST
      applied = typeof fallback === 'string' ? fallback : LOOPBACK_HOST
      return next
    })
  } finally {
    if (!enabled && relay !== undefined) relay.resume()
  }
  // 开启后 webserver 已改绑局域网 IP：立刻在 127.0.0.1 上拉起回环转发，
  // 两个地址同时可用（遇到瞬时端口占用内部还会重试）。
  if (enabled && relay !== undefined) await relay.sync()
  return { host: applied, mode }
}

/**
 * The YAML snippet a harness without `configEditor` needs — the exact shape
 * this module writes through the editor, for the admin to paste into the
 * profile patch and restart.
 */
export function lanAccessPatchYaml(host: string): string {
  return [
    '# dsh-login: 开放局域网访问（host 改为对外地址后重启 DSH 生效）',
    '- id: webserver',
    '  config:',
    `    host: '${host}'`,
    '    port: !!js ctx.webStartup.port ?? 3080',
    '    tls: !!js ctx.webStartup.tls',
    '    compression: gzip',
    '    compressionLevel: 1',
    '    compressionThresholdBytes: 1024',
  ].join('\n')
}
