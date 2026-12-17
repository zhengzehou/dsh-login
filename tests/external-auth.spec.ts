import { describe, expect, it } from 'vitest'
import {
  ExternalAuthError,
  fetchExternalIdentity,
  fetchExternalSession,
  isAdminFromPayload,
  isExternalUnauthenticated,
  isLoopbackHostHeader,
  normalizeExternalUsername,
  originFromRequest,
  pickExternalForRequest,
  readField,
  resolveAuthUrl,
  type ExternalAuthConfig,
  type FetchLike,
} from '../src/external-auth.ts'

const config: ExternalAuthConfig = {
  url: 'https://id.example.com/api/login',
  method: 'POST',
  token: '',
  forwardHeaders: [],
  timeoutMs: 1000,
  userField: 'username',
  adminField: 'isAdmin',
  adminRoles: ['admin'],
}

const credentials = { username: 'alice', password: 'pw' }

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('normalizeExternalUsername', () => {
  it('keeps already-safe usernames unchanged', () => {
    expect(normalizeExternalUsername('alice_01')).toBe('alice_01')
  })

  it('converts emails into a safe, deterministic key', () => {
    const first = normalizeExternalUsername('alice@example.com')
    expect(first).toMatch(/^alice_example_com_[0-9a-f]{8}$/)
    expect(first.length).toBeLessThanOrEqual(32)
    expect(normalizeExternalUsername('alice@example.com')).toBe(first)
    expect(normalizeExternalUsername('bob@example.com')).not.toBe(first)
  })

  it('never returns path separators or empty names', () => {
    const value = normalizeExternalUsername('../../etc/passwd')
    expect(value).toMatch(/^[A-Za-z0-9_-]{1,32}$/)
    expect(normalizeExternalUsername('中文名')).toMatch(/^[A-Za-z0-9_-]{1,32}$/)
  })
})

describe('readField', () => {
  it('reads dotted paths and returns undefined on a missing branch', () => {
    const payload = { data: { user: { name: 'alice' } } }
    expect(readField(payload, 'data.user.name')).toBe('alice')
    expect(readField(payload, 'data.missing.name')).toBeUndefined()
    expect(readField({ username: 'bob' }, '')).toEqual({ username: 'bob' })
  })
})

describe('relative auth URL resolution', () => {
  it('resolves a site-relative path against the request origin', () => {
    const origin = originFromRequest({ host: 'dsh.example.com:13080' }, 'https')
    expect(origin).toBe('https://dsh.example.com:13080')
    expect(resolveAuthUrl('/webapi/api/v1/dsh/auth/status', origin).toString())
      .toBe('https://dsh.example.com:13080/webapi/api/v1/dsh/auth/status')
  })

  it('prefers x-forwarded-proto and keeps absolute URLs untouched', () => {
    const origin = originFromRequest({ host: 'dsh.example.com', 'x-forwarded-proto': 'https, http' }, 'http')
    expect(origin).toBe('https://dsh.example.com')
    expect(resolveAuthUrl('https://id.example.com/check', origin).toString()).toBe('https://id.example.com/check')
  })

  it('rejects a relative path without an origin', () => {
    expect(() => resolveAuthUrl('/webapi/api/v1/dsh/auth/status')).toThrow('外部登录接口地址无效')
  })
})

describe('loopback host detection and per-request endpoint selection', () => {
  it('recognizes localhost / 127.x / ::1 with ports and brackets', () => {
    for (const host of ['localhost', 'localhost:3080', 'LOCALHOST:5173', '127.0.0.1', '127.0.0.1:3080', '127.1.2.3:80', '[::1]', '[::1]:3080', '::1']) {
      expect(isLoopbackHostHeader(host), host).toBe(true)
    }
  })

  it('treats real hostnames, LAN IPs and empty values as non-loopback', () => {
    for (const host of ['dsh.example.com', 'dsh.example.com:13080', '10.28.0.4:3080', '172.16.0.1', '', undefined, []]) {
      expect(isLoopbackHostHeader(host as string | string[] | undefined)).toBe(false)
    }
  })

  it('uses the localhost endpoint only for loopback requests', () => {
    const local: ExternalAuthConfig = { ...config, url: 'http://localhost:5173/webapi/api/v1/dsh/auth/status' }
    expect(pickExternalForRequest(config, local, { host: 'localhost:3080' })).toBe(local)
    expect(pickExternalForRequest(config, local, { host: '127.0.0.1:3080' })).toBe(local)
    expect(pickExternalForRequest(config, local, { host: 'dsh.example.com' })).toBe(config)
  })

  it('falls back to the primary endpoint when no localhost one is configured', () => {
    expect(pickExternalForRequest(config, undefined, { host: 'localhost:3080' })).toBe(config)
  })

  it('returns undefined on a non-loopback request when only the localhost endpoint is set', () => {
    const local: ExternalAuthConfig = { ...config, url: 'http://localhost:5173/webapi/api/v1/dsh/auth/status' }
    expect(pickExternalForRequest(undefined, local, { host: 'dsh.example.com' })).toBeUndefined()
    expect(pickExternalForRequest(undefined, local, { host: 'localhost:3080' })).toBe(local)
  })
})

describe('isAdminFromPayload', () => {
  it('uses boolean fields directly', () => {
    expect(isAdminFromPayload({ isAdmin: true }, config)).toBe(true)
    expect(isAdminFromPayload({ isAdmin: false, role: 'admin' }, config)).toBe(false)
  })

  it('matches configured roles for strings and arrays', () => {
    expect(isAdminFromPayload({ isAdmin: 'ADMIN' }, config)).toBe(true)
    expect(isAdminFromPayload({ isAdmin: ['user', 'admin'] }, config)).toBe(true)
    expect(isAdminFromPayload({ role: 'admin' }, config)).toBe(true)
    expect(isAdminFromPayload({ roles: ['user', 'admin'] }, config)).toBe(true)
    expect(isAdminFromPayload({ role: 'user' }, config)).toBe(false)
  })

  it('reads nested fields via dotted paths', () => {
    const nested = { ...config, adminField: 'data.profile.role' }
    expect(isAdminFromPayload({ data: { profile: { role: 'admin' } } }, nested)).toBe(true)
  })
})

describe('fetchExternalIdentity', () => {
  it('POSTs credentials as JSON and normalizes the identity', async () => {
    let seenUrl = ''
    let seenInit: RequestInit | undefined
    const stub: FetchLike = async (url, init) => {
      seenUrl = url
      seenInit = init
      return jsonResponse({ username: 'alice@example.com', isAdmin: true })
    }
    const identity = await fetchExternalIdentity(credentials, {}, config, stub)
    expect(identity).toEqual({ username: normalizeExternalUsername('alice@example.com'), isAdmin: true, roles: ['admin'] })
    expect(seenUrl).toBe(config.url)
    expect(seenInit?.method).toBe('POST')
    expect(JSON.parse(String(seenInit?.body))).toEqual(credentials)
    expect(new Headers(seenInit?.headers).get('content-type')).toBe('application/json')
  })

  it('uses GET query params without a body when configured', async () => {
    let seenUrl = ''
    let seenInit: RequestInit | undefined
    const stub: FetchLike = async (url, init) => {
      seenUrl = url
      seenInit = init
      return jsonResponse({ username: 'alice', isAdmin: false })
    }
    await fetchExternalIdentity(credentials, {}, { ...config, method: 'GET' }, stub)
    expect(seenUrl).toContain('username=alice')
    expect(seenUrl).toContain('password=pw')
    expect(seenInit?.body).toBeUndefined()
  })

  it('adds a bearer token and forwards configured headers', async () => {
    let sent = new Headers()
    const stub: FetchLike = async (_url, init) => {
      sent = new Headers(init.headers)
      return jsonResponse({ username: 'alice' })
    }
    await fetchExternalIdentity(credentials, { authorization: 'sso-ticket', cookie: 'a=b' }, {
      ...config,
      token: 'secret',
      forwardHeaders: ['authorization', 'cookie'],
    }, stub)
    expect(sent.get('authorization')).toBe('Bearer secret')
    expect(sent.get('cookie')).toBe('a=b')
  })

  it('rejects non-2xx responses with the status attached', async () => {
    const stub: FetchLike = async () => jsonResponse({ error: 'denied' }, 403)
    await expect(fetchExternalIdentity(credentials, {}, config, stub)).rejects.toMatchObject({
      name: 'ExternalAuthError',
      status: 403,
    })
  })

  it('rejects invalid JSON and responses without a username', async () => {
    const badJson: FetchLike = async () => new Response('not json', { status: 200 })
    await expect(fetchExternalIdentity(credentials, {}, config, badJson)).rejects.toBeInstanceOf(ExternalAuthError)
    const noUser: FetchLike = async () => jsonResponse({ data: {} })
    await expect(fetchExternalIdentity(credentials, {}, config, noUser)).rejects.toThrow('未返回用户名')
  })

  it('rejects transport errors without falling back to local auth', async () => {
    const failing: FetchLike = async () => { throw new Error('network down') }
    await expect(fetchExternalIdentity(credentials, {}, config, failing)).rejects.toThrow('外部登录接口不可达')
  })
})

describe('fetchExternalSession', () => {
  it('forwards the browser cookie on GET and reads a nested identity', async () => {
    let seenUrl = ''
    let sent = new Headers()
    const stub: FetchLike = async (url, init) => {
      seenUrl = url
      sent = new Headers(init.headers)
      return jsonResponse({ data: { user: { name: 'alice', role: 'admin' } } })
    }
    const identity = await fetchExternalSession({ cookie: 'sso=abc', accept: 'text/html' }, {
      ...config,
      method: 'GET',
      userField: 'data.user.name',
      adminField: 'data.user.role',
    }, stub)
    expect(identity).toEqual({ username: 'alice', isAdmin: true, roles: ['admin'] })
    expect(seenUrl).toBe(config.url)
    expect(sent.get('cookie')).toBe('sso=abc')
    expect(sent.get('accept')).toBe('application/json')
  })

  it('uses POST with an empty body and never lets the browser override the configured token', async () => {
    let seenInit: RequestInit | undefined
    const stub: FetchLike = async (_url, init) => {
      seenInit = init
      return jsonResponse({ username: 'alice', isAdmin: false })
    }
    await fetchExternalSession({ cookie: 'sso=abc', authorization: 'forged' }, {
      ...config,
      method: 'POST',
      token: 'server-token',
      forwardHeaders: ['authorization', 'cookie'],
    }, stub)
    expect(seenInit?.method).toBe('POST')
    expect(seenInit?.body).toBe('{}')
    const sent = new Headers(seenInit?.headers)
    expect(sent.get('authorization')).toBe('Bearer server-token')
    expect(sent.get('cookie')).toBe('sso=abc')
  })

  it('rejects a 200 response without a username (not logged in)', async () => {
    const stub: FetchLike = async () => jsonResponse({ loggedIn: false })
    await expect(fetchExternalSession({ cookie: 'sso=abc' }, { ...config, method: 'GET' }, stub))
      .rejects.toThrow('未返回用户名')
  })

  it('marks an empty username as an explicit unauthenticated result', async () => {
    const stub: FetchLike = async () => jsonResponse({
      authRequired: false,
      authenticated: false,
      testMode: true,
      isAdmin: false,
      role: 'operations',
      username: '',
    })
    const error = await fetchExternalSession({ cookie: 'sso=abc' }, { ...config, method: 'GET' }, stub).catch((e: unknown) => e)
    expect(isExternalUnauthenticated(error)).toBe(true)
    expect((error as ExternalAuthError).status).toBe(401)
  })

  it('treats a non-empty username as logged in even when an unrelated authenticated flag is false', async () => {
    // 真实接口（DshAuthController）的 authenticated 字段表示“是否开启认证”，不是登录状态；
    // 只有 username 才是身份来源，不能因为 authenticated=false 误判已登录用户。
    const stub: FetchLike = async () => jsonResponse({
      authRequired: false,
      authenticated: false,
      testMode: true,
      isAdmin: false,
      role: 'operations',
      username: 'dsh-test-user',
    })
    await expect(fetchExternalSession({ cookie: 'sso=abc' }, { ...config, method: 'GET' }, stub))
      .resolves.toEqual({ username: 'dsh-test-user', isAdmin: false, roles: ['operations'] })
  })

  it('distinguishes explicit unauthenticated (401/403) from unavailable (5xx, network error)', async () => {
    const unauthorized: FetchLike = async () => jsonResponse({ error: 'nope' }, 401)
    const e401 = await fetchExternalSession({ cookie: 'sso=abc' }, { ...config, method: 'GET' }, unauthorized).catch((e: unknown) => e)
    expect(isExternalUnauthenticated(e401)).toBe(true)

    const forbidden: FetchLike = async () => jsonResponse({ error: 'nope' }, 403)
    const e403 = await fetchExternalSession({ cookie: 'sso=abc' }, { ...config, method: 'GET' }, forbidden).catch((e: unknown) => e)
    expect(isExternalUnauthenticated(e403)).toBe(true)

    const serverError: FetchLike = async () => jsonResponse({ error: 'boom' }, 503)
    const e503 = await fetchExternalSession({ cookie: 'sso=abc' }, { ...config, method: 'GET' }, serverError).catch((e: unknown) => e)
    expect(isExternalUnauthenticated(e503)).toBe(false)

    const down: FetchLike = async () => { throw new Error('network down') }
    const enet = await fetchExternalSession({ cookie: 'sso=abc' }, { ...config, method: 'GET' }, down).catch((e: unknown) => e)
    expect(isExternalUnauthenticated(enet)).toBe(false)
  })
})
