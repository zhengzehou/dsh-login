# API Surface

Auth routes are exact-path WebRoutes on `ctx.webServer` (cookie-authenticated,
8KB JSON body cap). The `/api` carrier is a prefix route + two WS upgrade
paths registered by the connection child plugin.

## Routes
| Method | Path | Auth | Behavior |
|---|---|---|---|
| GET | `/login` | none | HTML login page; admin-bootstrap setup form if no users exist |
| POST | `/api/auth/setup` | only while user store empty | Body `{username,password}` → create forced-admin + login; 403 once any user exists |
| POST | `/api/auth/login` | none | Body `{username,password}` → verify vs UserStore → session cookie + `lastLoginAt` stamp; 401 invalid; 500 no users |
| POST | `/api/auth/logout` | session cookie (optional) | Revoke token, clear cookie |
| GET | `/logout` | none | Same revocation + cookie clear, 302 `/login` (link-friendly) |
| GET | `/api/auth/me` | session cookie | `{username,isAdmin}`; admins also get `usersSidebarVisible` (侧边栏显示 flag, default true); 401 without session |
| GET/POST | `/api/auth/admin/users` | admin | GET list (`{users:[{username,isAdmin,lastLoginAt(null=never),disabled,onlineSessions}]}`); POST create `{username,password,isAdmin?}` (409 exists, 401/403 gate) |
| POST | `/api/auth/admin/users/password` | admin | `{username,password}` → reset (404 unknown user) |
| POST | `/api/auth/admin/users/disable` | admin | `{username,disabled:boolean}` → disable blocks login + revokes sessions; 409 last enabled admin |
| POST | `/api/auth/admin/users/remove` | admin | `{username}` → remove; 409 refuses the last admin |
| GET/POST/DELETE | `/api/auth/admin/hosts` | admin | TrustedHosts registry list/add/remove (`{host}`) |
| GET/POST | `/api/auth/admin/settings/default-workspace` | admin | 默认用户工作空间 toggle (`{enabled}` → `{ok,enabled}`; 400 non-boolean) |
| GET/POST | `/api/auth/admin/settings/remote-web-ui-compat` | admin | remote-web-ui 兼容 toggle (`{ok,enabled,applied}`; `applied`=ok/skipped/unregistered) |
| GET/POST | `/api/auth/admin/settings/sidebar` | admin | 侧边栏显示 toggle — whether 用户管理 shows in the MAIN-page sidebar (icon + main-panel seat; settings section unaffected) (`{enabled}` → `{ok,enabled}`; persisted `settings-sidebar.json`, default on; 400 non-boolean) |
| ANY | `/api` (prefix) | host trust + `dsh_session` cookie | Carrier takeover: 403 untrusted host, 401 no session, 426 plain GET on event paths, 403 non-allowed method (non-admin), per-user dispatch otherwise |
| WS | `/api/events.mux`, `/api/events.host` | host trust + cookie on upgrade | Per-user, ownership-filtered downlinks |

No standalone `/admin` page anymore: user management ships inside the GUI
settings panel (设置-用户管理 for admins, 账户 for ordinary users) via the
browser bundle's settings section (`src/settings-panel.client.js`, appended to
`dist/client.js` by `scripts/build-client.mjs`; theme via `--dsw-alias-*`
tokens; identity picked from `/api/auth/me` at client apply). The settings
section registration is the fixed single entry (admin → 用户管理 order 25,
ordinary → 账户 order 25). The 侧边栏显示 flag instead gates a MAIN-page
sidebar entry, registered only for admins: `sidebar.panellist`
(`dsh-login-users`, order 20, `users.nav` label, `UsersPanelIcon` SVG) + a
`main` seat keyed `dsh-login-users` rendering the full UsersPanel; the
switch card inside the settings 用户管理 panel (un)registers both live.

## GET/HEAD fallback (gateway)
`dsh_session` cookie required: 302 `/login` unauthenticated; else static dist
served verbatim (no injected widgets — logout lives in the settings panel);
other methods 405.

## External login info API (option A)
`authApiUrl` defaults to the same-site path `/webapi/api/v1/dsh/auth/status`;
relative paths are resolved by `resolveAuthUrl(raw, origin)` against the
request origin (`originFromRequest`, honouring `x-forwarded-proto`). An empty
string restores local verification. `localAuth` (default `false`, env
`DSH_LOGIN_LOCAL_AUTH`) when `true` skips the external auth API entirely:
`src/index.ts` builds no `external` configs, clears `loginRedirectUrl`, so
`/login`/`/api/auth/login`/`/api/auth/setup` and the gateway all run pure local
user-store mode even when `authApiUrl` is set.
When `config.authApiUrl` is non-empty, `POST /api/auth/login` calls that
endpoint server-side (`src/external-auth.ts`) instead of `UserStore.verify`.
Failure → `401 {error:'external authentication failed', redirectUrl?}`; no
cookie is issued. Success → same `SessionStore.create` + `dsh_session` cookie
as local mode, so every downstream gate is unchanged. `/api/auth/setup` is
disabled (403) in this mode and `/login` never renders the setup form.
`loginRedirectUrl` (default `http://localhost:5173/databuff/`; empty = `/login`)
also drives the gateway's 302 for unauthenticated page requests. External usernames are normalized by
`normalizeExternalUsername()` to `[A-Za-z0-9_-]{1,32}` (hash suffix for unsafe
names) because they key ownership + workspace sandboxes.

### Cookie 模式 (`authApiCookieMode`, 默认 `true`)
Embedded scenario: no login form. On a missing local session the gateway
forwards the browser `cookie` header to `authApiUrl` via
`fetchExternalSession()` (method `authApiCheckMethod`, default GET; extra
headers from `authApiForwardHeaders`). A 2xx JSON response with a username
mints `dsh_session` on the served page and the request proceeds; later requests
never re-check. Any failure → 302 to `loginRedirectUrl`, no cookie issued.
`authApiMethod` remains the credential-mode method and is unused here.
Page rendering injects `withAdminLocalStorageFlag()` (`src/gateway.ts`): admin
sessions write `localStorage.dsh_admin="zmzAdmin"` before `</head>`, ordinary
sessions remove it. Marker is a frontend hint only; gates still read the
server-side session.

Env overrides: `src/env-config.ts#applyEnvOverrides()` runs at plugin apply;
`DSH_LOGIN_*` variables beat `cordis.yml` for all fields above. Explicit empty
URL disables external mode; invalid numbers/booleans fall back to config.

## Cookie
`dsh_session=<hex64>`; HttpOnly; SameSite=Strict; Path=/; Max-Age=sessionTtl.

## Status codes
400 bad JSON/body; 401 missing/invalid session or credentials; 403 setup after
users exist / non-admin on admin routes / forbidden wire method or host;
404 unknown user or missing apiProxy; 405 non-GET/HEAD on fallback; 409 user
exists or last-admin removal; 426 plain GET on event paths; 500 no users
configured / store failure.
