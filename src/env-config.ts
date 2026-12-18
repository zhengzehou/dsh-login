/**
 * 运行时环境变量覆盖（方案 A / Cookie 模式的部署便捷层）。
 *
 * `cordis.yml` 里的配置仍是默认值；本模块在插件 apply 时读取 `DSH_LOGIN_*`
 * 环境变量，只覆盖外部登录相关的字段。这样改接口地址、token 或跳转地址
 * 只需改环境变量并重启 DSH，不必编辑插件配置或重新构建插件。
 *
 * 环境变量优先级高于 cordis.yml；变量显式设为空字符串表示"覆盖为空"，
 * 例如 `DSH_LOGIN_AUTH_API_URL=''` 会退回本地用户库校验。
 */
import type { Config } from './config.ts'

/** 环境变量名；集中在此，便于文档与测试引用。 */
export const ENV_KEYS = {
  authApiUrl: 'DSH_LOGIN_AUTH_API_URL',
  localAuth: 'DSH_LOGIN_LOCAL_AUTH',
  authApiLocalhostUrl: 'DSH_LOGIN_AUTH_API_LOCALHOST_URL',
  authApiMethod: 'DSH_LOGIN_AUTH_API_METHOD',
  authApiToken: 'DSH_LOGIN_AUTH_API_TOKEN',
  authApiForwardHeaders: 'DSH_LOGIN_AUTH_API_FORWARD_HEADERS',
  authApiTimeoutMs: 'DSH_LOGIN_AUTH_API_TIMEOUT_MS',
  authApiUserField: 'DSH_LOGIN_AUTH_API_USER_FIELD',
  authApiAdminField: 'DSH_LOGIN_AUTH_API_ADMIN_FIELD',
  authApiAdminRoles: 'DSH_LOGIN_AUTH_API_ADMIN_ROLES',
  authApiCookieMode: 'DSH_LOGIN_AUTH_API_COOKIE_MODE',
  authApiCheckMethod: 'DSH_LOGIN_AUTH_API_CHECK_METHOD',
  authApiRealtimeCheck: 'DSH_LOGIN_AUTH_API_REALTIME_CHECK',
  authApiFailClosed: 'DSH_LOGIN_AUTH_API_FAIL_CLOSED',
  loginRedirectUrl: 'DSH_LOGIN_LOGIN_REDIRECT_URL',
  webBasePath: 'DSH_LOGIN_WEB_BASE_PATH',
} as const

type Env = Readonly<Record<string, string | undefined>>

/** 读取环境变量；undefined 表示未设置（此时保留配置值）。 */
function text(env: Env, key: string, trim = false): string | undefined {
  const value = env[key]
  if (value === undefined) return undefined
  return trim ? value.trim() : value
}

/** 逗号分隔列表；显式空串表示清空列表。 */
function list(env: Env, key: string, fallback: readonly string[]): string[] {
  const value = text(env, key)
  if (value === undefined) return [...fallback]
  return value.split(',').map(item => item.trim()).filter(item => item !== '')
}

/** 正整数；非法值忽略并保留配置值，避免误配导致所有请求超时。 */
function positiveInt(env: Env, key: string, fallback: number): number {
  const value = text(env, key, true)
  if (value === undefined) return fallback
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

/** 布尔；支持 true/false、1/0、yes/no、on/off（大小写不敏感）。 */
function bool(env: Env, key: string, fallback: boolean): boolean {
  const value = text(env, key, true)?.toLowerCase()
  if (value === undefined) return fallback
  if (value === '1' || value === 'true' || value === 'yes' || value === 'on') return true
  if (value === '0' || value === 'false' || value === 'no' || value === 'off') return false
  return fallback
}

/**
 * 返回覆盖后的配置副本；不修改传入对象，便于测试和热重载语义。
 */
export function applyEnvOverrides(config: Config, env: Env = process.env): Config {
  return {
    ...config,
    authApiUrl: text(env, ENV_KEYS.authApiUrl, true) ?? config.authApiUrl,
    localAuth: bool(env, ENV_KEYS.localAuth, config.localAuth),
    authApiLocalhostUrl: text(env, ENV_KEYS.authApiLocalhostUrl, true) ?? config.authApiLocalhostUrl,
    authApiMethod: text(env, ENV_KEYS.authApiMethod, true) ?? config.authApiMethod,
    authApiToken: text(env, ENV_KEYS.authApiToken) ?? config.authApiToken,
    authApiForwardHeaders: list(env, ENV_KEYS.authApiForwardHeaders, config.authApiForwardHeaders),
    authApiTimeoutMs: positiveInt(env, ENV_KEYS.authApiTimeoutMs, config.authApiTimeoutMs),
    authApiUserField: text(env, ENV_KEYS.authApiUserField, true) ?? config.authApiUserField,
    authApiAdminField: text(env, ENV_KEYS.authApiAdminField, true) ?? config.authApiAdminField,
    authApiAdminRoles: list(env, ENV_KEYS.authApiAdminRoles, config.authApiAdminRoles),
    authApiCookieMode: bool(env, ENV_KEYS.authApiCookieMode, config.authApiCookieMode),
    authApiCheckMethod: text(env, ENV_KEYS.authApiCheckMethod, true) ?? config.authApiCheckMethod,
    authApiRealtimeCheck: bool(env, ENV_KEYS.authApiRealtimeCheck, config.authApiRealtimeCheck),
    authApiFailClosed: bool(env, ENV_KEYS.authApiFailClosed, config.authApiFailClosed),
    loginRedirectUrl: text(env, ENV_KEYS.loginRedirectUrl, true) ?? config.loginRedirectUrl,
    webBasePath: text(env, ENV_KEYS.webBasePath, true) ?? config.webBasePath,
  }
}
