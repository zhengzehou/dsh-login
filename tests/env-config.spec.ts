import { describe, expect, it } from 'vitest'
import { applyEnvOverrides, ENV_KEYS } from '../src/env-config.ts'
import { Config as ConfigSchema, type Config } from '../src/config.ts'

const base: Config = {
  password: 'DSH_LOGIN_PASSWORD',
  distIndex: '',
  dataDir: '',
  sessionTtl: 3600,
  enabled: true,
  takeOverWebRuntime: true,
  trustedHosts: [],
  autoTrustHosts: true,
  defaultWorkspace: true,
  workspaceRoot: '',
  remoteWebUiCompat: true,
  remoteWebUiPublicBaseUrl: '',
  quietDenials: true,
  apiBridgeAuth: true,
  uiRoleGate: true,
  authApiUrl: 'https://default.example.com/login',
  localAuth: false,
  authApiLocalhostUrl: '',
  authApiMethod: 'POST',
  authApiToken: 'default-token',
  authApiForwardHeaders: ['x-default'],
  authApiTimeoutMs: 5000,
  authApiUserField: 'username',
  authApiAuthenticatedField: 'authenticated',
  authApiAdminField: 'isAdmin',
  authApiAdminRoles: ['admin'],
  loginRedirectUrl: '/login',
  authApiCookieMode: false,
  authApiCheckMethod: 'GET',
  authApiRealtimeCheck: true,
  authApiFailClosed: true,
  webBasePath: '',
}

describe('Config defaults', () => {
  it('defaults to the same-site auth status endpoint with localAuth off', () => {
    const defaults = ConfigSchema({ password: 'DSH_LOGIN_PASSWORD' })
    expect(defaults.authApiUrl).toBe('/webapi/api/v1/dsh/auth/status')
    expect(defaults.localAuth).toBe(false)
  })
})

describe('applyEnvOverrides', () => {
  it('keeps every configured value when no variables are set', () => {
    expect(applyEnvOverrides(base, {})).toEqual(base)
  })

  it('overrides URL, token, redirect, cookie mode and check method', () => {
    const result = applyEnvOverrides(base, {
      [ENV_KEYS.authApiUrl]: ' https://sso.example.com/check ',
      [ENV_KEYS.authApiToken]: 'secret-token',
      [ENV_KEYS.loginRedirectUrl]: 'https://sso.example.com/login',
      [ENV_KEYS.authApiCookieMode]: 'TRUE',
      [ENV_KEYS.authApiCheckMethod]: 'post',
    })
    expect(result.authApiUrl).toBe('https://sso.example.com/check')
    expect(result.authApiToken).toBe('secret-token')
    expect(result.loginRedirectUrl).toBe('https://sso.example.com/login')
    expect(result.authApiCookieMode).toBe(true)
    expect(result.authApiCheckMethod).toBe('post')
    // 未被覆盖的字段保持原值
    expect(result.sessionTtl).toBe(base.sessionTtl)
  })

  it('lets an explicit empty URL disable external mode', () => {
    expect(applyEnvOverrides(base, { [ENV_KEYS.authApiUrl]: '' }).authApiUrl).toBe('')
  })

  it('toggles local user validation directly via DSH_LOGIN_LOCAL_AUTH', () => {
    expect(ENV_KEYS.localAuth).toBe('DSH_LOGIN_LOCAL_AUTH')
    expect(applyEnvOverrides(base, { [ENV_KEYS.localAuth]: 'true' }).localAuth).toBe(true)
    expect(applyEnvOverrides(base, { [ENV_KEYS.localAuth]: 'on' }).localAuth).toBe(true)
    expect(applyEnvOverrides({ ...base, localAuth: true }, { [ENV_KEYS.localAuth]: 'false' }).localAuth).toBe(false)
    expect(applyEnvOverrides({ ...base, localAuth: true }, { [ENV_KEYS.localAuth]: 'maybe' }).localAuth).toBe(true)
  })

  it('overrides the loopback-only endpoint independently of the primary one', () => {
    const result = applyEnvOverrides(base, {
      [ENV_KEYS.authApiLocalhostUrl]: ' http://localhost:5173/webapi/api/v1/dsh/auth/status ',
    })
    expect(result.authApiLocalhostUrl).toBe('http://localhost:5173/webapi/api/v1/dsh/auth/status')
    expect(result.authApiUrl).toBe(base.authApiUrl)
    expect(applyEnvOverrides(base, { [ENV_KEYS.authApiLocalhostUrl]: '' }).authApiLocalhostUrl).toBe('')
  })

  it('parses comma-separated lists and lets an empty value clear them', () => {
    const parsed = applyEnvOverrides(base, {
      [ENV_KEYS.authApiForwardHeaders]: ' authorization, cookie , ,',
      [ENV_KEYS.authApiAdminRoles]: 'admin, superadmin',
    })
    expect(parsed.authApiForwardHeaders).toEqual(['authorization', 'cookie'])
    expect(parsed.authApiAdminRoles).toEqual(['admin', 'superadmin'])

    const cleared = applyEnvOverrides(base, { [ENV_KEYS.authApiAdminRoles]: '' })
    expect(cleared.authApiAdminRoles).toEqual([])
  })

  it('accepts positive timeouts and ignores invalid ones', () => {
    expect(applyEnvOverrides(base, { [ENV_KEYS.authApiTimeoutMs]: '2500' }).authApiTimeoutMs).toBe(2500)
    expect(applyEnvOverrides(base, { [ENV_KEYS.authApiTimeoutMs]: 'abc' }).authApiTimeoutMs).toBe(5000)
    expect(applyEnvOverrides(base, { [ENV_KEYS.authApiTimeoutMs]: '0' }).authApiTimeoutMs).toBe(5000)
  })

  it('falls back on unknown boolean values', () => {
    expect(applyEnvOverrides(base, { [ENV_KEYS.authApiCookieMode]: 'maybe' }).authApiCookieMode).toBe(false)
    expect(applyEnvOverrides(base, { [ENV_KEYS.authApiCookieMode]: 'off' }).authApiCookieMode).toBe(false)
    expect(applyEnvOverrides({ ...base, authApiCookieMode: true }, { [ENV_KEYS.authApiCookieMode]: 'no' }).authApiCookieMode).toBe(false)
  })

  it('overrides realtime role check and fail-closed policy', () => {
    const result = applyEnvOverrides(base, {
      [ENV_KEYS.authApiRealtimeCheck]: 'OFF',
      [ENV_KEYS.authApiFailClosed]: 'false',
    })
    expect(result.authApiRealtimeCheck).toBe(false)
    expect(result.authApiFailClosed).toBe(false)
    const enabled = applyEnvOverrides(base, {
      [ENV_KEYS.authApiRealtimeCheck]: 'yes',
      [ENV_KEYS.authApiFailClosed]: '1',
    })
    expect(enabled.authApiRealtimeCheck).toBe(true)
    expect(enabled.authApiFailClosed).toBe(true)
  })
})
