/**
 * 插件对外 HTTP API（给其他插件的前端/脚本调用）。
 *
 * 独立命名空间 `/api/dsh-login/v1/*`，以 exact 路由 + `auth: 'anonymous'`
 * 挂到 DSH 主端口的 webserver 上：
 *  - 不会落进 dsh-login 的 fallback 网关，匿名请求也不会被 302 到登录页，
 *    而是直接拿到 `authenticated: false` 的结构化结果；
 *  - 只读、无状态变更，不提供登录/登出/用户管理等写操作；
 *  - 响应禁止缓存（no-store）并按 Cookie 区分（Vary: Cookie），
 *    绝不下发 dsh_session、外部 Cookie 或密码相关字段。
 *
 * 判定口径与 `ctx.get('dshLoginAuth').whoami()` 完全一致：配置了外部认证
 * 接口时每次请求都实时校验（由 whoami 实现），本地用户库模式只看本地会话。
 */
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { ServerResponse } from 'node:http'
import type { DshLoginAuthService } from './web-auth.ts'
import { deriveCapabilities } from './capabilities.ts'
import { sendJson } from './http-json.ts'

/** 插件 API 契约版本，响应体 `apiVersion` 字段固定回显。 */
export const PLUGIN_API_VERSION = 1

/** 插件 API 路由依赖：只需可解析登录态的服务。 */
export interface PluginApiDeps {
  auth: Pick<DshLoginAuthService, 'whoami'>
}

/** 禁止缓存、按 Cookie 区分缓存键。 */
function noStore(res: ServerResponse): void {
  res.setHeader('cache-control', 'no-store')
  res.setHeader('vary', 'cookie')
}

/** 非 GET 请求统一返回 405。 */
function methodNotAllowed(res: ServerResponse): void {
  res.setHeader('allow', 'GET')
  sendJson(res, 405, { apiVersion: PLUGIN_API_VERSION, error: 'method not allowed' })
}

/**
 * 创建插件 API 路由。
 * @param deps - 依赖注入（登录态解析服务）。
 * @returns exact 路由列表（调用方以 `auth: 'anonymous'` 注册到 webServer）。
 */
export function createPluginApiRoutes(deps: PluginApiDeps): WebRoute[] {
  const session: WebRoute = {
    kind: 'exact',
    path: '/api/dsh-login/v1/session',
    handler: async (req, res) => {
      noStore(res)
      if (req.method !== 'GET') return methodNotAllowed(res)
      const result = await deps.auth.whoami(req.headers)
      sendJson(res, 200, { apiVersion: PLUGIN_API_VERSION, ...result })
    },
  }

  const capabilities: WebRoute = {
    kind: 'exact',
    path: '/api/dsh-login/v1/capabilities',
    handler: async (req, res) => {
      noStore(res)
      if (req.method !== 'GET') return methodNotAllowed(res)
      const result = await deps.auth.whoami(req.headers)
      // 匿名或无法判定时不给能力集（null），调用方先看 authenticated/state。
      const caps = result.user === null
        ? null
        : deriveCapabilities({ username: result.user.username, isAdmin: result.user.isAdmin })
      sendJson(res, 200, { apiVersion: PLUGIN_API_VERSION, ...result, capabilities: caps })
    },
  }

  return [session, capabilities]
}
