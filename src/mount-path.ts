/**
 * Reverse-proxy mount-prefix awareness for server-emitted redirects.
 *
 * DSH is often published under a sub-path (`https://host/dsh/`) with nginx or
 * openresty stripping the prefix before `proxy_pass`. The plugin then sees the
 * stripped request and cannot tell where the browser actually is, so every
 * absolute `Location: /login` would send the browser to the site root instead
 * of the plugin. The standard `X-Forwarded-Prefix` header is the only signal
 * available; honour it when it is present and well-formed.
 */
import type { IncomingMessage } from 'node:http'

/** Header the reverse proxy sets to publish its stripped path prefix. */
const PREFIX_HEADER = 'x-forwarded-prefix'

/**
 * Normalize a configured mount prefix to `''` (root) or `/seg[/seg...]`.
 * A prefix that is not rooted, or that carries traversal, is rejected to `''`
 * so a misconfigured value can never rewrite every URL on the page.
 * @param value - raw configured prefix (config field or environment variable).
 * @returns a usable prefix without a trailing slash, or '' for the site root.
 */
export function normalizeBasePath(value: string | undefined): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed === '' || trimmed === '/') return ''
  if (!trimmed.startsWith('/') || trimmed.includes('..')) return ''
  return trimmed.replace(/\/+$/, '')
}

/**
 * Effective mount prefix for this request: the configured `webBasePath` wins,
 * then the reverse proxy's `X-Forwarded-Prefix`, else the site root.
 * @param req - inbound request whose headers may carry X-Forwarded-Prefix.
 * @param configuredBasePath - explicit `webBasePath` config; wins when set.
 * @returns normalized prefix without a trailing slash ('' for the site root).
 */
export function mountPrefix(req: IncomingMessage, configuredBasePath = ''): string {
  const configured = normalizeBasePath(configuredBasePath)
  if (configured !== '') return configured
  const raw = req.headers[PREFIX_HEADER]
  const value = Array.isArray(raw) ? raw[0] : raw
  if (typeof value !== 'string') return ''
  return normalizeBasePath(value)
}

/**
 * Built-in login route for this request, honouring the configured mount
 * prefix first and a reverse proxy's `X-Forwarded-Prefix` second.
 * @param req - inbound request whose headers may carry X-Forwarded-Prefix.
 * @param configuredBasePath - explicit `webBasePath` config; wins when set.
 * @returns an absolute plugin-local path such as `/dsh/login`, or `/login`.
 */
export function loginPath(req: IncomingMessage, configuredBasePath = ''): string {
  return `${mountPrefix(req, configuredBasePath)}/login`
}

/**
 * Inject the mount prefix as a page-global so the client half can prefix every
 * request it makes (`window.__DSH_LOGIN_BASE__`). Kept alongside the existing
 * admin flag script so both land at the end of <head> before app boot.
 * @param html - rendered index document.
 * @param basePath - normalized mount prefix ('' for the site root).
 * @returns the document with the prefix script inserted.
 */
export function withBasePathVar(html: string, basePath: string): string {
  const prefix = normalizeBasePath(basePath)
  const script = `<script>try{window.__DSH_LOGIN_BASE__=${JSON.stringify(prefix)}}catch(e){}</script>`
  const headEnd = html.indexOf('</head>')
  if (headEnd >= 0) return html.slice(0, headEnd) + script + html.slice(headEnd)
  const bodyEnd = html.indexOf('</body>')
  if (bodyEnd >= 0) return html.slice(0, bodyEnd) + script + html.slice(bodyEnd)
  return script + html
}
