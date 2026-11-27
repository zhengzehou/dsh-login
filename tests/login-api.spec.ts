import { request as httpRequest } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import HttpServer from '@deepseek-ai/dsh-host-webserver'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { MemoryCredentials } from './memory-credentials.ts'
import { SessionStore } from '../src/session.ts'
import { UserStore } from '../src/users.ts'
import { createLoginHandler, createLogoutHandler, createLogoutRedirectHandler, createSetupHandler } from '../src/login-api.ts'
import { COOKIE_NAME, extractSessionToken } from '../src/auth.ts'
import { TrustedHosts } from '../src/hosts.ts'
import { normalizeExternalUsername, type ExternalAuthConfig, type FetchLike } from '../src/external-auth.ts'

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

async function bootWithCreds(): Promise<{ ctx: Context; port: number; users: UserStore }> {
  root = await mkdtemp(join(tmpdir(), 'dsh-login-api-'))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-host-webserver'",
    '  config:',
    "    host: '127.0.0.1'",
    '    port: 0',
    '',
  ].join('\n'))
  context = new Context()
  context.baseUrl = pathToFileURL(root).href + '/'
  await context.plugin(Loader)
  context.loader.builtins.include = Include
  const modules = new Map<string, unknown>([['@deepseek-ai/dsh-host-webserver', HttpServer]])
  context.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof context.loader.internal>
  await context.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await context.loader.await()
  await context.plugin(MemoryCredentials)
  const users = new UserStore(context.credentials, credentialRef('DSH_LOGIN_PASSWORD_USERS'))
  return { ctx: context, port: context.webServer.port, users }
}

async function postJson(port: number, path: string, body: unknown, cookie?: string): Promise<{ status: number; json: unknown; headers: Headers }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (cookie !== undefined) headers['Cookie'] = cookie
  const res = await fetch(`http://127.0.0.1:${String(port)}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
  let json: unknown = null
  const text = await res.text()
  if (text.length > 0) {
    try { json = JSON.parse(text) } catch { /* not JSON */ }
  }
  return { status: res.status, json, headers: res.headers }
}

/** POST a JSON body to path with an explicit Host header (node http, not fetch). */
async function postJsonWithHost(port: number, host: string, path: string, body: unknown): Promise<{ status: number }> {
  const payload = JSON.stringify(body)
  return await new Promise((resolve, reject) => {
    const req0 = httpRequest({
      host: '127.0.0.1', port, path, method: 'POST',
      headers: { Host: host, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    }, (res) => {
      res.resume()
      resolve({ status: res.statusCode ?? 0 })
    })
    req0.on('error', reject)
    req0.end(payload)
  })
}

/** Register login/logout/setup/admin-free routes exactly like src/index.ts does. */
async function registerAuthRoutes(ctx: Context, users: UserStore, store: SessionStore, opts?: {
  hosts?: TrustedHosts
  autoTrust?: boolean
  external?: ExternalAuthConfig
  loginRedirectUrl?: string
  fetchImpl?: FetchLike
}): Promise<void> {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/api/auth/login', auth: 'anonymous',
    handler: createLoginHandler({
      users, store, sessionTtl: 3600,
      hosts: opts?.hosts, autoTrust: opts?.autoTrust,
      external: opts?.external, loginRedirectUrl: opts?.loginRedirectUrl, fetchImpl: opts?.fetchImpl,
    }),
  }), 'login')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/api/auth/logout', auth: 'anonymous',
    handler: createLogoutHandler(store),
  }), 'logout')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/logout', auth: 'anonymous',
    handler: createLogoutRedirectHandler(store),
  }), 'logout redirect')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/api/auth/setup', auth: 'anonymous',
    handler: createSetupHandler({ users, store, sessionTtl: 3600, external: opts?.external }),
  }), 'setup')
}

describe('POST /api/auth/login', () => {
  it('returns 200 with Set-Cookie on correct username/password', { timeout: 60_000 }, async () => {
    const { ctx, port, users } = await bootWithCreds()
    await users.create('alice', 's3cret', true)
    const store = new SessionStore(3600)
    await registerAuthRoutes(ctx, users, store)
    const res = await postJson(port, '/api/auth/login', { username: 'alice', password: 's3cret' })
    expect(res.status).toBe(200)
    expect(res.json).toEqual({ ok: true })
    const setCookie = res.headers.get('set-cookie')
    expect(setCookie).not.toBeNull()
    expect(setCookie!).toContain('dsh_session=')
    expect(setCookie!).toContain('HttpOnly')
    expect(setCookie!).toContain('Max-Age=3600')
    const token = extractSessionToken(setCookie!.split(';')[0])
    expect(token).toBeDefined()
    expect(store.verify(token!)).toMatchObject({ user: 'alice', isAdmin: true })
    // A successful login stamps the audit field shown in 设置-用户管理.
    expect((await users.list()).find(u => u.username === 'alice')!.lastLoginAt).toBeGreaterThan(0)
  })

  it('returns 401 on wrong password and does not stamp lastLoginAt', { timeout: 60_000 }, async () => {
    const { ctx, port, users } = await bootWithCreds()
    await users.create('alice', 's3cret', true)
    await registerAuthRoutes(ctx, users, new SessionStore(3600))
    const res = await postJson(port, '/api/auth/login', { username: 'alice', password: 'wrong' })
    expect(res.status).toBe(401)
    expect(res.json).toEqual({ error: 'invalid credentials' })
    expect(res.headers.get('set-cookie')).toBeNull()
    expect((await users.list()).find(u => u.username === 'alice')!.lastLoginAt).toBeUndefined()
  })

  it('returns 401 on unknown username', { timeout: 60_000 }, async () => {
    const { ctx, port, users } = await bootWithCreds()
    await users.create('alice', 's3cret', true)
    await registerAuthRoutes(ctx, users, new SessionStore(3600))
    const res = await postJson(port, '/api/auth/login', { username: 'mallory', password: 's3cret' })
    expect(res.status).toBe(401)
  })

  it('returns 400 when the username field is missing', { timeout: 60_000 }, async () => {
    const { ctx, port, users } = await bootWithCreds()
    await users.create('alice', 's3cret', true)
    await registerAuthRoutes(ctx, users, new SessionStore(3600))
    const res = await postJson(port, '/api/auth/login', { password: 's3cret' })
    expect(res.status).toBe(400)
  })

  it('returns 500 when no user exists yet (setup mode)', { timeout: 60_000 }, async () => {
    const { ctx, port, users } = await bootWithCreds()
    await registerAuthRoutes(ctx, users, new SessionStore(3600))
    const res = await postJson(port, '/api/auth/login', { username: 'alice', password: 's3cret' })
    expect(res.status).toBe(500)
  })

  it('returns 400 on malformed JSON body', { timeout: 60_000 }, async () => {
    const { ctx, port, users } = await bootWithCreds()
    await users.create('alice', 's3cret', true)
    await registerAuthRoutes(ctx, users, new SessionStore(3600))
    const res = await fetch(`http://127.0.0.1:${String(port)}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json',
    })
    expect(res.status).toBe(400)
  })
})

describe('POST /api/auth/setup', () => {
  it('creates the forced-admin account when the store is empty and logs it in', { timeout: 60_000 }, async () => {
    const { ctx, port, users } = await bootWithCreds()
    const store = new SessionStore(3600)
    await registerAuthRoutes(ctx, users, store)
    const res = await postJson(port, '/api/auth/setup', { username: 'root', password: 'pw123' })
    expect(res.status).toBe(200)
    expect(res.json).toEqual({ ok: true })
    const records = await users.list()
    expect(records).toHaveLength(1)
    expect(records[0]!).toMatchObject({ username: 'root', isAdmin: true })
    // Setup signs the first account in immediately, so it is stamped too.
    expect(records[0]!.lastLoginAt).toBeGreaterThan(0)
    const setCookie = res.headers.get('set-cookie')
    expect(setCookie).toContain('dsh_session=')
    const token = extractSessionToken(setCookie!.split(';')[0])
    expect(store.verify(token!)).toMatchObject({ user: 'root', isAdmin: true })
  })

  it('returns 403 when users already exist', { timeout: 60_000 }, async () => {
    const { ctx, port, users } = await bootWithCreds()
    await users.create('root', 'pw', true)
    await registerAuthRoutes(ctx, users, new SessionStore(3600))
    const res = await postJson(port, '/api/auth/setup', { username: 'eve', password: 'pw' })
    expect(res.status).toBe(403)
    expect(await users.list()).toHaveLength(1)
  })

  it('returns 400 on missing username or empty password', { timeout: 60_000 }, async () => {
    const { ctx, port, users } = await bootWithCreds()
    await registerAuthRoutes(ctx, users, new SessionStore(3600))
    expect((await postJson(port, '/api/auth/setup', { password: 'pw' })).status).toBe(400)
    expect((await postJson(port, '/api/auth/setup', { username: 'root' })).status).toBe(400)
    expect((await postJson(port, '/api/auth/setup', { username: 'bad name!', password: 'pw' })).status).toBe(400)
    expect(await users.isEmpty()).toBe(true)
  })
})

describe('POST /api/auth/logout', () => {
  it('returns 200 and clears the session cookie', { timeout: 60_000 }, async () => {
    const { ctx, port, users } = await bootWithCreds()
    await users.create('alice', 's3cret', true)
    const store = new SessionStore(3600)
    await registerAuthRoutes(ctx, users, store)
    const loginRes = await postJson(port, '/api/auth/login', { username: 'alice', password: 's3cret' })
    const setCookie = loginRes.headers.get('set-cookie')!
    const token = extractSessionToken(setCookie.split(';')[0])!

    const res = await postJson(port, '/api/auth/logout', {}, `${COOKIE_NAME}=${token}`)
    expect(res.status).toBe(200)
    const clearCookie = res.headers.get('set-cookie')
    expect(clearCookie).not.toBeNull()
    expect(clearCookie!).toContain('Max-Age=0')
    expect(store.verify(token)).toBeUndefined()
  })

  it('returns 200 even without a session cookie', { timeout: 60_000 }, async () => {
    const { ctx, port, users } = await bootWithCreds()
    await registerAuthRoutes(ctx, users, new SessionStore(3600))
    const res = await postJson(port, '/api/auth/logout', {})
    expect(res.status).toBe(200)
  })
})

describe('auto-learned Host on successful login', () => {
  it('learns the request Host into the TrustedHosts registry after a successful login', { timeout: 60_000 }, async () => {
    const { ctx, port, users } = await bootWithCreds()
    await users.create('alice', 's3cret', true)
    const hosts = new TrustedHosts(join(root!, 'learned-hosts.json'))
    await registerAuthRoutes(ctx, users, new SessionStore(3600), { hosts, autoTrust: true })
    // A login arriving with a public Host header learns that authority.
    const res = await postJsonWithHost(port, 'pub.example.com', '/api/auth/login', { username: 'alice', password: 's3cret' })
    expect(res.status).toBe(200)
    expect(hosts.has('pub.example.com')).toBe(true)
    await hosts.flush()
  })

  it('does not learn the Host when autoTrust is disabled', { timeout: 60_000 }, async () => {
    const { ctx, port, users } = await bootWithCreds()
    await users.create('alice', 's3cret', true)
    const hosts = new TrustedHosts(join(root!, 'learned-disabled.json'))
    await registerAuthRoutes(ctx, users, new SessionStore(3600), { hosts, autoTrust: false })
    const res = await postJsonWithHost(port, 'pub.example.com', '/api/auth/login', { username: 'alice', password: 's3cret' })
    expect(res.status).toBe(200)
    expect(hosts.has('pub.example.com')).toBe(false)
    await hosts.flush()
  })

  it('does not learn the Host when credentials are invalid', { timeout: 60_000 }, async () => {
    const { ctx, port, users } = await bootWithCreds()
    await users.create('alice', 's3cret', true)
    const hosts = new TrustedHosts(join(root!, 'learned-badcreds.json'))
    await registerAuthRoutes(ctx, users, new SessionStore(3600), { hosts, autoTrust: true })
    // A failed login (wrong password) must never touch the registry, even
    // though the Host header is attacker-controlled (review #1/#6).
    const res = await postJsonWithHost(port, 'evil.example.com', '/api/auth/login', { username: 'alice', password: 'WRONG' })
    expect(res.status).toBe(401)
    expect(hosts.has('evil.example.com')).toBe(false)
    expect(hosts.list()).toEqual([])
    await hosts.flush()
  })
})

describe('GET /logout', () => {
  it('revokes the session, clears the cookie, and redirects to /login', { timeout: 60_000 }, async () => {
    const { ctx, port, users } = await bootWithCreds()
    await users.create('alice', 's3cret', true)
    const store = new SessionStore(3600)
    await registerAuthRoutes(ctx, users, store)
    const loginRes = await postJson(port, '/api/auth/login', { username: 'alice', password: 's3cret' })
    const token = extractSessionToken(loginRes.headers.get('set-cookie')!.split(';')[0])!

    const res = await fetch(`http://127.0.0.1:${String(port)}/logout`, {
      headers: { Cookie: `${COOKIE_NAME}=${token}` },
      redirect: 'manual',
    })
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/login')
    expect(res.headers.get('set-cookie')).toContain('Max-Age=0')
    expect(store.verify(token)).toBeUndefined()
  })

  it('redirects to /login anonymously without error', { timeout: 60_000 }, async () => {
    const { ctx, port, users } = await bootWithCreds()
    await registerAuthRoutes(ctx, users, new SessionStore(3600))
    const res = await fetch(`http://127.0.0.1:${String(port)}/logout`, { redirect: 'manual' })
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/login')
  })
})

describe('external login info API mode', () => {
  const external: ExternalAuthConfig = {
    url: 'https://id.example.com/api/login',
    method: 'POST',
    token: '',
    forwardHeaders: [],
    timeoutMs: 1000,
    userField: 'data.user.name',
    adminField: 'data.user.role',
    adminRoles: ['admin'],
  }

  it('creates a local session from the external identity without local users', { timeout: 60_000 }, async () => {
    const { ctx, port, users } = await bootWithCreds()
    const store = new SessionStore(3600)
    const fetchImpl: FetchLike = async () => new Response(JSON.stringify({
      data: { user: { name: 'alice@example.com', role: 'admin' } },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
    await registerAuthRoutes(ctx, users, store, { external, fetchImpl })
    const res = await postJson(port, '/api/auth/login', { username: 'ignored', password: 'ignored' })
    expect(res.status).toBe(200)
    const expectedUser = normalizeExternalUsername('alice@example.com')
    // 外部身份自动登记到账号列表，在线数由会话统计给出。
    expect(await users.list()).toEqual([expect.objectContaining({ username: expectedUser, isAdmin: true, external: true })])
    expect(store.onlineCounts().get(expectedUser)).toBe(1)
    const token = extractSessionToken(String(res.headers.get('set-cookie')).split(';')[0])!
    expect(store.verify(token)).toMatchObject({ user: expectedUser, isAdmin: true })
  })

  it('returns 401 with the configured redirectUrl when the API call fails', { timeout: 60_000 }, async () => {
    const { ctx, port, users } = await bootWithCreds()
    await registerAuthRoutes(ctx, users, new SessionStore(3600), {
      external,
      loginRedirectUrl: 'https://sso.example.com/login',
      fetchImpl: async () => new Response('{}', { status: 503 }),
    })
    const res = await postJson(port, '/api/auth/login', { username: 'alice', password: 'pw' })
    expect(res.status).toBe(401)
    expect(res.json).toEqual({ error: 'external authentication failed', redirectUrl: 'https://sso.example.com/login' })
    expect(res.headers.get('set-cookie')).toBeNull()
  })

  it('never calls the setup handler in external mode', { timeout: 60_000 }, async () => {
    const { ctx, port, users } = await bootWithCreds()
    await registerAuthRoutes(ctx, users, new SessionStore(3600), { external })
    const res = await postJson(port, '/api/auth/setup', { username: 'root', password: 'pw' })
    expect(res.status).toBe(403)
    expect(await users.isEmpty()).toBe(true)
  })
})
