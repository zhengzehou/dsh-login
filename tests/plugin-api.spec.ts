import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import HttpServer from '@deepseek-ai/dsh-host-webserver'
import { SessionStore } from '../src/session.ts'
import {
  createDshLoginAuthService,
  type DshLoginAuthService,
  type HeaderSource,
} from '../src/web-auth.ts'
import { createPluginApiRoutes, PLUGIN_API_VERSION } from '../src/plugin-api.ts'
import type { ExternalAuthConfig, FetchLike } from '../src/external-auth.ts'

const externalConfig: ExternalAuthConfig = {
  url: 'http://sso.example.com/auth/status',
  method: 'GET',
  token: '',
  forwardHeaders: [],
  timeoutMs: 1000,
  userField: 'username',
  adminField: 'isAdmin',
  adminRoles: ['admin'],
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

describe('dshLoginAuth.whoami', () => {
  it('exposes the service contract version and isAdmin helper', async () => {
    const store = new SessionStore(3600)
    const admin = store.create('root', true)
    const auth: DshLoginAuthService = createDshLoginAuthService(store)
    expect(auth.version).toBe(1)
    expect(await auth.isAdmin({ cookie: `dsh_session=${admin.token}` })).toBe(true)
    expect(await auth.isAdmin({ cookie: 'dsh_session=invalid' })).toBe(false)
  })

  it('reports local sessions (with derived roles) in pure local mode', async () => {
    const store = new SessionStore(3600)
    const admin = store.create('root', true)
    const auth = createDshLoginAuthService(store)

    const ok = await auth.whoami({ cookie: `dsh_session=${admin.token}` })
    expect(ok).toMatchObject({
      state: 'authenticated',
      authenticated: true,
      verified: true,
      user: { username: 'root', isAdmin: true, roles: ['admin'], source: 'local' },
    })
    expect(ok.expiresAt).toBe(admin.expiresAt)
    expect(typeof ok.checkedAt).toBe('number')

    const anon = await auth.whoami({ cookie: 'theme=dark' })
    expect(anon).toMatchObject({
      state: 'anonymous',
      authenticated: false,
      verified: true,
      user: null,
      reason: 'no-session',
    })
  })

  it('checks the external auth API in real time on every call and passes roles through', async () => {
    const store = new SessionStore(3600)
    let calls = 0
    const fetchImpl: FetchLike = async () => {
      calls += 1
      return jsonResponse({
        username: 'alice',
        isAdmin: false,
        role: 'operations',
        roles: ['operations', 'viewer', 'operations'],
      })
    }
    const auth = createDshLoginAuthService(store, {
      external: () => externalConfig,
      checkMethod: () => 'GET',
      fetchImpl,
    })

    const headers: HeaderSource = { cookie: 'databuff_sso=ticket', host: 'localhost:3080' }
    const first = await auth.whoami(headers)
    const second = await auth.whoami(headers)
    expect(calls).toBe(2)
    expect(first).toMatchObject({
      state: 'authenticated',
      authenticated: true,
      verified: true,
      user: {
        username: 'alice',
        isAdmin: false,
        roles: ['operations', 'viewer'],
        source: 'external',
      },
    })
    expect(second.user).toEqual(first.user)
    // 外部身份不需要本地 dsh_session；没有对应本地会话时不给 expiresAt
    expect(first.expiresAt).toBeUndefined()
  })

  it('falls back to the external adminField when no role/roles field exists', async () => {
    const store = new SessionStore(3600)
    const auth = createDshLoginAuthService(store, {
      external: () => externalConfig,
      fetchImpl: async () => jsonResponse({ username: 'boss', isAdmin: true, role: 'ops' }),
    })
    const result = await auth.whoami({ cookie: 'sso=1' })
    // role 透传优先于 isAdmin 派生；权限仍以 isAdmin 为准
    expect(result.user).toEqual({
      username: 'boss',
      isAdmin: true,
      roles: ['ops'],
      source: 'external',
    })
  })

  it('treats explicit external rejection as anonymous even with a local session', async () => {
    const store = new SessionStore(3600)
    const session = store.create('old-user', false)
    const unauthorized = createDshLoginAuthService(store, {
      external: () => externalConfig,
      fetchImpl: async () => jsonResponse({ error: 'nope' }, 401),
    })
    expect(await unauthorized.whoami({ cookie: `dsh_session=${session.token}; sso=1` }))
      .toMatchObject({
        state: 'anonymous',
        authenticated: false,
        verified: true,
        user: null,
        reason: 'external-unauthenticated',
      })

    const emptyUsername = createDshLoginAuthService(store, {
      external: () => externalConfig,
      fetchImpl: async () => jsonResponse({ authenticated: false, username: '' }),
    })
    expect(await emptyUsername.whoami({ cookie: `dsh_session=${session.token}; sso=1` }))
      .toMatchObject({ state: 'anonymous', authenticated: false, verified: true, user: null })
  })

  it('degrades to the local session when the external API is unavailable, else reports unavailable', async () => {
    const store = new SessionStore(3600)
    const session = store.create('root', true)
    const auth = createDshLoginAuthService(store, {
      external: () => externalConfig,
      fetchImpl: async () => { throw new Error('connect ECONNREFUSED') },
    })

    const degraded = await auth.whoami({ cookie: `dsh_session=${session.token}; sso=1` })
    expect(degraded).toMatchObject({
      state: 'authenticated',
      authenticated: true,
      verified: false,
      user: { username: 'root', isAdmin: true, roles: ['admin'], source: 'local' },
      reason: 'external-unavailable',
    })
    expect(degraded.expiresAt).toBe(session.expiresAt)

    const unknown = await auth.whoami({ cookie: 'sso=1' })
    expect(unknown).toMatchObject({
      state: 'unavailable',
      authenticated: false,
      verified: false,
      user: null,
      reason: 'external-unavailable',
    })
  })
})

describe('plugin HTTP API (/api/dsh-login/v1)', () => {
  async function boot(store: SessionStore, options: Parameters<typeof createDshLoginAuthService>[1] = {}): Promise<number> {
    root = await mkdtemp(join(tmpdir(), 'dsh-login-plugin-api-'))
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
    const auth = createDshLoginAuthService(store, options)
    for (const route of createPluginApiRoutes({ auth })) {
      context.effect(() => context.webServer.register({ ...route, auth: 'anonymous' }), route.path)
    }
    return context.webServer.port
  }

  async function getJson(port: number, path: string, cookie?: string, method = 'GET'): Promise<{ status: number; json: Record<string, unknown>; headers: Headers }> {
    const headers: Record<string, string> = {}
    if (cookie !== undefined) headers.Cookie = cookie
    const res = await fetch(`http://127.0.0.1:${String(port)}${path}`, { method, headers, redirect: 'manual' })
    const text = await res.text()
    let json: Record<string, unknown> = {}
    try { json = JSON.parse(text) as Record<string, unknown> } catch { /* non-JSON */ }
    return { status: res.status, json, headers: res.headers }
  }

  it('answers authenticated session info with no-store headers', { timeout: 60_000 }, async () => {
    const store = new SessionStore(3600)
    const session = store.create('alice', false)
    const port = await boot(store)
    const res = await getJson(port, '/api/dsh-login/v1/session', `other=1; dsh_session=${session.token}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('vary')).toBe('cookie')
    expect(res.json).toMatchObject({
      apiVersion: PLUGIN_API_VERSION,
      state: 'authenticated',
      authenticated: true,
      verified: true,
      user: { username: 'alice', isAdmin: false, roles: ['user'], source: 'local' },
      expiresAt: session.expiresAt,
    })
  })

  it('answers 200 anonymous (not 401/302) without a session cookie', { timeout: 60_000 }, async () => {
    const store = new SessionStore(3600)
    const port = await boot(store)
    const res = await getJson(port, '/api/dsh-login/v1/session')
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({
      apiVersion: PLUGIN_API_VERSION,
      state: 'anonymous',
      authenticated: false,
      verified: true,
      user: null,
      reason: 'no-session',
    })
  })

  it('calls the external auth API on every request', { timeout: 60_000 }, async () => {
    const store = new SessionStore(3600)
    let calls = 0
    const port = await boot(store, {
      external: () => externalConfig,
      checkMethod: () => 'GET',
      fetchImpl: async () => {
        calls += 1
        return jsonResponse({ username: 'ext-user', isAdmin: false, roles: ['analyst'] })
      },
    })
    const first = await getJson(port, '/api/dsh-login/v1/session', 'sso=ticket')
    const second = await getJson(port, '/api/dsh-login/v1/session', 'sso=ticket')
    expect(calls).toBe(2)
    expect(first.json).toMatchObject({
      state: 'authenticated',
      user: { username: 'ext-user', isAdmin: false, roles: ['analyst'], source: 'external' },
    })
    expect(second.json).toMatchObject({ state: 'authenticated' })
  })

  it('serves capabilities for the identity (null when anonymous)', { timeout: 60_000 }, async () => {
    const store = new SessionStore(3600)
    const admin = store.create('root', true)
    const port = await boot(store)

    const adminRes = await getJson(port, '/api/dsh-login/v1/capabilities', `dsh_session=${admin.token}`)
    expect(adminRes.status).toBe(200)
    const caps = adminRes.json.capabilities as { methods: string[]; domains: string[]; uiPlugins: string[] }
    expect(Array.isArray(caps.methods)).toBe(true)
    expect(caps.methods.length).toBeGreaterThan(0)
    expect(caps.uiPlugins).toContain('@islibaodong/dsh-login')
    expect(adminRes.json.user).toMatchObject({ username: 'root', isAdmin: true, roles: ['admin'] })

    const anonRes = await getJson(port, '/api/dsh-login/v1/capabilities')
    expect(anonRes.status).toBe(200)
    expect(anonRes.json).toMatchObject({ authenticated: false, user: null, capabilities: null })
  })

  it('rejects non-GET methods with 405', { timeout: 60_000 }, async () => {
    const store = new SessionStore(3600)
    const port = await boot(store)
    for (const path of ['/api/dsh-login/v1/session', '/api/dsh-login/v1/capabilities']) {
      const res = await getJson(port, path, undefined, 'POST')
      expect(res.status).toBe(405)
      expect(res.headers.get('allow')).toBe('GET')
    }
  })
})
