/**
 * Loopback relay — keeps `127.0.0.1:<port>` reachable while the DSH webserver
 * is bound to a concrete LAN address.
 *
 * DSH ≥ 0.2.1-alpha.2 refuses wildcard binds and listens on exactly one
 * concrete address, so enabling LAN access moves the listener off loopback
 * and local browsers lose `http://127.0.0.1:<port>`. This relay is a plain
 * TCP forwarder bound to 127.0.0.1 on the *same port*: every connection is
 * piped verbatim to the webserver's LAN address, so HTTP, WebSocket upgrades
 * and TLS pass through untouched. The Host header stays `127.0.0.1:<port>`,
 * which the `/api` trust fence already accepts as loopback.
 *
 * The relay only listens while the webserver is bound to a non-loopback
 * concrete address (see {@link isRelayableBind}). While switching the bind
 * back to loopback the admin route pauses the relay first: the webserver
 * rebinding onto 127.0.0.1:<port> would otherwise fail with EADDRINUSE.
 */
import { createServer, connect, isIP, type Server, type Socket } from 'node:net'

/** The loopback literal the relay listens on. */
export const LOOPBACK_RELAY_HOST = '127.0.0.1'

/** Listen retries after EADDRINUSE (transient race during a rebind). */
const LISTEN_RETRY_ATTEMPTS = 12

/**
 * Whether a webserver bind address needs the relay for loopback access: a
 * concrete non-loopback IPv4/IPv6 literal. Loopback binds need nothing and
 * wildcard binds already cover 127.0.0.1 (and `::` covers `::1`).
 */
export function isRelayableBind(host: string | undefined): boolean {
  if (host === undefined) return false
  let value = host.trim().toLowerCase()
  if (value === '' || value === 'localhost') return false
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1)
  const zoneAt = value.indexOf('%')
  const bare = zoneAt === -1 ? value : value.slice(0, zoneAt)
  if (bare === '0.0.0.0' || bare === '::') return false
  if (bare === '::1') return false
  if (bare.startsWith('127.') || bare.startsWith('::ffff:127.')) return false
  return isIP(bare) !== 0
}

/** Upstream webserver bind the relay forwards to. */
export interface LoopbackRelayTarget {
  host: string
  port: number
}

/** Dependencies injected by the host wiring (and by tests). */
export interface LoopbackRelayDeps {
  /** Live webserver bind, or undefined while it has not bound a port yet. */
  readTarget(): LoopbackRelayTarget | undefined
  /** Host log sink for listen/connect failures. */
  warn(message: string, error?: unknown): void
  /** Listen address; defaults to 127.0.0.1 (tests point it elsewhere). */
  listenHost?: string
  /** Which binds need the relay; defaults to {@link isRelayableBind}. */
  needsRelay?: (host: string) => boolean
  /** Delay between EADDRINUSE retries in ms. */
  retryDelayMs?: number
}

/** Snapshot reported to the admin settings state. */
export interface LoopbackRelayStatus {
  active: boolean
  listenHost: string
  listenPort: number | null
  targetHost: string | null
  targetPort: number | null
  error: string | null
}

/** Minimal relay surface the LAN access switch drives. */
export interface LoopbackRelayLike {
  /** Align the listener with the live webserver bind (idempotent, never rejects). */
  sync(): Promise<void>
  /** Close the listener and ignore syncs until {@link resume}; for bind switches. */
  pause(): Promise<void>
  /** Re-enable syncs and align immediately. */
  resume(): void
  /** Close for good (plugin teardown). */
  shutdown(): Promise<void>
  status(): LoopbackRelayStatus
}

/** Single 127.0.0.1 → LAN-IP TCP forwarder for the live webserver port. */
export class LoopbackRelay implements LoopbackRelayLike {
  private readonly listenHost: string
  private readonly needsRelay: (host: string) => boolean
  private readonly retryDelayMs: number

  private server: Server | undefined
  private listenPort: number | undefined
  private readonly sockets = new Set<Socket>()
  private target: LoopbackRelayTarget | undefined
  private error: string | null = null
  private lastWarnKey = ''
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private retryLeft = LISTEN_RETRY_ATTEMPTS
  private paused = false
  private disposed = false
  /** Serialized reconcile queue; `queued` marks one not-yet-started run. */
  private queue: Promise<void> = Promise.resolve()
  private queued = false

  constructor(private readonly deps: LoopbackRelayDeps) {
    this.listenHost = deps.listenHost ?? LOOPBACK_RELAY_HOST
    this.needsRelay = deps.needsRelay ?? isRelayableBind
    this.retryDelayMs = deps.retryDelayMs ?? 150
  }

  status(): LoopbackRelayStatus {
    return {
      active: this.server !== undefined,
      listenHost: this.listenHost,
      listenPort: this.listenPort ?? null,
      targetHost: this.target?.host ?? null,
      targetPort: this.target?.port ?? null,
      error: this.error,
    }
  }

  sync(): Promise<void> {
    if (this.disposed || this.paused) return this.queue
    if (!this.queued) {
      this.queued = true
      this.queue = this.queue.then(async () => {
        this.queued = false
        try {
          await this.reconcile()
        } catch (error) {
          this.report('reconcile', error)
        }
      })
    }
    return this.queue
  }

  async pause(): Promise<void> {
    this.paused = true
    this.clearRetry()
    this.queue = this.queue.then(async () => {
      this.queued = false
      await this.closeListener()
    })
    await this.queue
  }

  resume(): void {
    this.paused = false
    this.retryLeft = LISTEN_RETRY_ATTEMPTS
    if (!this.disposed) void this.sync()
  }

  async shutdown(): Promise<void> {
    this.disposed = true
    this.clearRetry()
    this.queue = this.queue.then(async () => {
      this.queued = false
      await this.closeListener()
    })
    await this.queue
  }

  private async reconcile(): Promise<void> {
    if (this.disposed || this.paused) {
      await this.closeListener()
      return
    }
    const raw = this.deps.readTarget()
    const target = raw !== undefined && this.needsRelay(raw.host) && Number.isInteger(raw.port) && raw.port > 0
      ? { host: raw.host, port: raw.port }
      : undefined
    this.target = target
    if (target === undefined) {
      this.clearRetry()
      await this.closeListener()
      return
    }
    // Same port already listening: keep the listener (targets are read per connection).
    if (this.server !== undefined && this.listenPort === target.port) return
    if (this.server !== undefined) await this.closeListener()
    await this.openListener(target.port)
  }

  private openListener(port: number): Promise<void> {
    return new Promise((resolve) => {
      // Half-open: a browser finishing its request body (half-close) must still
      // receive the response; pipe() carries each end across the relay.
      const server = createServer({ allowHalfOpen: true }, (client) => this.bridge(client))
      let settled = false
      const settle = (): void => {
        if (settled) return
        settled = true
        resolve()
      }
      const onStartupError = (error: Error): void => {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'EADDRINUSE' && !this.disposed && !this.paused && this.retryLeft > 0) {
          // A rebind race: retry shortly instead of giving up / warning.
          this.retryLeft -= 1
          this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined
            void this.sync()
          }, this.retryDelayMs)
        } else {
          this.report(`listen ${this.listenHost}:${String(port)}`, error)
        }
        settle()
      }
      server.once('error', onStartupError)
      server.listen({ host: this.listenHost, port }, () => {
        server.off('error', onStartupError)
        if (this.disposed || this.paused) {
          server.close(() => settle())
          return
        }
        this.server = server
        this.listenPort = port
        this.error = null
        this.lastWarnKey = ''
        this.retryLeft = LISTEN_RETRY_ATTEMPTS
        server.on('error', (error) => this.report(`listen ${this.listenHost}:${String(port)}`, error))
        settle()
      })
    })
  }

  /** Pipe one accepted browser connection to the live webserver bind. */
  private bridge(client: Socket): void {
    const target = this.target
    this.sockets.add(client)
    client.once('close', () => this.sockets.delete(client))
    client.on('error', () => { /* browser reset; upstream is torn down below */ })
    if (target === undefined || this.disposed) {
      client.destroy()
      return
    }
    const upstream = connect({ host: target.host, port: target.port, allowHalfOpen: true })
    this.sockets.add(upstream)
    upstream.once('close', () => this.sockets.delete(upstream))
    upstream.on('error', (error) => {
      this.report(`connect ${target.host}:${String(target.port)}`, error)
      client.destroy()
      upstream.destroy()
    })
    client.on('close', () => {
      if (!upstream.destroyed) upstream.destroy()
    })
    upstream.on('close', () => {
      if (!client.destroyed) client.destroy()
    })
    client.pipe(upstream)
    upstream.pipe(client)
  }

  private async closeListener(): Promise<void> {
    const server = this.server
    this.server = undefined
    this.listenPort = undefined
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
    if (server === undefined) return
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
    })
  }

  private clearRetry(): void {
    if (this.retryTimer === undefined) return
    clearTimeout(this.retryTimer)
    this.retryTimer = undefined
  }

  private report(key: string, error: unknown): void {
    this.error = error instanceof Error ? error.message : String(error)
    if (key === this.lastWarnKey) return
    this.lastWarnKey = key
    this.deps.warn(`dsh-login: 回环转发（${key}）异常`, error)
  }
}
