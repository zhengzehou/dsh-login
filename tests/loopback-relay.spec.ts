import { createServer, connect, type AddressInfo, type Server, type Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import {
  isRelayableBind,
  LoopbackRelay,
  LOOPBACK_RELAY_HOST,
  type LoopbackRelayTarget,
} from '../src/loopback-relay.ts'

/** Every socket a test created, destroyed on cleanup so `server.close` can finish. */
const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** Listen on host:port (0 = ephemeral) and track accepted sockets for teardown. */
async function listen(
  host: string,
  port: number,
  onSocket: (socket: Socket) => void,
): Promise<{ server: Server; port: number }> {
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    onSocket(socket)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve())
  })
  cleanup.push(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return { server, port: (server.address() as AddressInfo).port }
}

/** Raw TCP round trip against the relay's 127.0.0.1 listener. */
function roundTrip(port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: LOOPBACK_RELAY_HOST, port })
    let data = ''
    socket.on('error', reject)
    socket.on('data', (chunk) => { data += chunk.toString('utf8') })
    socket.on('close', () => resolve(data))
    socket.end(payload)
  })
}

/** Whether 127.0.0.1:port currently refuses connections. */
function refuses(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: LOOPBACK_RELAY_HOST, port })
    socket.once('connect', () => {
      socket.destroy()
      resolve(false)
    })
    socket.once('error', () => resolve(true))
  })
}

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

describe('isRelayableBind', () => {
  it('accepts concrete non-loopback literals', () => {
    expect(isRelayableBind('192.168.1.20')).toBe(true)
    expect(isRelayableBind('10.0.0.5')).toBe(true)
    expect(isRelayableBind('fe80::1%eth0')).toBe(true)
    expect(isRelayableBind('fd00::20')).toBe(true)
  })

  it('rejects loopback, wildcard, localhost and junk', () => {
    expect(isRelayableBind(undefined)).toBe(false)
    expect(isRelayableBind('')).toBe(false)
    expect(isRelayableBind('localhost')).toBe(false)
    expect(isRelayableBind('127.0.0.1')).toBe(false)
    expect(isRelayableBind('127.1.2.3')).toBe(false)
    expect(isRelayableBind('::1')).toBe(false)
    expect(isRelayableBind('[::1]')).toBe(false)
    expect(isRelayableBind('::ffff:127.0.0.1')).toBe(false)
    expect(isRelayableBind('0.0.0.0')).toBe(false)
    expect(isRelayableBind('::')).toBe(false)
    expect(isRelayableBind('example.com')).toBe(false)
  })
})

describe('LoopbackRelay', () => {
  it('pipes 127.0.0.1:<port> connections to the LAN target on the same port', async () => {
    // Upstream stands in for the webserver bound to a concrete LAN literal;
    // 127.0.0.2 is a distinct loopback literal so it can share the port with
    // the relay's 127.0.0.1 listener on one machine.
    const upstream = await listen('127.0.0.2', 0, (socket) => {
      socket.on('data', (chunk) => socket.end(`echo:${chunk.toString('utf8')}`))
    })
    const target: LoopbackRelayTarget = { host: '127.0.0.2', port: upstream.port }
    const warnings: string[] = []
    const relay = new LoopbackRelay({
      readTarget: () => target,
      needsRelay: host => host === '127.0.0.2',
      warn: (message) => warnings.push(message),
    })
    cleanup.push(() => relay.shutdown())

    await relay.sync()
    const status = relay.status()
    expect(status.active).toBe(true)
    expect(status.listenHost).toBe(LOOPBACK_RELAY_HOST)
    expect(status.listenPort).toBe(upstream.port)
    expect(status.targetHost).toBe('127.0.0.2')
    expect(status.targetPort).toBe(upstream.port)

    await expect(roundTrip(upstream.port, 'ping')).resolves.toBe('echo:ping')
    expect(warnings).toEqual([])
  })

  it('does not listen when the webserver is on loopback or a wildcard', async () => {
    const relay = new LoopbackRelay({
      readTarget: () => ({ host: '127.0.0.1', port: 3080 }),
      warn: () => {},
    })
    cleanup.push(() => relay.shutdown())
    await relay.sync()
    expect(relay.status().active).toBe(false)
    expect(relay.status().listenPort).toBeNull()
  })

  it('closes the listener when the bind returns to loopback', async () => {
    const upstream = await listen('127.0.0.2', 0, (socket) => { socket.on('data', () => {}) })
    let target: LoopbackRelayTarget | undefined = { host: '127.0.0.2', port: upstream.port }
    const relay = new LoopbackRelay({
      readTarget: () => target,
      needsRelay: host => host === '127.0.0.2',
      warn: () => {},
    })
    cleanup.push(() => relay.shutdown())

    await relay.sync()
    expect(relay.status().active).toBe(true)
    target = { host: '127.0.0.1', port: upstream.port }
    await relay.sync()
    expect(relay.status().active).toBe(false)
    await expect(refuses(upstream.port)).resolves.toBe(true)
  })

  it('pause releases the loopback port and resume brings the relay back', async () => {
    const upstream = await listen('127.0.0.2', 0, (socket) => {
      socket.on('data', (chunk) => socket.end(chunk))
    })
    const relay = new LoopbackRelay({
      readTarget: () => ({ host: '127.0.0.2', port: upstream.port }),
      needsRelay: host => host === '127.0.0.2',
      warn: () => {},
    })
    cleanup.push(() => relay.shutdown())

    await relay.sync()
    await relay.pause()
    expect(relay.status().active).toBe(false)
    // The port is free again: the webserver rebinding onto 127.0.0.1 can take it.
    const blocker = await listen('127.0.0.1', upstream.port, () => {})
    expect(blocker.port).toBe(upstream.port)
    await new Promise<void>((resolve) => blocker.server.close(() => resolve()))

    relay.resume()
    await waitFor(() => relay.status().active)
    await expect(roundTrip(upstream.port, 'hi')).resolves.toBe('hi')
  })

  it('retries a transient EADDRINUSE and starts once the port is free', async () => {
    const upstream = await listen('127.0.0.2', 0, (socket) => {
      socket.on('data', (chunk) => socket.end(chunk))
    })
    // Hold 127.0.0.1:<port> for a moment (a rebind race in miniature).
    const blocker = await listen('127.0.0.1', upstream.port, () => {})
    const warnings: string[] = []
    const relay = new LoopbackRelay({
      readTarget: () => ({ host: '127.0.0.2', port: upstream.port }),
      needsRelay: host => host === '127.0.0.2',
      retryDelayMs: 20,
      warn: (message) => warnings.push(message),
    })
    cleanup.push(() => relay.shutdown())

    await relay.sync()
    expect(relay.status().active).toBe(false)
    await new Promise<void>((resolve) => blocker.server.close(() => resolve()))
    await waitFor(() => relay.status().active)
    expect(warnings).toEqual([])
    await expect(roundTrip(upstream.port, 'ok')).resolves.toBe('ok')
  })

  it('reports and stays down when the loopback port never frees up', async () => {
    const upstream = await listen('127.0.0.2', 0, (socket) => { socket.on('data', () => {}) })
    await listen('127.0.0.1', upstream.port, () => {})
    const warnings: string[] = []
    const relay = new LoopbackRelay({
      readTarget: () => ({ host: '127.0.0.2', port: upstream.port }),
      needsRelay: host => host === '127.0.0.2',
      retryDelayMs: 5,
      warn: (message) => warnings.push(message),
    })
    cleanup.push(() => relay.shutdown())

    await relay.sync()
    await waitFor(() => warnings.length > 0)
    expect(relay.status().active).toBe(false)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('回环转发')
    expect(relay.status().error).toContain('EADDRINUSE')
  })

  it('shutdown closes the listener and stops reacting to sync', async () => {
    const upstream = await listen('127.0.0.2', 0, (socket) => { socket.on('data', () => {}) })
    const relay = new LoopbackRelay({
      readTarget: () => ({ host: '127.0.0.2', port: upstream.port }),
      needsRelay: host => host === '127.0.0.2',
      warn: () => {},
    })
    await relay.sync()
    expect(relay.status().active).toBe(true)
    await relay.shutdown()
    expect(relay.status().active).toBe(false)
    await relay.sync()
    expect(relay.status().active).toBe(false)
    await expect(refuses(upstream.port)).resolves.toBe(true)
  })
})
