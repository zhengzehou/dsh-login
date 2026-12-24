// src/index.ts
import { join as join5 } from "node:path";
import { credentialRef } from "@deepseek-ai/dsh-credentials";

// src/config.ts
import z from "@deepseek-ai/schemastery";
var Config = z.object({
  password: z.string().required(),
  distIndex: z.string().default(""),
  dataDir: z.string().default(""),
  sessionTtl: z.natural().default(604800),
  enabled: z.boolean().default(true),
  takeOverWebRuntime: z.boolean().default(true),
  trustedHosts: z.array(String).default([]),
  autoTrustHosts: z.boolean().default(true),
  defaultWorkspace: z.boolean().default(true),
  workspaceRoot: z.string().default(""),
  remoteWebUiCompat: z.boolean().default(true),
  remoteWebUiPublicBaseUrl: z.string().default(""),
  quietDenials: z.boolean().default(true),
  apiBridgeAuth: z.boolean().default(true),
  uiRoleGate: z.boolean().default(true),
  authApiUrl: z.string().default("/webapi/api/v1/dsh/auth/status"),
  localAuth: z.boolean().default(false),
  authApiLocalhostUrl: z.string().default(""),
  authApiMethod: z.string().default("POST"),
  authApiToken: z.string().default(""),
  authApiForwardHeaders: z.array(String).default([]),
  authApiTimeoutMs: z.natural().default(5e3),
  authApiUserField: z.string().default("username"),
  authApiAdminField: z.string().default("isAdmin"),
  authApiAdminRoles: z.array(String).default(["admin"]),
  loginRedirectUrl: z.string().default(""),
  authApiCookieMode: z.boolean().default(true),
  authApiCheckMethod: z.string().default("GET"),
  authApiRealtimeCheck: z.boolean().default(true),
  authApiFailClosed: z.boolean().default(true),
  webBasePath: z.string().default("")
});

// src/session.ts
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
var SAVE_DEBOUNCE_MS = 200;
var SessionStore = class {
  constructor(ttlSeconds, filePath) {
    this.ttlSeconds = ttlSeconds;
    this.filePath = filePath;
    if (filePath !== void 0) this.load();
  }
  ttlSeconds;
  filePath;
  store = /* @__PURE__ */ new Map();
  saveTimer;
  saving = Promise.resolve();
  sharedState;
  unsubscribeState;
  /** Generate a 32-byte random token for `user` with its admin flag. */
  create(user, isAdmin) {
    const token = randomBytes(32).toString("hex");
    const createdAt = Date.now();
    const session = { token, user, isAdmin, createdAt, expiresAt: createdAt + this.ttlSeconds * 1e3 };
    this.store.set(token, session);
    this.persistSet(token, session);
    return session;
  }
  /** Return the live session for a token, or undefined. */
  verify(token) {
    if (token.length === 0) return void 0;
    const session = this.store.get(token);
    if (session === void 0) return void 0;
    if (Date.now() > session.expiresAt) {
      this.store.delete(token);
      this.persistDelete(token);
      return void 0;
    }
    return session;
  }
  /** Remove a session. Revoking an unknown token is a no-op. */
  revoke(token) {
    if (this.store.delete(token)) this.persistDelete(token);
  }
  /**
   * Revoke every live session belonging to `user` (user removal or password
   * change). Returns the number of sessions removed.
   */
  revokeAllFor(user) {
    let removed = 0;
    for (const [token, session] of this.store) {
      if (session.user === user) {
        this.store.delete(token);
        removed++;
      }
    }
    if (removed > 0) {
      if (this.sharedState !== void 0) {
        this.sharedState.removeWhere("sessions", (value) => isSession(value) && value.user === user);
      } else {
        this.scheduleSave();
      }
    }
    return removed;
  }
  /**
   * Count live (unexpired) sessions per username. Used by the admin user
   * list to report online status; expired entries are swept along the way.
   */
  onlineCounts() {
    const counts = /* @__PURE__ */ new Map();
    const now = Date.now();
    const expired = [];
    for (const [token, session] of this.store) {
      if (now > session.expiresAt) {
        this.store.delete(token);
        expired.push(token);
        continue;
      }
      counts.set(session.user, (counts.get(session.user) ?? 0) + 1);
    }
    for (const token of expired) this.persistDelete(token);
    return counts;
  }
  /** Remove all expired sessions. */
  cleanup() {
    const now = Date.now();
    const expired = [];
    for (const [token, session] of this.store) {
      if (now > session.expiresAt) {
        this.store.delete(token);
        expired.push(token);
      }
    }
    for (const token of expired) this.persistDelete(token);
  }
  /** Force the pending save; resolves when the queued write settled (teardown). */
  async flush() {
    if (this.sharedState !== void 0) return this.sharedState.flush();
    if (this.saveTimer !== void 0) {
      clearTimeout(this.saveTimer);
      this.saveTimer = void 0;
    }
    await this.saving;
    await this.writeNow();
  }
  /** Snapshot used to seed shared database state during a backend switch. */
  snapshot() {
    return Object.fromEntries(this.store);
  }
  /** Make the shared database authoritative, retaining the file-loaded state only as migration input. */
  attachSharedState(state) {
    this.unsubscribeState?.();
    this.sharedState = state;
    this.replaceFromState(state.read("sessions"));
    this.unsubscribeState = state.subscribe("sessions", (values) => this.replaceFromState(values));
  }
  replaceFromState(values) {
    this.store.clear();
    const now = Date.now();
    for (const [key, value] of Object.entries(values)) {
      if (!isSession(value) || value.token !== key || now > value.expiresAt) continue;
      this.store.set(key, value);
    }
  }
  persistSet(token, session) {
    if (this.sharedState !== void 0) this.sharedState.set("sessions", token, session);
    else this.scheduleSave();
  }
  persistDelete(token) {
    if (this.sharedState !== void 0) this.sharedState.delete("sessions", token);
    else this.scheduleSave();
  }
  load() {
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw);
      const list2 = Array.isArray(parsed) ? parsed : [];
      const now = Date.now();
      for (const entry of list2) {
        if (typeof entry !== "object" || entry === null) continue;
        const s = entry;
        if (typeof s.token !== "string" || typeof s.user !== "string" || typeof s.isAdmin !== "boolean") continue;
        if (typeof s.createdAt !== "number" || typeof s.expiresAt !== "number") continue;
        if (now > s.expiresAt) continue;
        this.store.set(s.token, { token: s.token, user: s.user, isAdmin: s.isAdmin, createdAt: s.createdAt, expiresAt: s.expiresAt });
      }
    } catch {
    }
  }
  scheduleSave() {
    if (this.sharedState !== void 0 || this.filePath === void 0 || this.saveTimer !== void 0) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = void 0;
      this.saving = this.writeNow();
    }, SAVE_DEBOUNCE_MS);
  }
  async writeNow() {
    if (this.filePath === void 0) return;
    try {
      await mkdir(dirname(this.filePath), { recursive: true });
      await writeFile(this.filePath, `${JSON.stringify([...this.store.values()])}
`, { encoding: "utf8", mode: 384 });
    } catch {
    }
  }
};
function isSession(value) {
  if (typeof value !== "object" || value === null) return false;
  const session = value;
  return typeof session.token === "string" && typeof session.user === "string" && typeof session.isAdmin === "boolean" && typeof session.createdAt === "number" && typeof session.expiresAt === "number";
}

// src/users.ts
import { randomBytes as randomBytes2, scryptSync, timingSafeEqual } from "node:crypto";
var USERNAME_PATTERN = /^[a-zA-Z0-9_-]{1,32}$/;
var KEY_LEN = 64;
function hashPassword(password, saltHex) {
  return scryptSync(password, Buffer.from(saltHex, "hex"), KEY_LEN).toString("hex");
}
function constantTimeEqualHex(a, b) {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}
var UserStore = class {
  constructor(credentials, ref) {
    this.credentials = credentials;
    this.ref = ref;
  }
  credentials;
  ref;
  async list() {
    const resolved = await this.credentials.resolve(this.ref);
    if (resolved === void 0) return [];
    try {
      const parsed = JSON.parse(resolved.value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  async isEmpty() {
    return (await this.list()).length === 0;
  }
  async create(username, password, isAdmin) {
    if (!USERNAME_PATTERN.test(username)) throw new Error("invalid username");
    if (password.length === 0) throw new Error("password must not be empty");
    const records = await this.list();
    if (records.some((u) => u.username === username)) throw new Error(`user "${username}" already exists`);
    const salt = randomBytes2(16).toString("hex");
    const record = {
      username,
      salt,
      hash: hashPassword(password, salt),
      isAdmin: records.length === 0 ? true : isAdmin,
      createdAt: Date.now()
    };
    await this.credentials.set(this.ref, JSON.stringify([...records, record]));
    return record;
  }
  async verify(username, password) {
    const record = (await this.list()).find((u) => u.username === username);
    if (record === void 0) return void 0;
    if (record.disabled === true || record.external === true) return void 0;
    return constantTimeEqualHex(hashPassword(password, record.salt), record.hash) ? record : void 0;
  }
  /**
   * Register (or refresh) an identity returned by the external auth API so it
   * appears in the admin account list. Existing non-external accounts are left
   * untouched except for the audit stamp; an external account's `isAdmin` is
   * refreshed from the API (the API is authoritative for roles). Disabled
   * records are rejected so a locally disabled account stays out even when
   * the external system still says yes.
   *
   * @returns undefined when the account is disabled; otherwise the record.
   */
  async upsertExternal(username, isAdmin) {
    if (!USERNAME_PATTERN.test(username)) throw new Error("invalid username");
    const records = await this.list();
    const existing = records.find((u) => u.username === username);
    if (existing !== void 0) {
      if (existing.disabled === true) return void 0;
      if (existing.external === true) existing.isAdmin = isAdmin;
      existing.lastLoginAt = Date.now();
      await this.credentials.set(this.ref, JSON.stringify(records));
      return existing;
    }
    const salt = randomBytes2(16).toString("hex");
    const record = {
      username,
      salt,
      // 32 字节随机密码的哈希：任何人（包括管理员）都无法用本地密码登录。
      hash: hashPassword(randomBytes2(32).toString("hex"), salt),
      isAdmin,
      external: true,
      createdAt: Date.now(),
      lastLoginAt: Date.now()
    };
    await this.credentials.set(this.ref, JSON.stringify([...records, record]));
    return record;
  }
  /**
   * Set or clear the disabled flag for `username`. The caller (admin API)
   * owns the last-enabled-admin guard and session revocation.
   */
  async setDisabled(username, disabled) {
    const records = await this.list();
    const record = records.find((u) => u.username === username);
    if (record === void 0) throw new Error(`unknown user "${username}"`);
    if (disabled) record.disabled = true;
    else delete record.disabled;
    await this.credentials.set(this.ref, JSON.stringify(records));
  }
  /**
   * Stamp `lastLoginAt` for a verified login. Best-effort audit field:
   * unknown users are a silent no-op so this can never fail a login.
   */
  async touchLastLogin(username) {
    const records = await this.list();
    const record = records.find((u) => u.username === username);
    if (record === void 0) return;
    record.lastLoginAt = Date.now();
    await this.credentials.set(this.ref, JSON.stringify(records));
  }
  async setPassword(username, password) {
    if (password.length === 0) throw new Error("password must not be empty");
    const records = await this.list();
    const record = records.find((u) => u.username === username);
    if (record === void 0) throw new Error(`unknown user "${username}"`);
    record.salt = randomBytes2(16).toString("hex");
    record.hash = hashPassword(password, record.salt);
    await this.credentials.set(this.ref, JSON.stringify(records));
  }
  async remove(username) {
    const records = await this.list();
    const next = records.filter((u) => u.username !== username);
    if (next.length === records.length) throw new Error(`unknown user "${username}"`);
    await this.credentials.set(this.ref, JSON.stringify(next));
  }
};

// src/ownership.ts
import { mkdir as mkdir2, writeFile as writeFile2 } from "node:fs/promises";
import { readFileSync as readFileSync2 } from "node:fs";
import { dirname as dirname2 } from "node:path";
var SAVE_DEBOUNCE_MS2 = 200;
var OwnershipIndex = class {
  constructor(filePath) {
    this.filePath = filePath;
    try {
      const raw = readFileSync2(filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed !== null && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string") this.map.set(k, v);
        }
      }
    } catch {
    }
  }
  filePath;
  map = /* @__PURE__ */ new Map();
  saveTimer;
  saving = Promise.resolve();
  sharedState;
  unsubscribeState;
  record(sessionId, username) {
    this.map.set(sessionId, username);
    if (this.sharedState !== void 0) this.sharedState.set("ownership", sessionId, username);
    else this.scheduleSave();
  }
  lookup(sessionId) {
    return this.map.get(sessionId);
  }
  has(sessionId) {
    return this.map.has(sessionId);
  }
  knownUsernames() {
    return new Set(this.map.values());
  }
  /** All recorded [sessionId, username] pairs (snapshot). */
  entries() {
    return [...this.map.entries()];
  }
  /** Snapshot used to seed shared database state during a backend switch. */
  snapshot() {
    return Object.fromEntries(this.map);
  }
  /** Make the shared database authoritative, retaining file state as migration input. */
  attachSharedState(state) {
    this.unsubscribeState?.();
    this.sharedState = state;
    this.replaceFromState(state.read("ownership"));
    this.unsubscribeState = state.subscribe("ownership", (values) => this.replaceFromState(values));
  }
  /** Force the pending save; resolves when the file write settled. */
  async flush() {
    if (this.sharedState !== void 0) return this.sharedState.flush();
    if (this.saveTimer !== void 0) {
      clearTimeout(this.saveTimer);
      this.saveTimer = void 0;
    }
    await this.saving;
    await this.writeNow();
  }
  replaceFromState(values) {
    this.map.clear();
    for (const [key, value] of Object.entries(values)) {
      if (typeof value === "string") this.map.set(key, value);
    }
  }
  scheduleSave() {
    if (this.sharedState !== void 0 || this.saveTimer !== void 0) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = void 0;
      this.saving = this.writeNow();
    }, SAVE_DEBOUNCE_MS2);
  }
  async writeNow() {
    try {
      await mkdir2(dirname2(this.filePath), { recursive: true });
      await writeFile2(this.filePath, `${JSON.stringify(Object.fromEntries(this.map))}
`, "utf8");
    } catch {
    }
  }
};

// src/hosts.ts
import { mkdir as mkdir3, writeFile as writeFile3 } from "node:fs/promises";
import { readFileSync as readFileSync3 } from "node:fs";
import { dirname as dirname3 } from "node:path";
var SAVE_DEBOUNCE_MS3 = 200;
var MAX_HOST_LENGTH = 255;
function canonicalAuthority(host) {
  let entryUrl;
  try {
    entryUrl = new URL(`http://${host}`);
  } catch {
    return void 0;
  }
  const port = entryUrl.port !== "" ? entryUrl.port : new URL(`https://${host}`).port;
  return port === "" ? entryUrl.hostname : `${entryUrl.hostname}:${port}`;
}
function isBareAuthority(host) {
  const c = canonicalAuthority(host);
  return c !== void 0 && c === host.toLowerCase() && host.length <= MAX_HOST_LENGTH;
}
function isLoopbackCanonical(authority) {
  const hostname = (authority.split(":")[0] ?? "").toLowerCase();
  if (hostname === "localhost") return true;
  if (hostname === "::1") return true;
  if (/^127\./.test(hostname)) return true;
  if (hostname === "0.0.0.0") return true;
  if (/^\[?::1\]?/.test(authority)) return true;
  return false;
}
var TrustedHosts = class {
  constructor(filePath) {
    this.filePath = filePath;
    try {
      const raw = readFileSync3(filePath, "utf8");
      const parsed = JSON.parse(raw);
      const entries = Array.isArray(parsed) ? parsed : parsed !== null && typeof parsed === "object" ? Object.keys(parsed) : [];
      for (const entry of entries) {
        if (typeof entry === "string") {
          const c = canonicalAuthority(entry);
          if (c !== void 0) this.set.add(c);
        }
      }
    } catch {
    }
  }
  filePath;
  set = /* @__PURE__ */ new Set();
  saveTimer;
  /** Tail of a single serialized write queue; writes never overlap. */
  saving = Promise.resolve();
  sharedState;
  unsubscribeState;
  /** Canonicalize an authority; undefined when not a bare authority. */
  canonicalize(host) {
    return canonicalAuthority(host);
  }
  /** Whether this authority is currently trusted (canonical comparison). */
  has(authority) {
    const c = canonicalAuthority(authority);
    return c !== void 0 && this.set.has(c);
  }
  /**
   * Add one (auto-learned) Host authority, skipping loopback, invalid and
   * non-bare inputs. Returns true when newly recorded. Idempotent.
   */
  learn(host) {
    if (!isBareAuthority(host)) return false;
    const c = canonicalAuthority(host);
    if (isLoopbackCanonical(c)) return false;
    if (this.set.has(c)) return false;
    this.set.add(c);
    this.persistAdd(c);
    return true;
  }
  /** Add a validated authority (admin manual add). Returns true when new. */
  add(authority) {
    if (!isBareAuthority(authority)) return false;
    const c = canonicalAuthority(authority);
    if (isLoopbackCanonical(c)) return false;
    if (this.set.has(c)) return false;
    this.set.add(c);
    this.persistAdd(c);
    return true;
  }
  /** Remove an authority; returns true when it existed. Idempotent. */
  remove(authority) {
    const c = canonicalAuthority(authority);
    const key = c ?? authority;
    const existed = this.set.delete(key);
    if (existed) {
      if (this.sharedState !== void 0) this.sharedState.delete("hosts", key);
      else this.scheduleSave();
    }
    return existed;
  }
  /** Snapshot of the currently trusted authorities. */
  list() {
    return [...this.set];
  }
  /** Snapshot used to seed shared database state during a backend switch. */
  snapshot() {
    return Object.fromEntries([...this.set].map((host) => [host, true]));
  }
  /** Make the shared database authoritative, retaining file state as migration input. */
  attachSharedState(state) {
    this.unsubscribeState?.();
    this.sharedState = state;
    this.replaceFromState(state.read("hosts"));
    this.unsubscribeState = state.subscribe("hosts", (values) => this.replaceFromState(values));
  }
  /** Force the pending save; resolves when the queued write settled. */
  async flush() {
    if (this.sharedState !== void 0) return this.sharedState.flush();
    if (this.saveTimer !== void 0) {
      clearTimeout(this.saveTimer);
      this.saveTimer = void 0;
    }
    this.saving = this.saving.then(() => this.writeNow());
    await this.saving;
  }
  replaceFromState(values) {
    this.set.clear();
    for (const [authority, enabled] of Object.entries(values)) {
      if (enabled !== true) continue;
      const canonical = canonicalAuthority(authority);
      if (canonical !== void 0) this.set.add(canonical);
    }
  }
  persistAdd(authority) {
    if (this.sharedState !== void 0) this.sharedState.set("hosts", authority, true);
    else this.scheduleSave();
  }
  scheduleSave() {
    if (this.sharedState !== void 0 || this.saveTimer !== void 0) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = void 0;
      this.saving = this.saving.then(() => this.writeNow());
    }, SAVE_DEBOUNCE_MS3);
  }
  async writeNow() {
    try {
      await mkdir3(dirname3(this.filePath), { recursive: true });
      await writeFile3(this.filePath, `${JSON.stringify(this.list())}
`, "utf8");
    } catch {
    }
  }
};

// src/boolean-setting.ts
import { mkdir as mkdir4, writeFile as writeFile4 } from "node:fs/promises";
import { readFileSync as readFileSync4 } from "node:fs";
import { dirname as dirname4 } from "node:path";
var SAVE_DEBOUNCE_MS4 = 200;
var BooleanSetting = class {
  constructor(filePath, initial, stateKey2 = "boolean-setting") {
    this.filePath = filePath;
    this.stateKey = stateKey2;
    this.enabled = initial;
    this.defaultEnabled = initial;
    try {
      const raw = readFileSync4(filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed !== null && typeof parsed === "object" && typeof parsed.enabled === "boolean") {
        this.enabled = parsed.enabled;
      }
    } catch {
    }
  }
  filePath;
  stateKey;
  enabled;
  defaultEnabled;
  saveTimer;
  /** Tail of a single serialized write queue; writes never overlap. */
  saving = Promise.resolve();
  sharedState;
  unsubscribeState;
  /** Whether the toggle is currently on. */
  get() {
    return this.enabled;
  }
  /** Set the flag and persist it (best-effort). Returns the new value. */
  set(enabled) {
    this.enabled = enabled;
    if (this.sharedState !== void 0) this.sharedState.set("settings", this.stateKey, enabled);
    else this.scheduleSave();
    return this.enabled;
  }
  /** Make the shared database authoritative, retaining file state as migration input. */
  attachSharedState(state) {
    this.unsubscribeState?.();
    this.sharedState = state;
    const stored = state.read("settings")[this.stateKey];
    this.enabled = typeof stored === "boolean" ? stored : this.defaultEnabled;
    this.unsubscribeState = state.subscribe("settings", (values) => {
      const next = values[this.stateKey];
      this.enabled = typeof next === "boolean" ? next : this.defaultEnabled;
    });
  }
  /** Force the pending save; resolves when the queued write settled. */
  async flush() {
    if (this.sharedState !== void 0) return this.sharedState.flush();
    if (this.saveTimer !== void 0) {
      clearTimeout(this.saveTimer);
      this.saveTimer = void 0;
    }
    this.saving = this.saving.then(() => this.writeNow());
    await this.saving;
  }
  scheduleSave() {
    if (this.sharedState !== void 0 || this.saveTimer !== void 0) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = void 0;
      this.saving = this.saving.then(() => this.writeNow());
    }, SAVE_DEBOUNCE_MS4);
  }
  async writeNow() {
    try {
      await mkdir4(dirname4(this.filePath), { recursive: true });
      await writeFile4(this.filePath, `${JSON.stringify({ enabled: this.enabled })}
`, "utf8");
    } catch {
    }
  }
};

// src/workspace-setting.ts
var DefaultWorkspaceSetting = class extends BooleanSetting {
  constructor(filePath, initial) {
    super(filePath, initial, "default-workspace");
  }
};

// src/remote-web-ui-compat.ts
var REMOTE_WEB_UI_NAMESPACE = "remote-web-ui";
var RemoteWebUiCompat = class {
  constructor(deps) {
    this.deps = deps;
  }
  deps;
  /**
   * Apply the compat document to remote-web-ui's settings namespace.
   * @param compatEnabled - when true, mount the host routes and open the pairing
   * gate; when false, restore the pairing requirement only.
   * @param publicBaseUrl - optional public base URL (e.g. `http://host:port`) to
   * write so remote-web-ui's `/api/pair/*` fence trusts the public origin. Only
   * written when compat is on and the value is a non-empty http(s) URL.
   */
  async apply(compatEnabled, publicBaseUrl) {
    const settings = this.deps.getSettings();
    if (settings === void 0) return "skipped";
    let patch;
    if (compatEnabled) {
      patch = { enabled: true, requirePairingForLan: false };
      if (typeof publicBaseUrl === "string" && isHttpUrl(publicBaseUrl)) patch.publicBaseUrl = publicBaseUrl;
    } else {
      patch = { requirePairingForLan: true };
    }
    try {
      await settings.update(REMOTE_WEB_UI_NAMESPACE, patch);
      return "ok";
    } catch (error) {
      if (isUnregisteredNamespace(error)) return "unregistered";
      throw error;
    }
  }
};
function isUnregisteredNamespace(error) {
  const message = String(error instanceof Error ? error.message : error);
  return message.includes("not registered") || message.includes("No configurable plugin entry");
}
function isHttpUrl(value) {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname !== "";
  } catch {
    return false;
  }
}
async function applyWithRetry(compat, enabled, publicBaseUrl, attempts = 60, delayMs = 250) {
  let last = "unregistered";
  for (let i = 0; i < attempts; i++) {
    const result = await compat.apply(enabled, publicBaseUrl);
    if (result === "ok") return "ok";
    last = result;
    await new Promise((resolve4) => setTimeout(resolve4, delayMs));
  }
  return last;
}

// src/gateway.ts
import { readFile as readFile2 } from "node:fs/promises";
import { dirname as dirname5 } from "node:path";

// src/serve-static.ts
import { readFile } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
var HTML_MIME = "text/html; charset=utf-8";
var MIME = {
  ".html": HTML_MIME,
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  // Launchers require an image Content-Type for the install icons.
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".map": "application/json",
  ".webmanifest": "application/manifest+json",
  // The packed VFS image. Served as its own bytes, never as a Content-Encoding:
  // the worker inflates the body itself, and a transport-level encoding would
  // leave it inflating an already-decoded archive.
  ".gz": "application/gzip"
};
var STATIC_MISS_CODES = /* @__PURE__ */ new Set([
  "ENOENT",
  "EISDIR",
  "ENOTDIR"
]);
async function serveStatic(pathname, res, distRoot, distIndex, authorizeIndex, renderIndex) {
  const target = resolve(normalize(join(distRoot, pathname)));
  if (target !== distRoot && !target.startsWith(distRoot + sep)) {
    res.writeHead(403);
    res.end();
    return;
  }
  let body;
  let type;
  try {
    if (target === distRoot || target === distIndex) {
      if (!authorizeIndex()) return;
      const rendered = await renderIndex();
      if (rendered === null) return;
      body = rendered;
      type = HTML_MIME;
    } else {
      body = await readFile(target);
      type = MIME[extname(target)] ?? "application/octet-stream";
    }
  } catch (error) {
    if (!STATIC_MISS_CODES.has(error.code)) throw error;
    res.writeHead(404);
    res.end();
    return;
  }
  res.writeHead(200, { "content-type": type });
  res.end(body);
}

// src/mount-path.ts
var PREFIX_HEADER = "x-forwarded-prefix";
function normalizeBasePath(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === "/") return "";
  if (!trimmed.startsWith("/") || trimmed.includes("..")) return "";
  return trimmed.replace(/\/+$/, "");
}
function mountPrefix(req, configuredBasePath = "") {
  const configured = normalizeBasePath(configuredBasePath);
  if (configured !== "") return configured;
  const raw = req.headers[PREFIX_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") return "";
  return normalizeBasePath(value);
}
function loginPath(req, configuredBasePath = "") {
  return `${mountPrefix(req, configuredBasePath)}/login`;
}
function withBasePathVar(html, basePath) {
  const prefix = normalizeBasePath(basePath);
  const script = `<script>try{window.__DSH_LOGIN_BASE__=${JSON.stringify(prefix)}}catch(e){}</script>`;
  const headEnd = html.indexOf("</head>");
  if (headEnd >= 0) return html.slice(0, headEnd) + script + html.slice(headEnd);
  const bodyEnd = html.indexOf("</body>");
  if (bodyEnd >= 0) return html.slice(0, bodyEnd) + script + html.slice(bodyEnd);
  return script + html;
}

// src/auth.ts
var COOKIE_NAME = "dsh_session";
function extractSessionToken(cookieHeader) {
  if (cookieHeader === void 0) return void 0;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${COOKIE_NAME}=`)) {
      return trimmed.slice(COOKIE_NAME.length + 1);
    }
  }
  return void 0;
}
function buildCookieHeader(token, ttlSeconds) {
  return `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${String(ttlSeconds)}`;
}
function buildClearCookieHeader() {
  return `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
}

// src/api-filter.ts
var WIRE_SURFACE_DSH_VERSION = "0.4.0-alpha.1";
var USER_ALLOWED = /* @__PURE__ */ new Set([
  // ── session: the conversation surface ─────────────────────────────────────
  // `page` replaced the old `session.history` (retired upstream in
  // 0.4.0-alpha.1; kept here as a 0.3 legacy entry); `selectModel` is the
  // model picker; `control` is the per-session steering stream; `projections`
  // is the timeline projection. 0.4.0 adds `resumeQueue`, which wakes an idle
  // Agent to consume its already-pending inbox in original order.
  // ── workspace: the sidebar tree (read + the user's own mutations) ─────────
  // `follow` is the tree snapshot stream (the old `workspace.list`); every
  // mutation carries ids the guard ownership-checks. 0.4.0 adds
  // `checkResources` / `updateEnvironment`: reading which directories of a
  // saved environment exist on the Host and replacing that environment's
  // resource list — the same workspace scope as `create`/`rename`/`delete`.
  // ── goals: per-session goal tracking (renamed from `goal.*`) ──────────────
  // ── subagents: the caller's own agent subtree ─────────────────────────────
  // 0.2.2-rc.2 renames `interruptByParent` → `interruptByUser` (the human
  // interrupting their own tree; same session scope).
  // ── agentTeams: the caller's own root session's Team mode ─────────────────
  // 0.2.2-rc.2 adds the single-method namespace: toggling Team tools for the
  // root Session (`agentId: SessionId`, resolved and ownership-checked like
  // `session.*`; descendants are rejected server-side).
  // ── actionCards: user actions on in-chat cards ─────────────────────────────
  // `act` applies one verb to one card of the displayed Session; the Gateway
  // resolves `agent` server-side from the Session id, so it reaches only the
  // caller's own conversation (same trust shape as `terminal.*`).
  // ── forgePanel: the per-session git worktree / change-request panel ────────
  // Every method below is Session-scoped (first wire arg `sessionId: SessionId`,
  // a resource the Gateway resolves and the remote guard ownership-checks): it
  // inspects the Session's own checkout, follows, reviews or merges the
  // Session's bound change requests (0.2.2-alpha.3 adds the CI-checks read
  // `changeRequestChecks` and the review publisher `submitReview`; 0.2.2-rc.2
  // adds the commit/review/diff-base/reviewer reads, the review writer
  // `changeRequestReviewWrite`, the branch update, rerun-checks, per-file
  // viewed state and worktree cleanup — the same trust shape as the
  // already-admitted `merge`/`markReady`/`submitReview`, since they act on the
  // Session's own code host exactly like merging does),
  // and creates/enters worktrees for that Session — the same
  // trust shape as `terminal.*` (the agent can already run git/shell for the
  // user inside the Session's world). Host-wide secrets are not touched; the
  // sign-in probe reports only the state of the code host of the Session's
  // own checkout.
  //
  // 0.2.3-alpha.1 moves the *global* review controller (every `review*` method,
  // addressed by repository URL with no Session resource) into the same
  // namespace. Those are NOT Session-scoped: they act through the host's forge
  // credentials on whatever pull request the URL names, `reviewMerge` included,
  // so they are classified admin-only below. The four alpha.1 additions kept
  // here (`changesLens`, `extensions`, `revisit`, `worktreeBases`) are
  // Session-scoped reads like their neighbours. `forgePanel.branches` was
  // retired upstream in this release.
  // 0.4.0-alpha.1 moves the worktree lifecycle out of this namespace into the
  // new `worktreeUi.*` (`cancelWorktree`, `continueInProject`, `retryWorktree`,
  // `stopCreation`, `worktreeBases`, `worktreeCleanup`): those six retired
  // `forgePanel.*` spellings stay here as 0.3 legacy entries. `worktreeUi.*`
  // also carries the Session-scoped `follow` / `revisit` / `requestWorktree` /
  // `restoreWorktree` streams (same trust shape as the forgePanel ones that
  // remain above), so the whole namespace is user-reachable.
  // ── llm: the provider/model catalogs the picker renders ───────────────────
  // (`llm.providers`/`llm.models` never existed on this wire line; these are
  // the real names — discovery is what settings→models failed on in issue #4.)
  // ── skills: the slash-command skill list (`skills.list`) ──────────────────
  // ── job: the background job controller ────────────────────────────────────
  // ── terminal: the sidebar terminal ────────────────────────────────────────
  // Every method is session-agent-scoped by the Gateway (the `agent` argument
  // is supplied server-side, never by the browser), so it stays inside the
  // caller's own agent subtree — the same trust boundary as `session.prompt`
  // (an agent can already run shell for the user). `list`/`retain` address a
  // session explicitly and are ownership-checked. NOTE: since 0.1.6-alpha.2
  // user terminals run with the execution environment's system-user
  // permissions (no Agent sandbox); a stricter deployment subtracts these
  // (docs/adapt-dsh-0.1.6-alpha.2.md §4).
  // ── remoteAccess: the client's own grant snapshot stream ──────────────────
  // The gateway always allows it and it answers with only the caller's own
  // grants, so admitting it keeps the mount silent on every page load.
  // ── document preview: read-only Files surface + Office rendering kit ───────
  // Each call carries the scoped session identity (workspaceFileScopeId),
  // resolved and ownership-checked by the Gateway. No write method is exposed.
  // 0.2.2-rc.2 renames `officeToPdf` → `officeKit` (same two methods, same
  // `workspaceFileScopeId` scope).
  // ── speech: per-user dictation preferences + transcription ────────────────
  // `configure` persists the caller's own recognizer settings.
  // ── schedule: the user's own scheduled runs ───────────────────────────────
  // 0.2.2-alpha.3 reshaped the surface: the retired `update`/`delete` pair is
  // folded into `edit` (one call updates or deletes a task), and `create`,
  // `run` (deliver one task now), `view` (read one task) and `deliveryLimits`
  // (the recurrence picker's interval constraint) join the already-admitted
  // `catalog`/`list`/`history` reads. Same trust shape as before: tasks are
  // addressed by id on the Host's shared schedule domain (upstream models no
  // per-task ownership — the pre-existing reads already expose it), and the
  // host-wide sweep `deleteInactive` stays admin-only.
  // ── composer + pickers the GUI calls on ordinary-user pages ───────────────
  // `directoryPicker.*` is the "add workspace" directory chooser
  // (`ui-workspace/src/client/navigation.ts`), i.e. issue #4 symptom 1. It is
  // admitted because the capability class is already open to ordinary users
  // (`terminal.*` runs shell as the same system user), and because the
  // dangerous half — registering the picked directory — stays guarded:
  // `workspace.create` is confined to the caller's sandbox by the workspace
  // mutation guard, so a pick outside it is rejected at that call, not here.
  // ── attachments, references, feedback, telemetry ──────────────────────────
  // `permissionPresets.set` (0.2.3-alpha.1) switches the approval policy of the
  // caller's own Session through `switchPreset`; `sessionStatus.mark` /
  // `sessionStatus.follow` read and write the per-Session read/unread state
  // (the Gateway resolves `sessionId` and `ctx.remoteAccess.allows` filters the
  // stream), so both stay inside the same per-user scope as `session.*`.
  // ── chain-of-thought translation (a per-user reading aid) ─────────────────
  // ── pluginRecommendations: the enable-official-plugin card's text ──────────
  // `describe` reads the catalog text behind one logged card; `agent` is
  // Gateway-resolved and the `callId` must name a live card of that Session,
  // so it is session-scoped like `actionCards.act`.
  // ── dynamicCordisRunner: the in-app Cordis plugin workbench ──────────────
  // Deployment policy (dsh-login 0.3.29): this namespace runs host-side plugin
  // code through an in-browser workbench. Upstream classifies the whole
  // namespace as owner/operator surface; dsh-login now admits it for ordinary
  // users so the bundled Cordis panel can boot without `forbidden` errors.
  // SECURITY TRADE-OFF: every signed-in user can now define/run plugin code on
  // the host. Only enable this where all users are trusted operators (the
  // allow-list is global, not per-user). The rest of the admin surface stays
  // closed. See README.zh.md「Cordis 工作台」.
  // ── the agent's ask-the-user dialog ───────────────────────────────────────
  // 0.4.0 adds `holdTimeout` / `watchTimeout`: pausing and observing the expiry
  // of a pending question. Both are resolved against the caller's own Agent,
  // the same scope as `answer` / `attachWait`.
  // ── toolResults: the Session's own tool-result trajectory stream ──────────
  // ── deepseek-chat-import: the conversation-archive importer's limits ───────
  // 0.2.2-rc.3 adds the chat-import feature (#8342). `limits` reports the
  // upload constraints the browser checks before posting an exported archive;
  // upstream declares the surface owner-only, and under dsh-login every
  // signed-in browser user is an owner principal, so the read always
  // succeeds — a harmless per-user read, same trust shape as the
  // schedule/session catalog reads. The archive upload itself is an HTTP POST
  // route (`/api/deepseek-chat-import/archive`), not a wire method, so it is
  // outside this registry's scope.
  "actionCards.act",
  "agentPresets.label",
  "agentTeams.setEnabled",
  "appCast.dismiss",
  "appCast.events",
  "appCast.retry",
  "commands.execute",
  "commands.list",
  "cotTranslation.limits",
  "cotTranslation.translate",
  "deepseekChatImport.limits",
  "desktopFiles.applications",
  "desktopFiles.canOpen",
  "desktopFiles.open",
  "directoryPicker.createDirectory",
  "directoryPicker.list",
  "directoryPicker.pick",
  "dynamicCordisRunner.getClientCode",
  "dynamicCordisRunner.inventory",
  "dynamicCordisRunner.invoke",
  "dynamicCordisRunner.reportClientGuardFailure",
  "dynamicCordisRunner.reportRenderFailure",
  "dynamicCordisRunner.resolveInspectQuery",
  "dynamicCordisRunner.resolveRequestRun",
  "dynamicCordisRunner.runHostHalf",
  "dynamicCordisRunner.settleUserRun",
  "dynamicCordisRunner.stopFromPanel",
  "dynamicCordisRunner.syncInspectManifest",
  "dynamicCordisRunner.undefineFromPanel",
  "fileReferences.list",
  "fileUploads.upload",
  "forgePanel.cancelWorktree",
  "forgePanel.changeRequestChecks",
  "forgePanel.changeRequestCommits",
  "forgePanel.changeRequestDiff",
  "forgePanel.changeRequestReview",
  "forgePanel.changeRequestReviewWrite",
  "forgePanel.changeRequestStates",
  "forgePanel.changeRequestText",
  "forgePanel.changeRequestViewed",
  "forgePanel.changesLens",
  "forgePanel.continueInProject",
  "forgePanel.diffBases",
  "forgePanel.dismiss",
  "forgePanel.extensions",
  "forgePanel.follow",
  "forgePanel.localCommits",
  "forgePanel.localDiff",
  "forgePanel.localText",
  "forgePanel.markReady",
  "forgePanel.merge",
  "forgePanel.refresh",
  "forgePanel.requestReviews",
  "forgePanel.requestWorktree",
  "forgePanel.rerunChecks",
  "forgePanel.restoreWorktree",
  "forgePanel.retryWorktree",
  "forgePanel.reviewerCandidates",
  "forgePanel.revisit",
  "forgePanel.setFileViewed",
  "forgePanel.stopCreation",
  "forgePanel.submitReview",
  "forgePanel.track",
  "forgePanel.updateBranch",
  "forgePanel.worktreeBases",
  "forgePanel.worktreeCleanup",
  "frameForwarding.events",
  "frameForwarding.viewport",
  "goals.clear",
  "goals.complete",
  "goals.create",
  "goals.edit",
  "goals.get",
  "goals.pause",
  "goals.resume",
  "job.follow",
  "job.kill",
  "job.list",
  "llm.discoverModels",
  "llm.listConfigurableProviders",
  "llm.listProviders",
  "messageFeedback.delete",
  "messageFeedback.list",
  "messageFeedback.put",
  "models.catalog",
  "models.initializeDefaultModel",
  "officeKit.generation",
  "officeKit.render",
  "officePreview.availability",
  "officePreview.command",
  "officePreview.events",
  "officePreview.info",
  "officePreview.input",
  "officePreview.open",
  "officePreview.pagePreview",
  "officePreview.paint",
  "officePreview.part",
  "officePreview.presentation",
  "officePreview.reconnect",
  "officePreview.release",
  "officePreview.retain",
  "officePreview.selection",
  "officePreview.values",
  "officePreview.viewport",
  "permissionPresets.catalog",
  "permissionPresets.set",
  "pluginRecommendations.describe",
  "productAnalytics.enabled",
  "productAnalytics.report",
  "productAnalytics.watchPolicy",
  "readAloud.configure",
  "readAloud.follow",
  "readAloud.plan",
  "readAloud.sample",
  "readAloud.synthesize",
  "remoteAccess.follow",
  "schedule.catalog",
  "schedule.create",
  "schedule.deliveryLimits",
  "schedule.edit",
  "schedule.history",
  "schedule.list",
  "schedule.run",
  "schedule.view",
  "session.attachment",
  "session.cancel",
  "session.control",
  "session.create",
  "session.events",
  "session.follow",
  "session.fork",
  "session.list",
  "session.observeEvent",
  "session.observeProjections",
  "session.observeState",
  "session.page",
  "session.projections",
  "session.prompt",
  "session.rename",
  "session.resumeQueue",
  "session.search",
  "session.selectModel",
  "session.state",
  "session.updateQueue",
  "session.wait",
  "sessionAutoResume.decide",
  "sessionAutoResume.watch",
  "sessionFeedback.record",
  "sessionReferenceResolver.candidates",
  "sessionStatus.follow",
  "sessionStatus.mark",
  "skills.list",
  "speech.cancelPreparation",
  "speech.catalog",
  "speech.configure",
  "speech.follow",
  "speech.prepare",
  "speech.transcribe",
  "subagents.interruptByUser",
  "subagents.prompt",
  "subagents.selectModelByUser",
  "terminal.attach",
  "terminal.close",
  "terminal.create",
  "terminal.environment",
  "terminal.handBack",
  "terminal.list",
  "terminal.rename",
  "terminal.retain",
  "terminal.shells",
  "terminal.watch",
  "toolResults.watch",
  "userQuestions.answer",
  "userQuestions.attachWait",
  "userQuestions.holdTimeout",
  "userQuestions.watchTimeout",
  "workspace.archiveAllSessions",
  "workspace.archiveSession",
  "workspace.checkResources",
  "workspace.create",
  "workspace.delete",
  "workspace.follow",
  "workspace.insertBefore",
  "workspace.insertSessionBefore",
  "workspace.pinSession",
  "workspace.rename",
  "workspace.unarchiveSession",
  "workspace.unpinSession",
  "workspace.updateEnvironment",
  "workspaceFiles.changes",
  "workspaceFiles.list",
  "workspaceFiles.read",
  "workspaceFiles.readBytes",
  "workspaceFiles.search",
  "workspaceFiles.stat",
  "worktreeUi.cancelWorktree",
  "worktreeUi.continueInProject",
  "worktreeUi.follow",
  "worktreeUi.requestWorktree",
  "worktreeUi.restoreWorktree",
  "worktreeUi.retryWorktree",
  "worktreeUi.revisit",
  "worktreeUi.stopCreation",
  "worktreeUi.worktreeBases",
  "worktreeUi.worktreeCleanup"
]);
var ADMIN_ONLY_METHODS = /* @__PURE__ */ new Set([
  // dynamicCordisRunner.* moved to USER_ALLOWED in 0.3.29 (see its note there).
  // ── mcpManager: host-wide MCP server lifecycle (0.2.2-rc.2) ────────────────
  // Probe by server name, restart, and watch every managed server's view.
  // MCP servers are instance configuration, so the whole namespace is
  // operator territory (same reasoning as `settings.*`).
  // ── web: the host's search/fetch provider registry (0.2.2-rc.2) ────────────
  // `listProviders` is read-only, but it enumerates the instance's registered
  // web providers — a host configuration view; the selection itself lives in
  // settings, which is already admin-only.
  // ── cuaAccess: host-native permission and application consent controls ────
  // The whole surface drives the HOST machine (macOS privacy prompts through
  // the native helper, the shared application-consent store, and the
  // host-wide PTC profile edit behind `enablePersistentPtc`), so it stays
  // operator territory even though the client page lives in a Session.
  // ── liveshareShares: the host's share publishing and relay management ──────
  // Upstream declares the whole surface the "Owner-only Remote surface over
  // the share-management operations": publishing Sessions to external viewers
  // through the Liveshare server, the host's relay connection, its owner
  // identity and the share audit trail. That is operator territory in a
  // multi-user deployment (external exposure + host-wide state), so the whole
  // namespace stays admin-side; a future user-scoped subset would need
  // per-share ownership checks dsh-login does not model yet.
  // `deleteInactive` sweeps every ended task across the whole Host domain
  // (no Session scope on the wire), so it is an operator action even though
  // the rest of `schedule.*` is the caller's own surface.
  // ── 0.2.3-alpha.1: the global code-host review controller ────────────────
  // The `review*` family is the same forge panel service, but addressed by
  // repository URL with no Session resource: it lists, reads, stages and
  // SUBMITS/MERGES pull requests through the host's own code-host credentials
  // (`reviewMerge`, `reviewRerunChecks`), i.e. it can touch repositories no
  // Session owns. Operator territory, like `liveshareShares.*`.
  // ── connectorAccounts: host connector credentials (0.2.3-alpha.1) ────────
  // Start/cancel/watch the sign-in flows of the host's configured connectors
  // (code host, cloud storage, …); the tokens belong to the instance, not to a
  // browser user.
  // ── remoteConnection: host network pairing (0.2.3-alpha.1) ───────────────
  // Pairing requests, QR/login URLs and connection status of the Host's
  // remote-access service: exposing the host to other devices is operator
  // territory (the same boundary `liveshareShares.*` sits behind).
  // ── pluginEvents: the host plugin-graph stream (0.2.3-alpha.1) ───────────
  // `follow` streams every plugin-graph/rebuild event of the instance (the
  // client-hmr surface). In a multi-user deployment the boot manifest is what
  // dsh-login's whole-UI role gate filters, so handing non-admins the live
  // graph would let them re-activate bundles the gate omits; admin-only.
  "account.cancelSignIn",
  "account.getBalance",
  "account.getNotificationContent",
  "account.getNotifications",
  "account.getProfile",
  "account.getState",
  "account.hasRunningAccountTasks",
  "account.reportNotificationEvent",
  "account.signOut",
  "account.startSignIn",
  "account.watch",
  "account.watchExpiry",
  "agentPresets.composed",
  "agentPresets.list",
  "agentPresets.read",
  "agentPresets.select",
  "connectorAccounts.cancel",
  "connectorAccounts.start",
  "connectorAccounts.watch",
  "connectors.importServers",
  "connectors.removeServer",
  "connectors.saveServer",
  "connectors.scanImports",
  "connectors.setServerEnabled",
  "connectors.watchServers",
  "credentials.describe",
  "credentials.set",
  "credentials.unset",
  "cuaAccess.animationsAvailable",
  "cuaAccess.applicationIcons",
  "cuaAccess.applications",
  "cuaAccess.enablePersistentPtc",
  "cuaAccess.openSettings",
  "cuaAccess.previewAvailable",
  "cuaAccess.ptcConfiguration",
  "cuaAccess.requestPermission",
  "cuaAccess.retryApproval",
  "cuaAccess.revoke",
  "cuaAccess.sessionAppIcon",
  "cuaAccess.sessionApps",
  "cuaAccess.setSystemInputBlocked",
  "cuaAccess.systemInputConfiguration",
  "cuaAccess.systemStatus",
  "deviceHub.list",
  "deviceHub.presence",
  "deviceHub.reportBrowserDetails",
  "deviceHub.reportRecognition",
  "deviceHub.requestLogout",
  "execHostOption.clearSelection",
  "execHostOption.connect",
  "execHostOption.createWorkspace",
  "execHostOption.listDirectories",
  "execHostOption.setSelection",
  "execHostOption.state",
  "execHostOption.watchHosts",
  "forgePanel.hostReadiness",
  "forgePanel.localWrite",
  "forgePanel.providerHosts",
  "forgePanel.reviewActivity",
  "forgePanel.reviewChangeRequest",
  "forgePanel.reviewChangeState",
  "forgePanel.reviewChecks",
  "forgePanel.reviewComment",
  "forgePanel.reviewCommits",
  "forgePanel.reviewCount",
  "forgePanel.reviewDescription",
  "forgePanel.reviewDiff",
  "forgePanel.reviewLists",
  "forgePanel.reviewMarkReady",
  "forgePanel.reviewMerge",
  "forgePanel.reviewPoll",
  "forgePanel.reviewRefresh",
  "forgePanel.reviewRequestReviews",
  "forgePanel.reviewRerunChecks",
  "forgePanel.reviewReviewerCandidates",
  "forgePanel.reviewSetAutoMerge",
  "forgePanel.reviewSetViewed",
  "forgePanel.reviewStage",
  "forgePanel.reviewSubmit",
  "forgePanel.reviewText",
  "forgePanel.reviewThreadWrite",
  "forgePanel.reviewThreads",
  "forgePanel.reviewUpdateBranch",
  "forgePanel.reviewViewed",
  "forgePanel.setAutoMerge",
  "liveshareShares.addSessions",
  "liveshareShares.audit",
  "liveshareShares.capabilities",
  "liveshareShares.create",
  "liveshareShares.identity",
  "liveshareShares.list",
  "liveshareShares.reconnect",
  "liveshareShares.relay",
  "liveshareShares.removeSessions",
  "liveshareShares.setCapabilities",
  "liveshareShares.setPrimarySession",
  "liveshareShares.setRelay",
  "liveshareShares.stop",
  "liveshareShares.testPublish",
  "liveshareShares.testRelay",
  "liveshareShares.updatePermissions",
  "mcpManager.probe",
  "mcpManager.restart",
  "mcpManager.watch",
  "pluginEvents.follow",
  "pluginInventory.list",
  "pluginManager.cancelInstall",
  "pluginManager.inspect",
  "pluginManager.installBundle",
  "pluginManager.listBundles",
  "pluginManager.listPlugins",
  "pluginManager.listVersionExemptions",
  "pluginManager.listVersions",
  "pluginManager.readBundleDetail",
  "pluginManager.registries",
  "pluginManager.removeBundle",
  "pluginManager.setBundleEnabled",
  "pluginManager.setPluginEnabled",
  "pluginManager.setVersionExemption",
  "pluginManager.updateBundle",
  "pluginManager.waitForInstall",
  "pluginMarket.listIndexes",
  "pluginMarket.readEntryDetail",
  "pluginMarket.search",
  "pluginMarket.setIndexes",
  "pluginRegistryProbe.fastest",
  "remoteConnection.cancel",
  "remoteConnection.create",
  "remoteConnection.decidePairing",
  "remoteConnection.loginUrl",
  "remoteConnection.pairingRequests",
  "remoteConnection.status",
  "schedule.deleteInactive",
  "settings.describe",
  "settings.mutate",
  "settings.openSettingsDocument",
  "settings.replace",
  "settings.update",
  "web.listProviders"
]);
var HOST_INTERNAL_METHODS = /* @__PURE__ */ new Set([
  "workspace.initializeDefault"
]);
var WIRE_SURFACE = /* @__PURE__ */ new Set([
  ...USER_ALLOWED,
  ...ADMIN_ONLY_METHODS,
  ...HOST_INTERNAL_METHODS
]);
function classifyWireMethod(method) {
  if (USER_ALLOWED.has(method)) return "user";
  if (ADMIN_ONLY_METHODS.has(method)) return "admin";
  if (HOST_INTERNAL_METHODS.has(method)) return "host-internal";
  return "unknown";
}
function isKnownWireMethod(method) {
  return WIRE_SURFACE.has(method);
}

// src/capabilities.ts
function userAllowedMethods() {
  return [...USER_ALLOWED];
}
var USER_DOMAINS = [
  ...new Set([...USER_ALLOWED].map((method) => method.slice(0, method.indexOf("."))))
].sort();
var ADMIN_ONLY_UI_PLUGINS = [
  "@linxin666/dsh-client-ui-plugin-manager",
  "@linxin666/dsh-client-ui-skill-explorer",
  "@linxin666/dsh-client-ui-skin-center",
  "@linxin666/dsh-client-ui-market",
  "@linxin666/dsh-client-ui-git-graph",
  "@linxin666/dsh-client-ui-community-plugins",
  "@linxin666/dsh-client-ui-web-ui-settings",
  "@linxin666/dsh-client-ui-aionui-panel",
  "@linxin666/dsh-client-ui-task-board",
  "@linxin666/dsh-desktop-launcher",
  "@linxin666/dsh-doctor",
  "@linxin666/dsh-pet",
  "@linxin666/dsh-ssh",
  "@linxin666/dsh-perf",
  "@linxin666/dsh-liangshen"
];
var CORE_UI_PLUGINS = [
  "@islibaodong/dsh-login"
];
function deriveCapabilities(user) {
  if (user.isAdmin) {
    return {
      methods: userAllowedMethods().concat(adminOnlyMethods()),
      domains: allDomains(),
      uiPlugins: CORE_UI_PLUGINS.concat(allUiPlugins())
    };
  }
  return {
    methods: userAllowedMethods(),
    domains: [...USER_DOMAINS],
    uiPlugins: [...CORE_UI_PLUGINS]
  };
}
function adminOnlyMethods() {
  return [...ADMIN_ONLY_METHODS];
}
function allDomains() {
  const admin = [...new Set([...ADMIN_ONLY_METHODS].map((m) => m.slice(0, m.indexOf("."))))];
  return [.../* @__PURE__ */ new Set([...USER_DOMAINS, ...admin])].sort();
}
function allUiPlugins() {
  return [...CORE_UI_PLUGINS, ...ADMIN_ONLY_UI_PLUGINS];
}

// src/ui-gate.ts
var BOOT_MARKER = '<script>globalThis["__DSH_BOOT__"] = ';
var DENIED_IDS = new Set(ADMIN_ONLY_UI_PLUGINS);
function filterBootGraph(graph) {
  if (typeof graph !== "object" || graph === null) return null;
  const shape = graph;
  if (typeof shape.rev !== "string" || !Array.isArray(shape.entries) || !Array.isArray(shape.batches)) {
    return null;
  }
  const kept = [];
  const removed = /* @__PURE__ */ new Set();
  for (const row of shape.entries) {
    if (typeof row !== "object" || row === null) return null;
    const entry = row;
    if (typeof entry.id !== "string") return null;
    if (DENIED_IDS.has(entry.id)) {
      removed.add(entry.id);
      continue;
    }
    kept.push(row);
  }
  const batches = [];
  for (const row of shape.batches) {
    if (typeof row !== "object" || row === null) return null;
    const batch = row;
    if (!Array.isArray(batch.entries) || batch.entries.some((id) => typeof id !== "string")) return null;
  }
  if (removed.size === 0) return graph;
  for (const row of kept) {
    for (const field of ["inject", "external"]) {
      const value = row[field];
      if (value === void 0) continue;
      if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return null;
      if (value.some((item) => removed.has(item) || removed.has(stripClient(item)))) return null;
    }
  }
  for (const row of shape.batches) {
    const batch = row;
    const remaining = batch.entries.filter((id) => typeof id === "string" && !removed.has(id));
    if (remaining.length === 0) continue;
    batches.push(
      remaining.length === batch.entries.length ? row : { ...row, entries: remaining }
    );
  }
  return { ...graph, entries: kept, batches };
}
function stripClient(spec) {
  return spec.endsWith("/client") ? spec.slice(0, -"/client".length) : spec;
}
function applyUiGate(html) {
  const start = html.indexOf(BOOT_MARKER);
  if (start === -1) return html;
  const jsonStart = start + BOOT_MARKER.length;
  const end = html.indexOf("</script>", jsonStart);
  if (end === -1) return html;
  const raw = html.slice(jsonStart, end);
  let graph;
  try {
    graph = JSON.parse(raw);
  } catch {
    return html;
  }
  const filtered = filterBootGraph(graph);
  if (filtered === null) return html;
  const rebuilt = JSON.stringify(filtered).replaceAll("<", "\\u003c");
  return `${html.slice(0, jsonStart)}${rebuilt}${html.slice(end)}`;
}

// src/external-auth.ts
import { createHash } from "node:crypto";
function originFromRequest(headers, fallbackProtocol = "http") {
  const hostValue = headers.host;
  const host = typeof hostValue === "string" ? hostValue : Array.isArray(hostValue) ? hostValue[0] : void 0;
  const forwarded = headers["x-forwarded-proto"];
  const rawProtocol = typeof forwarded === "string" ? forwarded.split(",")[0].trim() : fallbackProtocol;
  const protocol = rawProtocol === "http" || rawProtocol === "https" ? rawProtocol : fallbackProtocol;
  return `${protocol}://${host ?? "localhost"}`;
}
function resolveAuthUrl(raw, origin) {
  try {
    return new URL(raw);
  } catch {
  }
  if (raw.startsWith("/") && origin !== void 0) {
    try {
      return new URL(raw, origin);
    } catch {
    }
  }
  throw new ExternalAuthError("\u5916\u90E8\u767B\u5F55\u63A5\u53E3\u5730\u5740\u65E0\u6548");
}
function isLoopbackHostHeader(host) {
  const raw = Array.isArray(host) ? host[0] : host;
  if (typeof raw !== "string" || raw.trim() === "") return false;
  const bare = raw.trim().toLowerCase();
  let hostname;
  if (bare.startsWith("[")) {
    const end = bare.indexOf("]");
    hostname = end === -1 ? bare.slice(1) : bare.slice(1, end);
  } else if ((bare.match(/:/g) ?? []).length > 1) {
    hostname = bare;
  } else {
    hostname = bare.split(":")[0] ?? "";
  }
  if (hostname === "localhost" || hostname === "::1" || hostname === "0:0:0:0:0:0:0:1") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}
function pickExternalForRequest(primary, localhost, headers) {
  if (localhost !== void 0 && isLoopbackHostHeader(headers.host)) return localhost;
  return primary;
}
var ExternalAuthError = class extends Error {
  status;
  /**
   * 接口是否**明确判定未登录**：HTTP 401/403，或 2xx 响应却取不到非空用户名。
   * 为 false 时属于接口不可达/异常（网络错误、超时、5xx、非法 JSON），
   * 调用方应走失败降级而非踢出会话语义。
   */
  unauthenticated;
  constructor(message, status, unauthenticated = false) {
    super(message);
    this.name = "ExternalAuthError";
    this.status = status;
    this.unauthenticated = unauthenticated;
  }
};
function isExternalUnauthenticated(error) {
  return error instanceof ExternalAuthError && error.unauthenticated;
}
var USERNAME_PATTERN2 = /^[A-Za-z0-9_-]{1,32}$/;
function normalizeExternalUsername(raw) {
  const value = raw.trim();
  if (USERNAME_PATTERN2.test(value)) return value;
  const digest = createHash("sha256").update(value).digest("hex").slice(0, 8);
  const stem = value.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "").slice(0, 23);
  return `${stem === "" ? "u" : stem}_${digest}`;
}
function readField(payload, path) {
  if (path === "") return payload;
  let current = payload;
  for (const key of path.split(".")) {
    if (current === null || typeof current !== "object") return void 0;
    current = current[key];
  }
  return current;
}
function matchesRole(value, roles) {
  if (typeof value === "string" || typeof value === "number") {
    const text2 = String(value).toLowerCase();
    return roles.some((role) => role.toLowerCase() === text2);
  }
  if (Array.isArray(value)) return value.some((item) => matchesRole(item, roles));
  return false;
}
function isAdminFromPayload(payload, config) {
  const direct = readField(payload, config.adminField);
  if (typeof direct === "boolean") return direct;
  if (direct !== void 0 && direct !== null) {
    if (typeof direct === "string" || typeof direct === "number" || Array.isArray(direct)) {
      return matchesRole(direct, config.adminRoles);
    }
  }
  return matchesRole(readField(payload, "role"), config.adminRoles) || matchesRole(readField(payload, "roles"), config.adminRoles);
}
var MAX_ROLES = 32;
var MAX_ROLE_LENGTH = 64;
function pushRole(target, value) {
  if (target.length >= MAX_ROLES) return;
  const text2 = String(value).trim();
  if (text2 === "" || text2.length > MAX_ROLE_LENGTH) return;
  if (!target.includes(text2)) target.push(text2);
}
function collectRoles(target, value) {
  if (Array.isArray(value)) {
    for (const item of value) {
      if (target.length >= MAX_ROLES) break;
      if (typeof item === "string" || typeof item === "number") pushRole(target, item);
    }
    return;
  }
  if (typeof value === "string" || typeof value === "number") pushRole(target, value);
}
function rolesFromPayload(payload, config) {
  const roles = [];
  const direct = readField(payload, config.adminField);
  if (typeof direct !== "boolean") collectRoles(roles, direct);
  collectRoles(roles, readField(payload, "role"));
  collectRoles(roles, readField(payload, "roles"));
  return roles;
}
function identityFromPayload(payload, config) {
  const rawUsername = readField(payload, config.userField);
  if (typeof rawUsername !== "string" || rawUsername.trim() === "") {
    throw new ExternalAuthError("\u5916\u90E8\u767B\u5F55\u63A5\u53E3\u672A\u8FD4\u56DE\u7528\u6237\u540D", 401, true);
  }
  const isAdmin = isAdminFromPayload(payload, config);
  const roles = rolesFromPayload(payload, config);
  if (roles.length === 0) roles.push(isAdmin ? "admin" : "user");
  return {
    username: normalizeExternalUsername(rawUsername),
    isAdmin,
    roles
  };
}
async function requestIdentity(url, init, fetchImpl, config) {
  let response;
  try {
    response = await fetchImpl(url.toString(), init);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ExternalAuthError(`\u5916\u90E8\u767B\u5F55\u63A5\u53E3\u4E0D\u53EF\u8FBE: ${message}`);
  }
  if (!response.ok) {
    const unauthenticated = response.status === 401 || response.status === 403;
    throw new ExternalAuthError(`\u5916\u90E8\u767B\u5F55\u63A5\u53E3\u8FD4\u56DE ${String(response.status)}`, response.status, unauthenticated);
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new ExternalAuthError("\u5916\u90E8\u767B\u5F55\u63A5\u53E3\u672A\u8FD4\u56DE\u5408\u6CD5 JSON");
  }
  return identityFromPayload(payload, config);
}
async function fetchExternalIdentity(credentials, headers, config, fetchImpl = globalThis.fetch, origin) {
  const method = config.method.toUpperCase() === "GET" ? "GET" : "POST";
  const url = resolveAuthUrl(config.url, origin);
  if (method === "GET") {
    url.searchParams.set("username", credentials.username);
    url.searchParams.set("password", credentials.password);
  }
  const requestHeaders = { accept: "application/json" };
  if (method === "POST") requestHeaders["content-type"] = "application/json";
  if (config.token !== "") requestHeaders.authorization = `Bearer ${config.token}`;
  for (const name2 of config.forwardHeaders) {
    if (Object.keys(requestHeaders).some((key) => key.toLowerCase() === name2.toLowerCase())) continue;
    const value = headers[name2.toLowerCase()];
    if (typeof value === "string") requestHeaders[name2] = value;
    else if (Array.isArray(value)) requestHeaders[name2] = value.join(", ");
  }
  const init = {
    method,
    headers: requestHeaders,
    signal: AbortSignal.timeout(Math.max(1, config.timeoutMs))
  };
  if (method === "POST") init.body = JSON.stringify({ username: credentials.username, password: credentials.password });
  return requestIdentity(url, init, fetchImpl, config);
}
async function fetchExternalSession(headers, config, fetchImpl = globalThis.fetch, origin) {
  const method = config.method.toUpperCase() === "POST" ? "POST" : "GET";
  const url = resolveAuthUrl(config.url, origin);
  const requestHeaders = { accept: "application/json" };
  if (method === "POST") requestHeaders["content-type"] = "application/json";
  if (config.token !== "") requestHeaders.authorization = `Bearer ${config.token}`;
  for (const name2 of ["cookie", ...config.forwardHeaders]) {
    if (Object.keys(requestHeaders).some((key) => key.toLowerCase() === name2.toLowerCase())) continue;
    const value = headers[name2.toLowerCase()];
    if (typeof value === "string") requestHeaders[name2] = value;
    else if (Array.isArray(value)) requestHeaders[name2] = value.join(", ");
  }
  const init = {
    method,
    headers: requestHeaders,
    signal: AbortSignal.timeout(Math.max(1, config.timeoutMs))
  };
  if (method === "POST") init.body = "{}";
  return requestIdentity(url, init, fetchImpl, config);
}

// src/gateway.ts
function indexRenderer(ctx, distIndex) {
  return async (peer) => {
    const body = await readFile2(distIndex, "utf8");
    const webServer = ctx.webServer;
    const render = webServer.renderIndex ?? webServer.applyIndexTaps?.bind(webServer);
    if (typeof render !== "function") return body;
    const pagePeer = peer ?? { principal: { kind: "owner" } };
    return render.call(webServer, body, pagePeer);
  };
}
function withAdminLocalStorageFlag(html, isAdmin) {
  const script = isAdmin ? '<script>try{localStorage.setItem("dsh_admin","zmzAdmin")}catch(e){}</script>' : '<script>try{localStorage.removeItem("dsh_admin")}catch(e){}</script>';
  const headEnd = html.indexOf("</head>");
  if (headEnd >= 0) return html.slice(0, headEnd) + script + html.slice(headEnd);
  const bodyEnd = html.indexOf("</body>");
  if (bodyEnd >= 0) return html.slice(0, bodyEnd) + script + html.slice(bodyEnd);
  return script + html;
}
function createCaptureResponse() {
  const headers = {};
  let status = 0;
  const capture = {
    get status() {
      return status;
    },
    get headers() {
      return headers;
    },
    writeHead(code, writeHeaders) {
      status = code;
      if (writeHeaders !== void 0) {
        for (const [name2, value] of Object.entries(writeHeaders)) {
          headers[name2.toLowerCase()] = value;
        }
      }
    },
    setHeader(name2, value) {
      headers[name2.toLowerCase()] = value;
    },
    end(..._) {
    }
  };
  return capture;
}
function mintCoreCookie(connection, launchToken, req) {
  const synthesized = {
    method: "GET",
    url: `/?token=${encodeURIComponent(launchToken)}`,
    headers: req.headers
  };
  const capture = createCaptureResponse();
  try {
    connection.authorizeIndex(synthesized, capture);
  } catch {
    return void 0;
  }
  const cookie = capture.headers["set-cookie"];
  return typeof cookie === "string" || Array.isArray(cookie) ? cookie : void 0;
}
function createAuthorizeIndex(ctx) {
  return (req, res) => {
    const connection = ctx.get("connection");
    if (connection === void 0) return true;
    if (hasAuthenticationRegistry(connection)) return true;
    if (typeof connection.authorizeIndex !== "function") return true;
    const auth = connection.browserAuth ?? connection;
    const secure = ctx.webServer?.protocol === "https:";
    const hasTokenParam = req.url !== void 0 && /[?&]token=/.test(req.url);
    if (!hasTokenParam && typeof auth.isAuthenticated === "function" && !auth.isAuthenticated(req, secure) && typeof auth.launchToken === "string" && auth.launchToken.length > 0) {
      const minted = mintCoreCookie(connection, auth.launchToken, req);
      if (minted !== void 0) {
        res.setHeader("set-cookie", minted);
        return true;
      }
    }
    return connection.authorizeIndex(req, res);
  };
}
function loginLocation(req, config) {
  const configured = config.loginRedirectUrl;
  return configured === void 0 || configured === "" ? loginPath(req, config.webBasePath) : configured;
}
function createGatewayHandler(ctx, config, store, identity, deps = {}) {
  const distRoot = dirname5(config.distIndex);
  const renderIndex = indexRenderer(ctx, config.distIndex);
  const authorizeIndex = createAuthorizeIndex(ctx);
  const serverProtocol = ctx.webServer?.protocol === "https:" ? "https" : "http";
  return async (req, res, admitted) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405);
      res.end();
      return;
    }
    let token = extractSessionToken(req.headers.cookie);
    let session = token === void 0 ? void 0 : store.verify(token);
    const external = pickExternalForRequest(deps.external, deps.externalLocalhost, req.headers);
    if (session === void 0 && config.authApiCookieMode && external !== void 0) {
      try {
        const identityFromApi = await fetchExternalSession(
          req.headers,
          { ...external, method: config.authApiCheckMethod },
          deps.fetchImpl,
          originFromRequest(req.headers, serverProtocol)
        );
        if (deps.users !== void 0) {
          const registered = await deps.users.upsertExternal(identityFromApi.username, identityFromApi.isAdmin).catch(() => void 0);
          if (registered === void 0) throw new Error("external account disabled");
        }
        const created = store.create(identityFromApi.username, identityFromApi.isAdmin);
        if (deps.autoTrust === true && deps.hosts !== void 0) {
          const host = req.headers.host;
          if (typeof host === "string" && host !== "") deps.hosts.learn(host);
        }
        res.setHeader("Set-Cookie", buildCookieHeader(created.token, config.sessionTtl));
        token = created.token;
        session = created;
      } catch {
      }
    }
    if (session === void 0) {
      res.writeHead(302, { Location: loginLocation(req, config) });
      res.end();
      return;
    }
    store.cleanup();
    const rawPath = new URL(req.url ?? "/", "http://x").pathname;
    const pagePeer = admitted ?? (token === void 0 ? void 0 : identity?.peerForSession(token, { username: session.user, isAdmin: session.isAdmin }));
    let refreshedPeer = void 0;
    const refresh = async () => {
      if (!config.authApiRealtimeCheck || !config.authApiCookieMode || external === void 0) return "ok";
      let fresh;
      try {
        const identityFromApi = await fetchExternalSession(
          req.headers,
          { ...external, method: config.authApiCheckMethod },
          deps.fetchImpl,
          originFromRequest(req.headers, serverProtocol)
        );
        if (deps.users !== void 0) {
          const registered = await deps.users.upsertExternal(identityFromApi.username, identityFromApi.isAdmin).catch(() => void 0);
          if (registered === void 0) return "ok";
        }
        fresh = { username: identityFromApi.username, isAdmin: identityFromApi.isAdmin };
      } catch (error) {
        if (isExternalUnauthenticated(error)) return "unauthenticated";
        if (config.authApiFailClosed) fresh = { username: session.user, isAdmin: false };
        else return "ok";
      }
      if (fresh === void 0) return "ok";
      const changed = fresh.username !== session.user || fresh.isAdmin !== session.isAdmin;
      if (!changed) return "ok";
      store.revoke(token);
      const created = store.create(fresh.username, fresh.isAdmin);
      res.setHeader("Set-Cookie", buildCookieHeader(created.token, config.sessionTtl));
      token = created.token;
      session = created;
      if (admitted === void 0 && token !== void 0) {
        refreshedPeer = identity?.peerForSession(token, { username: session.user, isAdmin: session.isAdmin });
      }
      return "ok";
    };
    const render = async () => {
      const outcome = await refresh();
      if (outcome === "unauthenticated") {
        if (token !== void 0) store.revoke(token);
        res.setHeader("Set-Cookie", buildClearCookieHeader());
        res.writeHead(302, { Location: loginLocation(req, config) });
        res.end();
        return null;
      }
      if (deps.provisioner !== void 0) {
        try {
          await deps.provisioner.ensureOnRefresh({ username: session.user, isAdmin: session.isAdmin });
        } catch {
        }
      }
      const renderPeer = refreshedPeer ?? pagePeer;
      const body = config.uiRoleGate && !session.isAdmin ? await applyUiGate(await renderIndex(renderPeer)) : await renderIndex(renderPeer);
      return withBasePathVar(
        withAdminLocalStorageFlag(body, session.isAdmin),
        mountPrefix(req, config.webBasePath)
      );
    };
    await serveStatic(
      decodeURIComponent(rawPath),
      res,
      distRoot,
      config.distIndex,
      () => authorizeIndex(req, res),
      render
    );
  };
}
function hasAuthenticationRegistry(connection) {
  try {
    return connection.authentication !== void 0;
  } catch {
    return false;
  }
}

// src/root-route.ts
function isRootRequest(request) {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  const url = new URL(request.url ?? "/", "http://dsh.invalid");
  if (url.pathname !== "/") return false;
  return url.searchParams.get("token") === null;
}
function createRootRouteListener(gateway) {
  return async (request, response, next) => {
    if (!isRootRequest(request)) {
      await next();
      return;
    }
    await gateway(request, response);
  };
}

// src/remote-guard.ts
var ADMIN_ONLY_NAMESPACES = /* @__PURE__ */ new Set([
  "credentials",
  "settings",
  "agentPresets",
  // DSH 0.1.6-alpha.2: the native plugin manager installs, enables, disables,
  // and removes profile bundles — never reachable by an ordinary user.
  "pluginManager",
  // DSH 0.1.7-alpha.2: the account controller (`namespace: 'account'`) drives
  // the process-wide upstream DeepSeek Platform grant — startSignIn/signOut/
  // cancelSignIn rebind or revoke THE instance's account — and even the read
  // projections (getState/getProfile/getBalance) expose the operator's
  // profile and recharge-wallet balance. Entire namespace is admin-only;
  // ordinary users are denied by default (absent from USER_ALLOWED), this is
  // defense-in-depth, and capabilities.ts mirrors it in the two-segment deny
  // list and the quiet-deny set.
  "account",
  // DSH 0.2.1-alpha.4: the plugin market (`namespace: 'pluginMarket'`) reads
  // and WRITES the instance-wide market index list — `setIndexes` reconfigures
  // which registries every install resolves against — and the same posture as
  // pluginManager applies. Ordinary users are denied by default (absent from
  // USER_ALLOWED), this is defense-in-depth, and capabilities.ts mirrors it in
  // the two-segment deny list and the quiet-deny set.
  "pluginMarket",
  // DSH 0.2.1-rc.2 (dsh-login 0.3.6, issue #4): namespaces the real wire
  // registry carries that the pre-rename allow-list never mentioned. Their
  // methods are admin-only by construction (and already absent from
  // USER_ALLOWED); listing the namespaces keeps this seam explicit so a future
  // USER_ALLOWED edit cannot quietly open host-side code execution
  // (`claudeCodeMods` toggles host integrations, `pluginInventory` enumerates
  // the host plugin tree, `pluginRegistryProbe` is the plugin manager's probe).
  // `dynamicCordisRunner` was removed in 0.3.29: it is now admitted to ordinary
  // users in USER_ALLOWED by deployment policy (the Cordis workbench must boot
  // without `forbidden`), so keeping it here would re-deny at this seam.
  "pluginInventory",
  "pluginRegistryProbe",
  "claudeCodeMods"
]);
var GUARDED_ID_FIELDS = [
  "sessionId",
  "sessionIds",
  "parentSessionId",
  "parentSessionIds",
  "childSessionId",
  "childSessionIds",
  "agentId",
  "workspaceId",
  "beforeSessionId",
  // DSH 0.1.6-alpha.2: the scoped session identity the Gateway's
  // workspaceFileScope lookup resolves for the document-preview surface
  // (`workspaceFiles.*`, `officeToPdf.render`) — carries a SessionId on the
  // wire exactly like `sessionId`.
  "workspaceFileScopeId"
];
function collectIds(value) {
  if (typeof value === "string") return value === "" ? [] : [value];
  if (Array.isArray(value)) return value.flatMap(collectIds);
  if (typeof value === "object" && value !== null) {
    const record = value;
    for (const key of ["id", "sessionId", "sessionIds", "agentId", "workspaceId"]) {
      const nested = record[key];
      if (nested !== void 0) return collectIds(nested);
    }
    for (const [k, v] of Object.entries(record)) {
      if (GUARDED_ID_FIELDS.includes(k)) {
        return collectIds(v);
      }
    }
  }
  return [];
}
function forbidden(namespace, method) {
  return Object.assign(new Error(`dsh-login: forbidden: ${namespace}.${method}`), { code: "forbidden" });
}
function wrapRemoteGateway(gateway, resolveUser, owns = () => false) {
  const allowed = (user, namespace, method) => {
    if (user.isAdmin) return true;
    if (ADMIN_ONLY_NAMESPACES.has(namespace)) return false;
    return USER_ALLOWED.has(`${namespace}.${method}`);
  };
  const ownershipGuarded = (user, request) => {
    if (user.isAdmin) return true;
    for (const field of GUARDED_ID_FIELDS) {
      for (const id of collectIds(request.args[field])) {
        if (id !== "" && !owns(id)) return false;
      }
    }
    return true;
  };
  const refuse = (user, request) => user === void 0 || !allowed(user, request.namespace, request.method) || !ownershipGuarded(user, request);
  return {
    // Forward every non-dispatch member of the live gateway unchanged
    // (e.g. DSH 0.2.0-rc.2's `hasLiveClient()`), then override the two
    // dispatch methods with the guarded implementations.
    ...gateway,
    async invoke(request) {
      if (refuse(resolveUser(), request)) throw forbidden(request.namespace, request.method);
      return gateway.invoke(request);
    },
    async stream(request) {
      if (refuse(resolveUser(), request)) throw forbidden(request.namespace, request.method);
      return gateway.stream(request);
    }
  };
}
function createRemoteIsolation(options) {
  const resolveUser = () => {
    const sid = options.currentSessionId();
    if (sid === void 0) return void 0;
    const adminUser = options.isAdminSession?.(sid);
    if (adminUser !== void 0 && adminUser !== "") {
      return { username: adminUser, isAdmin: true };
    }
    const username = options.ownership.lookup(sid);
    if (username === void 0 || username === "") return void 0;
    return { username, isAdmin: options.isAdmin?.(username) ?? false };
  };
  const owns = (id) => {
    const user = resolveUser();
    if (user === void 0) return false;
    if (user.isAdmin) return true;
    return options.ownership.lookup(id) === user.username;
  };
  return { resolveUser, owns };
}

// src/bridge-list-filter.ts
function extractSessionItems(value) {
  const items = envelopeValue(value);
  if (items === void 0) return void 0;
  const record = items;
  if (!Array.isArray(record.items)) return void 0;
  const headers = [];
  for (const item of record.items) {
    if (typeof item !== "object" || item === null) return void 0;
    const sessionId = item.sessionId;
    if (typeof sessionId !== "string" || sessionId === "") return void 0;
    const parentSessionId = item.parentSessionId;
    headers.push(
      typeof parentSessionId === "string" && parentSessionId !== "" ? { sessionId, parentSessionId } : { sessionId }
    );
  }
  return headers;
}
function envelopeValue(value) {
  if (typeof value !== "object" || value === null) return void 0;
  const result = value.result;
  if (typeof result !== "object" || result === null) return value;
  const record = result;
  return record.ok === true ? record.value : void 0;
}
function ownedSessionClosure(username, items, ownership) {
  const owned = /* @__PURE__ */ new Set();
  for (const [sid, owner] of ownership.entries()) {
    if (owner === username) owned.add(sid);
  }
  const byParent = /* @__PURE__ */ new Map();
  for (const item of items) {
    if (item.parentSessionId === void 0) continue;
    const list2 = byParent.get(item.parentSessionId);
    if (list2 === void 0) byParent.set(item.parentSessionId, [item.sessionId]);
    else list2.push(item.sessionId);
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const sid of [...owned]) {
      for (const child of byParent.get(sid) ?? []) {
        if (!owned.has(child)) {
          owned.add(child);
          ownership.record(child, username);
          grew = true;
        }
      }
    }
  }
  return owned;
}
async function probeOwnedSessionIds(username, ownership, gateway) {
  let items = [];
  if (gateway !== void 0) {
    try {
      const value = await gateway.invoke({ namespace: "session", method: "list", args: {} });
      const extracted = extractSessionItems(value);
      if (extracted !== void 0) items = extracted;
    } catch {
    }
  }
  return ownedSessionClosure(username, items, ownership);
}
function filterSessionItemsValue(value, owned) {
  if (typeof value !== "object" || value === null) return void 0;
  const payload = envelopeValue(value);
  if (payload === void 0) return void 0;
  const record = payload;
  if (!Array.isArray(record.items)) return void 0;
  const items = [];
  for (const item of record.items) {
    if (typeof item !== "object" || item === null) return void 0;
    const sessionId = item.sessionId;
    if (typeof sessionId !== "string" || sessionId === "") return void 0;
    if (owned.has(sessionId)) items.push(item);
  }
  const filtered = { ...payload, items };
  if (value.result !== void 0) {
    return { ...value, result: { ok: true, value: filtered } };
  }
  return filtered;
}
function filterWorkspaceListValue(value, owned) {
  if (typeof value !== "object" || value === null) return void 0;
  const payload = envelopeValue(value);
  if (payload === void 0) return void 0;
  const record = payload;
  if (!Array.isArray(record.items) || !Array.isArray(record.archivedSessionIds)) return void 0;
  const items = [];
  for (const workspace of record.items) {
    if (typeof workspace !== "object" || workspace === null) return void 0;
    const sessionIds = workspace.sessionIds;
    if (!Array.isArray(sessionIds)) return void 0;
    const kept = sessionIds.filter((id) => typeof id === "string" && owned.has(id));
    if (kept.length > 0) items.push({ ...workspace, sessionIds: kept });
  }
  const archivedSessionIds = record.archivedSessionIds.filter(
    (id) => typeof id === "string" && owned.has(id)
  );
  const filtered = { ...payload, items, archivedSessionIds };
  if (value.result !== void 0) {
    return { ...value, result: { ok: true, value: filtered } };
  }
  return filtered;
}
var RECORD_METHODS = /* @__PURE__ */ new Set(["session.create", "session.fork", "workspace.create"]);
var FILTER_METHODS = /* @__PURE__ */ new Set(["session.list", "session.search", "workspace.list"]);
function recordOwnershipFromResponse(envelope, username, ownership) {
  const payload = envelopeValue(envelope);
  if (typeof payload !== "object" || payload === null) return;
  const sessionId = payload.sessionId;
  const id = payload.id;
  if (typeof sessionId === "string" && sessionId !== "") {
    ownership.record(sessionId, username);
    return;
  }
  if (typeof id === "string" && id !== "") ownership.record(id, username);
  const workspace = payload.workspace;
  if (typeof workspace === "object" && workspace !== null) {
    const workspaceId = workspace.workspaceId;
    if (typeof workspaceId === "string" && workspaceId !== "") ownership.record(workspaceId, username);
  }
}

// src/dispatch-guard.ts
var REMOTE_EVENT_STREAM_ENDPOINT = "$events";
var REMOTE_EVENT_RESULT_ENDPOINT = "$events/result";
var WORKSPACE_FOLLOW_ENDPOINT = "workspace/follow";
var WRAPPER_CACHE_LIMIT = 1024;
var PEER_USER = /* @__PURE__ */ Symbol("dsh-login.peer-user");
function deniedRpc() {
  return { ok: false, error: { code: "forbidden", message: "not permitted for this user", details: {} } };
}
function deniedStreamError(endpoint) {
  return Object.assign(new Error(`dsh-login: forbidden stream: ${endpoint}`), { code: "forbidden" });
}
function peerUser(peer) {
  if (typeof peer !== "object" || peer === null) return void 0;
  const tagged = peer;
  const user = tagged[PEER_USER];
  if (typeof user !== "object" || user === null) return void 0;
  const username = user.username;
  if (typeof username !== "string" || username === "") return void 0;
  return { username, isAdmin: user.isAdmin === true };
}
function installAdmitShadow(connection, deps, warn) {
  const target = connection;
  if (typeof target.admit !== "function") {
    warn("dsh-login: stream guard skipped \u2014 connection service has no admit(request) surface");
    return () => {
    };
  }
  const original = target.admit;
  const hadOwnAdmit = Object.prototype.hasOwnProperty.call(target, "admit");
  const browserPeer = target.browserPeer;
  const wrappers = /* @__PURE__ */ new Map();
  const shadow = function admit(request) {
    const admission = original.call(this, request);
    if (typeof admission !== "object" || admission === null) return admission;
    if (admission.peer === void 0 || admission.peer === null) return admission;
    const isBrowser = browserPeer !== void 0 && admission.peer === browserPeer;
    const token = extractSessionToken(request.headers?.cookie);
    if (token !== void 0) {
      const session = deps.store.verify(token);
      if (session !== void 0) {
        return { ...admission, peer: wrapTagged(admission.peer, { username: session.user, isAdmin: session.isAdmin }, token, wrappers) };
      }
    }
    return isBrowser ? { rejection: 401 } : admission;
  };
  target.admit = shadow;
  return () => {
    if (target.admit !== shadow) return;
    if (hadOwnAdmit) target.admit = original;
    else delete target.admit;
  };
}
function tagPeer(peer, user) {
  const tagged = peer;
  if (tagged[PEER_USER] !== void 0) return;
  try {
    Object.defineProperty(peer, PEER_USER, { value: user, enumerable: false, writable: false, configurable: true });
  } catch {
  }
}
function wrapTagged(peer, user, token, cache) {
  const key = `${peer.id}|${token}`;
  const existing = cache.get(key);
  if (existing !== void 0) return existing;
  const wrapper = Object.create(peer);
  Object.defineProperty(wrapper, PEER_USER, { value: user, enumerable: false, writable: false, configurable: false });
  cache.set(key, wrapper);
  if (cache.size > WRAPPER_CACHE_LIMIT) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  return wrapper;
}
function installDispatchShadows(gateway, deps, warn) {
  if (gateway === void 0) {
    warn("dsh-login: stream guard skipped \u2014 typertGateway service is unavailable");
    return () => {
    };
  }
  const target = gateway;
  const uninstalls = [];
  if (typeof target.dispatchRpc === "function") {
    uninstalls.push(shadowRpc(target, deps, warn));
  } else {
    warn("dsh-login: stream guard skipped \u2014 gateway service has no dispatchRpc surface");
  }
  if (typeof target.openWireStream === "function") {
    uninstalls.push(shadowStream(target, deps, warn));
  } else {
    warn("dsh-login: stream guard skipped \u2014 gateway service has no openWireStream surface (streaming methods stay unguarded)");
  }
  return () => {
    for (const uninstall of uninstalls) uninstall();
  };
}
function shadowRpc(target, deps, warn) {
  const original = target.dispatchRpc;
  const hadOwn = Object.prototype.hasOwnProperty.call(target, "dispatchRpc");
  const warnedUnknown = /* @__PURE__ */ new Set();
  const shadow = function dispatchRpc(...args) {
    if (dispatchVerdict(args[0], args[1], args[3], deps, warnedUnknown, warn) === "deny") return deniedRpc();
    return original.apply(this, args);
  };
  target.dispatchRpc = shadow;
  return () => {
    if (target.dispatchRpc !== shadow) return;
    if (hadOwn) target.dispatchRpc = original;
    else delete target.dispatchRpc;
  };
}
function shadowStream(target, deps, warn) {
  const original = target.openWireStream;
  const hadOwn = Object.prototype.hasOwnProperty.call(target, "openWireStream");
  const warnedUnknown = /* @__PURE__ */ new Set();
  const shadow = async function openWireStream(...args) {
    const endpoint = args[0];
    if (dispatchVerdict(endpoint, args[1], args[3], deps, warnedUnknown, warn) === "deny") {
      throw deniedStreamError(typeof endpoint === "string" ? endpoint : "stream");
    }
    const result = await original.apply(this, args);
    if (endpoint === WORKSPACE_FOLLOW_ENDPOINT) {
      return wrapFollowSource(result, args[3], deps, warn);
    }
    return result;
  };
  target.openWireStream = shadow;
  return () => {
    if (target.openWireStream !== shadow) return;
    if (hadOwn) target.openWireStream = original;
    else delete target.openWireStream;
  };
}
function dispatchVerdict(endpoint, payload, peer, deps, warnedUnknown, warn) {
  const user = peerUser(peer);
  if (user === void 0) return "pass";
  if (user.isAdmin) return "pass";
  if (typeof endpoint !== "string" || endpoint === "") return "pass";
  if (endpoint === REMOTE_EVENT_STREAM_ENDPOINT || endpoint === REMOTE_EVENT_RESULT_ENDPOINT) return "pass";
  const parts = endpoint.split("/");
  if (parts.length !== 2) return "pass";
  const dotted = `${parts[0]}.${parts[1]}`;
  const classification = classifyWireMethod(dotted);
  if (classification !== "user") {
    if (classification === "unknown" && !warnedUnknown.has(dotted)) {
      warnedUnknown.add(dotted);
      warn(`dsh-login: stream guard denied unknown wire method '${dotted}' \u2014 upstream may have renamed it; refresh src/api-filter.ts`);
    }
    return "deny";
  }
  const args = readDispatchArgs(payload);
  for (const id of guardedIds(args)) {
    if (deps.ownership.lookup(id) !== user.username) return "deny";
  }
  return "pass";
}
function readDispatchArgs(payload) {
  if (typeof payload !== "object" || payload === null) return void 0;
  return payload.args;
}
function guardedIds(args) {
  if (typeof args !== "object" || args === null) return [];
  const ids = [];
  for (const [key, value] of Object.entries(args)) {
    if (!GUARDED_ID_FIELDS.includes(key)) continue;
    for (const id of collectIds(value)) ids.push(id);
  }
  return ids;
}
function wrapFollowSource(source, peer, deps, warn) {
  const user = peerUser(peer);
  if (user === void 0 || user.isAdmin) return source;
  if (typeof source !== "object" || source === null) return source;
  if (typeof source[Symbol.asyncIterator] !== "function") {
    warn("dsh-login: workspace.follow guard skipped \u2014 upstream stream handle is not async-iterable");
    return source;
  }
  return filterWorkspaceFollowFrames(source, deps, user);
}
async function* filterWorkspaceFollowFrames(source, deps, user) {
  const model = /* @__PURE__ */ new Map();
  const delivered = /* @__PURE__ */ new Set();
  let order = [];
  let archived = [];
  let pinned = [];
  const stringList = (value) => Array.isArray(value) ? value.filter((entry) => typeof entry === "string" && entry !== "") : [];
  const ownsWorkspace = (item, owned) => {
    const workspaceId = item.workspaceId;
    if (typeof workspaceId !== "string" || workspaceId === "") return false;
    if (deps.ownership.lookup(workspaceId) === user.username) return true;
    for (const sessionId of stringList(item.sessionIds)) {
      if (owned.has(sessionId)) return true;
    }
    return false;
  };
  const narrowItem = (item, owned) => ({
    ...item,
    sessionIds: stringList(item.sessionIds).filter((sessionId) => owned.has(sessionId))
  });
  const filteredBaseline = (owned) => {
    const ids = order.length > 0 ? order : [...model.keys()];
    const items = [];
    for (const id of ids) {
      const item = model.get(id);
      if (item !== void 0 && ownsWorkspace(item, owned)) items.push(narrowItem(item, owned));
    }
    return {
      type: "replace",
      value: {
        items,
        archivedSessionIds: archived.filter((sessionId) => owned.has(sessionId)),
        pinnedSessionIds: pinned.filter((sessionId) => owned.has(sessionId))
      }
    };
  };
  const visibleId = (id, owned) => {
    const item = model.get(id);
    return item !== void 0 && ownsWorkspace(item, owned);
  };
  for await (const raw of source) {
    if (typeof raw !== "object" || raw === null) continue;
    const frame = raw;
    const owned = await probeOwnedSessionIds(user.username, deps.ownership, deps.sessionSource());
    switch (frame.type) {
      case "baseline":
      case "replace": {
        const value = frame.value;
        if (typeof value !== "object" || value === null || !Array.isArray(value.items)) continue;
        const baseline = value;
        model.clear();
        delivered.clear();
        archived = stringList(baseline.archivedSessionIds);
        pinned = stringList(baseline.pinnedSessionIds);
        const items = [];
        for (const entry of baseline.items) {
          if (typeof entry !== "object" || entry === null) continue;
          const item = entry;
          const workspaceId = item.workspaceId;
          if (typeof workspaceId !== "string" || workspaceId === "") continue;
          model.set(workspaceId, item);
          if (ownsWorkspace(item, owned)) {
            delivered.add(workspaceId);
            items.push(narrowItem(item, owned));
          }
        }
        yield {
          type: frame.type,
          value: {
            ...baseline,
            items,
            archivedSessionIds: archived.filter((sessionId) => owned.has(sessionId)),
            pinnedSessionIds: pinned.filter((sessionId) => owned.has(sessionId))
          }
        };
        break;
      }
      case "upsert": {
        const workspace = frame.workspace;
        if (typeof workspace !== "object" || workspace === null) continue;
        const item = workspace;
        const workspaceId = item.workspaceId;
        if (typeof workspaceId !== "string" || workspaceId === "") continue;
        model.set(workspaceId, item);
        if (ownsWorkspace(item, owned)) {
          delivered.add(workspaceId);
          yield { type: "upsert", workspace: narrowItem(item, owned) };
        } else if (delivered.has(workspaceId)) {
          delivered.delete(workspaceId);
          yield filteredBaseline(owned);
        }
        break;
      }
      case "remove": {
        const workspaceId = frame.workspaceId;
        if (typeof workspaceId !== "string" || workspaceId === "") continue;
        model.delete(workspaceId);
        if (delivered.delete(workspaceId)) yield frame;
        break;
      }
      case "order": {
        order = stringList(frame.workspaceIds);
        if (delivered.size === 0) break;
        let lost = false;
        for (const id of delivered) {
          if (!visibleId(id, owned)) {
            lost = true;
            break;
          }
        }
        if (lost) {
          yield filteredBaseline(owned);
          break;
        }
        const ids = order.length > 0 ? order : [...model.keys()];
        yield { type: "order", workspaceIds: ids.filter((id) => visibleId(id, owned)) };
        break;
      }
      case "archived": {
        archived = stringList(frame.archivedSessionIds);
        yield { type: "archived", archivedSessionIds: archived.filter((sessionId) => owned.has(sessionId)) };
        break;
      }
      case "pinned": {
        pinned = stringList(frame.pinnedSessionIds);
        yield { type: "pinned", pinnedSessionIds: pinned.filter((sessionId) => owned.has(sessionId)) };
        break;
      }
      default:
        continue;
    }
  }
}

// src/web-auth.ts
var DSH_LOGIN_AUTH_SERVICE = "dshLoginAuth";
var PEER_CACHE_LIMIT = 256;
function readHeader(headers, name2) {
  if (headers === void 0) return void 0;
  const get = headers.get;
  if (typeof get === "function") return get.call(headers, name2) ?? void 0;
  const record = headers;
  const value = record[name2];
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.join("; ");
  return void 0;
}
function sessionFromHeaders(headers, store) {
  const token = extractSessionToken(readHeader(headers, "cookie"));
  if (token === void 0) return void 0;
  const session = store.verify(token);
  if (session === void 0) return void 0;
  return { token, user: { username: session.user, isAdmin: session.isAdmin } };
}
function localUser(session) {
  return {
    username: session.user,
    isAdmin: session.isAdmin,
    roles: [session.isAdmin ? "admin" : "user"],
    source: "local"
  };
}
function localSession(headers, store) {
  const token = tokenFromHeaders(headers);
  return token === void 0 ? void 0 : store.verify(token);
}
function tokenFromHeaders(headers) {
  return extractSessionToken(readHeader(headers, "cookie"));
}
function createDshLoginAuthService(store, options = {}) {
  const whoami = async (headers) => {
    const source = headers ?? {};
    const checkedAt = Date.now();
    const local = localSession(headers, store);
    const external = pickExternalForRequest(
      options.external?.(),
      options.externalLocalhost?.(),
      source
    );
    if (external === void 0) {
      if (local === void 0) {
        return {
          state: "anonymous",
          authenticated: false,
          verified: true,
          user: null,
          checkedAt,
          reason: "no-session"
        };
      }
      return {
        state: "authenticated",
        authenticated: true,
        verified: true,
        user: localUser(local),
        expiresAt: local.expiresAt,
        checkedAt
      };
    }
    try {
      const identity = await fetchExternalSession(
        source,
        { ...external, method: options.checkMethod?.() ?? external.method },
        options.fetchImpl,
        originFromRequest(source, "http")
      );
      return {
        state: "authenticated",
        authenticated: true,
        verified: true,
        user: {
          username: identity.username,
          isAdmin: identity.isAdmin,
          roles: identity.roles,
          source: "external"
        },
        ...local !== void 0 && local.user === identity.username ? { expiresAt: local.expiresAt } : {},
        checkedAt
      };
    } catch (error) {
      if (isExternalUnauthenticated(error)) {
        return {
          state: "anonymous",
          authenticated: false,
          verified: true,
          user: null,
          checkedAt,
          reason: "external-unauthenticated"
        };
      }
      if (local !== void 0) {
        return {
          state: "authenticated",
          authenticated: true,
          verified: false,
          user: localUser(local),
          expiresAt: local.expiresAt,
          checkedAt,
          reason: "external-unavailable"
        };
      }
      return {
        state: "unavailable",
        authenticated: false,
        verified: false,
        user: null,
        checkedAt,
        reason: "external-unavailable"
      };
    }
  };
  return {
    version: 1,
    authenticate(headers) {
      return sessionFromHeaders(headers, store)?.user;
    },
    async resolveIdentity(headers) {
      const session = sessionFromHeaders(headers, store)?.user;
      if (session?.isAdmin === true) return session;
      const source = headers ?? {};
      const external = pickExternalForRequest(
        options.external?.(),
        options.externalLocalhost?.(),
        source
      );
      if (external !== void 0) {
        try {
          const identity = await fetchExternalSession(
            source,
            { ...external, method: options.checkMethod?.() ?? external.method },
            options.fetchImpl,
            originFromRequest(source, "http")
          );
          return { username: identity.username, isAdmin: identity.isAdmin };
        } catch {
        }
      }
      return session;
    },
    whoami,
    async isAdmin(headers) {
      return (await whoami(headers)).user?.isAdmin === true;
    }
  };
}
function createWebIdentity(ctx, store) {
  const peers = /* @__PURE__ */ new Map();
  const connection = () => ctx.get("connection");
  function peerForSession(token, user) {
    const existing = peers.get(token);
    if (existing !== void 0) return existing;
    const service = connection();
    if (typeof service?.createPeer !== "function") return void 0;
    if (peers.size >= PEER_CACHE_LIMIT) {
      const oldest = peers.keys().next();
      if (!oldest.done) {
        const evicted = peers.get(oldest.value);
        peers.delete(oldest.value);
        if (evicted !== void 0) void evicted.dispose().catch(() => {
        });
      }
    }
    const peer = service.createPeer({ principal: { kind: "owner" } });
    tagPeer(peer, user);
    peers.set(token, peer);
    return peer;
  }
  function authenticate(headers) {
    const session = sessionFromHeaders(headers, store);
    if (session === void 0) return void 0;
    return peerForSession(session.token, session.user);
  }
  function register(service) {
    const authentication = service.authentication;
    if (authentication === void 0) return () => {
    };
    const off = authentication.register({ authenticate: (request) => authenticate(request.headers) });
    return () => {
      void off().catch(() => {
      });
    };
  }
  function disposeAll() {
    const cached = [...peers.values()];
    peers.clear();
    for (const peer of cached) void peer.dispose().catch(() => {
    });
  }
  return { peerForSession, authenticate, register, disposeAll };
}

// src/api-bridge-auth.ts
var DENY_BODY_LIMIT_BYTES = 1 << 20;
function endpointFromUrl(url) {
  if (url === void 0) return void 0;
  const path = url.split("?")[0].split("#")[0];
  if (!path.startsWith("/api/")) return void 0;
  return path.slice("/api/".length).split("/").join(".");
}
function createApiBridgeAuth(deps) {
  const deny403 = (response) => {
    response.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
    response.end("forbidden");
  };
  const denyQuiet = async (request, response) => {
    const rpcId = await readRequestRpcId(request);
    if (rpcId === void 0) {
      deny403(response);
      return;
    }
    const body = JSON.stringify({
      type: "server-response",
      rpcId,
      result: { ok: false, error: { code: "forbidden", message: "not permitted for this user", details: {} } }
    });
    response.writeHead(200, {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(body))
    });
    response.end(body);
  };
  return async (request, response, next) => {
    const token = extractSessionToken(request.headers.cookie);
    const session = token === void 0 ? void 0 : store_verify(deps, token);
    if (session === void 0) {
      response.writeHead(401, { "content-type": "text/plain; charset=utf-8" });
      response.end("unauthorized");
      return;
    }
    deps.store.cleanup();
    const user = { username: session.user, isAdmin: session.isAdmin };
    if (request.method !== "POST") return next();
    if (user.isAdmin) {
      const adminEndpoint = endpointFromUrl(request.url);
      if (adminEndpoint !== void 0 && RECORD_METHODS.has(adminEndpoint)) {
        attachResponseTee(response, {
          endpoint: adminEndpoint,
          username: user.username,
          ownership: deps.ownership,
          owned: void 0
        });
      }
      return next();
    }
    if (deps.provisioner !== void 0) {
      void deps.provisioner.ensure(user).catch(() => {
      });
    }
    const endpoint = endpointFromUrl(request.url);
    if (endpoint === void 0) return next();
    if (!USER_ALLOWED.has(endpoint)) {
      if (!isKnownWireMethod(endpoint)) {
        try {
          deps.onUnknownMethod?.(endpoint, user.username);
        } catch {
        }
      }
      if (deps.quietDenials) {
        await denyQuiet(request, response);
        return;
      }
      deny403(response);
      return;
    }
    if (FILTER_METHODS.has(endpoint) || RECORD_METHODS.has(endpoint)) {
      const owned = FILTER_METHODS.has(endpoint) ? await resolveOwned(deps, user.username) : void 0;
      attachResponseTee(response, {
        endpoint,
        username: user.username,
        ownership: deps.ownership,
        owned
      });
    }
    return next();
  };
}
function store_verify(deps, token) {
  return deps.store.verify(token);
}
async function resolveOwned(deps, username) {
  if (deps.ownedProvider === void 0) return void 0;
  try {
    return await deps.ownedProvider(username);
  } catch {
    return void 0;
  }
}
async function readRequestRpcId(request) {
  try {
    const chunks = [];
    let size = 0;
    request.setEncoding?.("utf8");
    for await (const chunk of request) {
      const piece = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      size += piece.length;
      if (size > DENY_BODY_LIMIT_BYTES) return void 0;
      chunks.push(piece);
    }
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (parsed.type !== "client-request" || typeof parsed.rpcId !== "string" || parsed.rpcId === "") {
      return void 0;
    }
    return parsed.rpcId;
  } catch {
    return void 0;
  }
}
function attachResponseTee(response, context) {
  const raw = response;
  const rawWriteHead = raw.writeHead.bind(response);
  const rawSetHeader = raw.setHeader.bind(response);
  const rawWrite = raw.write.bind(response);
  const rawEnd = raw.end.bind(response);
  const headers = {};
  let status;
  let statusMessage;
  const chunks = [];
  let finalCallback;
  let flushed = false;
  const captureHeader = (name2, value) => {
    headers[String(name2).toLowerCase()] = value;
  };
  response.setHeader = function(name2, value) {
    captureHeader(name2, value);
    return this;
  };
  response.writeHead = function(...args) {
    const first = args[0];
    if (typeof first === "number") status = first;
    for (const arg of args.slice(1)) {
      if (typeof arg === "string" && statusMessage === void 0 && status !== void 0 && args.length === 2) {
        statusMessage = arg;
        continue;
      }
      if (typeof arg === "object" && arg !== null) {
        for (const [key, value] of Object.entries(arg)) {
          captureHeader(key, value);
        }
      }
    }
    return this;
  };
  response.write = function(...args) {
    captureChunk(args);
    return true;
  };
  response.end = function(...args) {
    captureChunk(args);
    flush();
    return this;
  };
  function captureChunk(args) {
    let cb;
    for (let index = args.length - 1; index >= 0; index -= 1) {
      const arg = args[index];
      if (typeof arg === "function") {
        cb = arg;
        continue;
      }
      if (arg !== void 0 && arg !== null && arg !== 0) break;
    }
    const first = args[0];
    if (typeof first === "string" || first instanceof Buffer || first instanceof Uint8Array) {
      const encoding = typeof args[1] === "string" ? args[1] : "utf8";
      const data = first instanceof Buffer ? first : Buffer.from(first, encoding);
      chunks.push({ data, cb });
    } else if (cb !== void 0 && chunks.length > 0) {
      chunks[chunks.length - 1].cb = cb;
    } else if (cb !== void 0) {
      finalCallback = cb;
    }
  }
  function flush() {
    if (flushed) return;
    flushed = true;
    const original = Buffer.concat(chunks.map((chunk) => chunk.data));
    let body = original;
    let replayHeaders = true;
    try {
      if (status === 200 && isJsonBody(headers)) {
        const parsed = JSON.parse(original.toString("utf8"));
        if (FILTER_METHODS.has(context.endpoint)) {
          if (context.owned !== void 0) {
            const filtered = context.endpoint === "workspace.list" ? filterWorkspaceListValue(parsed, context.owned) : filterSessionItemsValue(parsed, context.owned);
            if (filtered !== void 0) body = Buffer.from(JSON.stringify(filtered), "utf8");
          }
        } else {
          recordOwnershipFromResponse(parsed, context.username, context.ownership);
        }
      }
    } catch {
    }
    void replayHeaders;
    if (!response.headersSent) {
      const outgoing = {};
      for (const [key, value] of Object.entries(headers)) {
        if (value !== void 0) outgoing[key] = value;
      }
      if (status !== void 0 || chunks.length > 0) {
        outgoing["content-length"] = String(body.length);
        delete outgoing["transfer-encoding"];
      }
      rawWriteHead(status ?? 200, statusMessage ?? "", outgoing);
    }
    if (body !== original) {
      const last = chunks[chunks.length - 1];
      if (last?.cb !== void 0) rawWrite(body, last.cb);
      else rawWrite(body);
    } else {
      for (const chunk of chunks) {
        if (chunk.cb !== void 0) {
          rawWrite(chunk.data, chunk.cb);
        } else {
          rawWrite(chunk.data);
        }
      }
    }
    if (finalCallback !== void 0) rawEnd(finalCallback);
    else rawEnd();
  }
}
function isJsonBody(headers) {
  const type = headers["content-type"];
  return typeof type === "string" && type.includes("application/json");
}

// src/provision.ts
import { access, chmod, mkdir as mkdir5, realpath, stat } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { join as join2, resolve as resolve2 } from "node:path";
function samePath(left, right) {
  const normal = (value) => {
    const trimmed = value.replace(/[\\/]+$/, "");
    return process.platform === "win32" ? trimmed.replace(/\\/g, "/").toLowerCase() : trimmed;
  };
  return normal(left) === normal(right);
}
async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}
var SANDBOX_MODE = 448;
async function ensureWritableDirectory(path) {
  await mkdir5(path, { recursive: true, mode: SANDBOX_MODE });
  const writable = async () => {
    if (!await isDirectory(path)) return false;
    try {
      await access(path, fsConstants.W_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (await writable()) return;
  await chmod(path, SANDBOX_MODE);
  if (!await writable()) {
    throw new Error(`dsh-login: default workspace directory is not writable: ${path}`);
  }
}
async function canonicalPath(path) {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}
function sandboxSegment(username) {
  return username.split(/[/\\]/).join("_").replace(/\.\.+/g, "_").replace(/^\.+/, "_").replace(/[^A-Za-z0-9._-]/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "").slice(0, 96) || "user";
}
var DefaultWorkspaceProvisioner = class {
  constructor(deps) {
    this.deps = deps;
  }
  deps;
  done = /* @__PURE__ */ new Set();
  /** Workspaces already registered but not yet seeded with a session, by username. */
  pending = /* @__PURE__ */ new Map();
  /** Successfully provisioned workspace id per username, for refresh-time checks. */
  workspaces = /* @__PURE__ */ new Map();
  /** Absolute per-user sandbox path (kept in one place so every check agrees). */
  workspaceDir(username) {
    return resolve2(join2(this.deps.workspaceRoot, sandboxSegment(username)));
  }
  /**
   * 页面刷新时调用：复查当前用户的默认工作区是否仍然可用。目录被删、或
   * 某个用户的工作区注册被删除时，清掉一次性缓存后重新创建/注册并播种会话；
   * 目录和注册都还在时复用 `ensure` 的幂等语义，不会重复建工作区。
   * 所有检查都是 best-effort：读注册失败不会阻断页面，后续 /api 请求仍会重试。
   */
  async ensureOnRefresh(user) {
    if (user.isAdmin) return;
    if (this.deps.enabled !== void 0 && !this.deps.enabled()) {
      this.done.delete(user.username);
      return;
    }
    const dir = this.workspaceDir(user.username);
    const dirExists = await isDirectory(dir);
    const registry = this.deps.workspaceRegistry ?? this.deps.getRegistry?.();
    let registrationMissing = false;
    if (registry !== void 0) {
      const remembered = this.workspaces.get(user.username) ?? this.pending.get(user.username);
      if (remembered !== void 0 && typeof registry.get === "function") {
        try {
          registrationMissing = registry.get(remembered) === void 0;
        } catch {
          registrationMissing = false;
        }
      }
      if (!registrationMissing && typeof registry.list === "function") {
        try {
          const canonical = dirExists ? await canonicalPath(dir) : dir;
          const rows = registry.list();
          registrationMissing = !rows.some((row) => samePath(row.path, dir) || samePath(row.path, canonical));
        } catch {
          registrationMissing = false;
        }
      }
    }
    if (!dirExists || registrationMissing) {
      this.done.delete(user.username);
      this.pending.delete(user.username);
      this.workspaces.delete(user.username);
    }
    await this.ensure(user);
  }
  /**
   * Ensure `user` has a default workspace+sandbox. A no-op for admins and
   * for users already provisioned this run; skipped (without marking done)
   * while the toggle is off or no registry is resolvable yet.
   * Best-effort: any error is swallowed so the triggering request survives;
   * a partially completed provisioning (workspace created, session seed
   * failed) stays pending and retries only the missing half.
   */
  async ensure(user) {
    if (user.isAdmin) return;
    if (this.deps.enabled !== void 0 && !this.deps.enabled()) {
      this.done.delete(user.username);
      return;
    }
    if (this.done.has(user.username)) return;
    const registry = this.deps.workspaceRegistry ?? this.deps.getRegistry?.();
    if (registry === void 0) return;
    this.done.add(user.username);
    try {
      await this.provision(user.username, registry);
    } catch {
      this.done.delete(user.username);
    }
  }
  async provision(username, registry) {
    let workspaceId = this.pending.get(username);
    if (workspaceId === void 0) {
      const dir = this.workspaceDir(username);
      await ensureWritableDirectory(dir);
      const workspace = await registry.create(dir, this.deps.title ?? username);
      workspaceId = workspace.id;
      this.pending.set(username, workspaceId);
    } else {
      await ensureWritableDirectory(this.workspaceDir(username));
    }
    this.deps.ownership.record(workspaceId, username);
    const api = this.deps.getApi();
    const create = api?.sessions?.create;
    if (create === void 0) {
      throw new Error("dsh-login: no session.create adapter available for default-workspace provisioning");
    }
    const res = await create({ rpcId: "dsh-login-default-workspace", payload: { workspaceId } });
    if (res?.result?.ok !== true || typeof res.result.value?.sessionId !== "string") {
      throw new Error("dsh-login: session.create returned no usable sessionId for default-workspace provisioning");
    }
    this.deps.ownership.record(res.result.value.sessionId, username);
    this.pending.delete(username);
    this.workspaces.set(username, workspaceId);
  }
};

// src/host-session-access.ts
function tryGetService(ctx, key) {
  try {
    const get = ctx.get;
    return get.call(ctx, key);
  } catch {
    return void 0;
  }
}
function extractSessionId(value) {
  if (typeof value !== "object" || value === null) return void 0;
  const direct = value.sessionId;
  if (typeof direct === "string" && direct !== "") return direct;
  for (const level of [value.value, envelopeValue(value)]) {
    if (typeof level !== "object" || level === null) continue;
    const sessionId = level.sessionId;
    if (typeof sessionId === "string" && sessionId !== "") return sessionId;
  }
  return void 0;
}
async function createSessionValue(ctx, payload) {
  const controller = tryGetService(ctx, "sessionController");
  if (typeof controller?.create === "function") {
    return controller.create(payload);
  }
  const gateway = tryGetService(ctx, "typertGateway");
  if (typeof gateway?.invoke === "function") {
    return gateway.invoke({ namespace: "session", method: "create", args: payload });
  }
  throw new Error("dsh-login: neither sessionController nor typertGateway is available for session.create");
}
function createHostSessionApi(ctx) {
  return () => ({
    sessions: {
      create: async (request) => {
        const value = await createSessionValue(ctx, request.payload);
        const sessionId = extractSessionId(value);
        if (sessionId === void 0) {
          throw new Error("dsh-login: session.create returned no sessionId");
        }
        return { result: { ok: true, value: { sessionId } } };
      }
    }
  });
}
function createHostSessionSource(ctx) {
  return {
    async invoke() {
      const controller = tryGetService(ctx, "sessionController");
      if (typeof controller?.list === "function") {
        return controller.list({}, new AbortController().signal);
      }
      const gateway = tryGetService(ctx, "typertGateway");
      if (typeof gateway?.invoke === "function") {
        return gateway.invoke({ namespace: "session", method: "list", args: {} });
      }
      throw new Error("dsh-login: neither sessionController nor typertGateway is available for session.list");
    }
  };
}

// src/http-json.ts
import { homedir } from "node:os";
import { join as join3 } from "node:path";
var MAX_JSON_BODY_BYTES = 8192;
async function readBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    if (Buffer.concat(chunks).length > maxBytes) {
      throw new Error("body too large");
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}
function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}
function resolveDshHome() {
  const env = process.env.DSH_HOME;
  return env !== void 0 && env.length > 0 ? env : join3(homedir(), ".dsh");
}

// src/login-api.ts
async function parseCredentials(req) {
  let body;
  try {
    body = await readBody(req);
  } catch {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof parsed.username !== "string" || typeof parsed.password !== "string") return null;
  return { username: parsed.username, password: parsed.password };
}
function learnRequestHost(req, hosts) {
  const host = req.headers.host;
  if (typeof host === "string" && host.length > 0) hosts.learn(host);
}
function createLoginHandler(deps) {
  return async (req, res) => {
    const creds = await parseCredentials(req);
    if (creds === null) {
      sendJson(res, 400, { error: "bad request" });
      return;
    }
    let username;
    let isAdmin;
    const external = pickExternalForRequest(deps.external, deps.externalLocalhost, req.headers);
    if (external !== void 0) {
      try {
        const identity = await fetchExternalIdentity(
          creds,
          req.headers,
          external,
          deps.fetchImpl,
          originFromRequest(req.headers)
        );
        const registered = await deps.users.upsertExternal(identity.username, identity.isAdmin).catch(() => void 0);
        if (registered === void 0) throw new Error("external account disabled");
        username = identity.username;
        isAdmin = identity.isAdmin;
      } catch {
        const body = { error: "external authentication failed" };
        if (deps.loginRedirectUrl !== void 0 && deps.loginRedirectUrl !== "") {
          body.redirectUrl = deps.loginRedirectUrl;
        }
        sendJson(res, 401, body);
        return;
      }
    } else {
      if (await deps.users.isEmpty()) {
        sendJson(res, 500, { error: "no users configured" });
        return;
      }
      const record = await deps.users.verify(creds.username, creds.password);
      if (record === void 0) {
        sendJson(res, 401, { error: "invalid credentials" });
        return;
      }
      username = record.username;
      isAdmin = record.isAdmin;
      await deps.users.touchLastLogin(username).catch(() => {
      });
    }
    const session = deps.store.create(username, isAdmin);
    if (deps.autoTrust === true && deps.hosts !== void 0) learnRequestHost(req, deps.hosts);
    res.setHeader("Set-Cookie", buildCookieHeader(session.token, deps.sessionTtl));
    sendJson(res, 200, { ok: true });
  };
}
function createLogoutHandler(store) {
  return async (req, res) => {
    const token = extractSessionToken(req.headers.cookie);
    if (token !== void 0) store.revoke(token);
    res.setHeader("Set-Cookie", buildClearCookieHeader());
    res.writeHead(200);
    res.end();
  };
}
function createLogoutRedirectHandler(store, basePath = "") {
  return async (req, res) => {
    const token = extractSessionToken(req.headers.cookie);
    if (token !== void 0) store.revoke(token);
    res.setHeader("Set-Cookie", buildClearCookieHeader());
    res.writeHead(302, { Location: loginPath(req, basePath) });
    res.end();
  };
}
function createSetupHandler(deps) {
  return async (req, res) => {
    if (pickExternalForRequest(deps.external, deps.externalLocalhost, req.headers) !== void 0) {
      sendJson(res, 403, { error: "setup disabled in external auth mode" });
      return;
    }
    if (!await deps.users.isEmpty()) {
      sendJson(res, 403, { error: "users already exist" });
      return;
    }
    const creds = await parseCredentials(req);
    if (creds === null || creds.password.length === 0) {
      sendJson(res, 400, { error: "bad request" });
      return;
    }
    let record;
    try {
      record = await deps.users.create(creds.username, creds.password, true);
    } catch {
      sendJson(res, 400, { error: "bad request" });
      return;
    }
    await deps.users.touchLastLogin(record.username).catch(() => {
    });
    const session = deps.store.create(record.username, record.isAdmin);
    if (deps.autoTrust === true && deps.hosts !== void 0) learnRequestHost(req, deps.hosts);
    res.setHeader("Set-Cookie", buildCookieHeader(session.token, deps.sessionTtl));
    sendJson(res, 200, { ok: true });
  };
}

// src/lan-access.ts
import { networkInterfaces } from "node:os";
var WILDCARD_HOST = "0.0.0.0";
var LOOPBACK_HOST = "127.0.0.1";
var LanAccessUnsupportedError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "LanAccessUnsupportedError";
  }
};
function isLoopbackBind(host) {
  if (host === void 0 || host === "") return true;
  const value = host.trim().toLowerCase();
  if (value === "localhost" || value === "::1" || value === "[::1]") return true;
  if (value.startsWith("127.")) return true;
  if (value.startsWith("::ffff:127.")) return true;
  return false;
}
var VIRTUAL_INTERFACE = /vEthernet|VMware|VirtualBox|Hyper-V|Loopback|docker|br-|veth|utun|Tailscale|ZeroTier|WSL/i;
function lanScore(candidate) {
  let score = VIRTUAL_INTERFACE.test(candidate.name) ? 100 : 0;
  if (/^192\.168\./.test(candidate.address)) return score;
  if (/^10\./.test(candidate.address)) return score + 1;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(candidate.address)) return score + 2;
  return score + 3;
}
function rankLanAddress(candidates) {
  const usable = candidates.filter((candidate) => candidate.address !== "" && !candidate.address.startsWith("169.254."));
  if (usable.length === 0) return void 0;
  const ranked = [...usable].sort((a, b) => lanScore(a) - lanScore(b));
  return ranked[0]?.address;
}
function detectLanAddress() {
  const candidates = [];
  for (const [name2, interfaces] of Object.entries(networkInterfaces())) {
    for (const iface of interfaces ?? []) {
      if (iface.family !== "IPv4" || iface.internal) continue;
      candidates.push({ name: name2, address: iface.address });
    }
  }
  return rankLanAddress(candidates);
}
function supportsWildcardBind(webServer) {
  const schema = webServer?.constructor?.Config;
  if (typeof schema !== "function") return false;
  try {
    ;
    schema({ host: WILDCARD_HOST, port: 1 });
    return true;
  } catch {
    return false;
  }
}
function isJsExpression(value) {
  return value !== null && typeof value === "object" && typeof value.__jsExpr === "string";
}
function hostForUrl(host) {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}
function reachableLoopbackUrl(boundHost, port, relayActive) {
  if (port === null) return null;
  const host = boundHost.trim().toLowerCase();
  if (isLoopbackBind(host)) return `http://${hostForUrl(boundHost)}:${String(port)}`;
  if (host === "0.0.0.0") return `http://${LOOPBACK_HOST}:${String(port)}`;
  if (host === "::" || host === "[::]") return `http://[::1]:${String(port)}`;
  if (relayActive) return `http://${LOOPBACK_HOST}:${String(port)}`;
  return null;
}
function readLanAccessState(deps) {
  const webServer = deps.getWebServer();
  const boundHost = typeof webServer?.host === "string" && webServer.host !== "" ? webServer.host : LOOPBACK_HOST;
  const port = typeof webServer?.port === "number" ? webServer.port : null;
  const wildcard = supportsWildcardBind(webServer);
  const lanHost = (deps.detectLanHost ?? detectLanAddress)() ?? null;
  const relayActive = deps.relay?.status().active === true;
  return {
    enabled: !isLoopbackBind(boundHost),
    boundHost,
    port,
    wildcard,
    host: wildcard ? WILDCARD_HOST : lanHost,
    lanHost,
    hotApply: deps.getEditor() !== void 0,
    patchPath: deps.getPatchPath(),
    loopbackRelay: relayActive,
    loopbackUrl: reachableLoopbackUrl(boundHost, port, relayActive),
    relayAvailable: deps.relay !== void 0
  };
}
async function setLanAccess(deps, enabled) {
  const editor = deps.getEditor();
  if (editor === void 0) {
    throw new LanAccessUnsupportedError("dsh-login: \u5F53\u524D DSH \u6CA1\u6709 configEditor \u670D\u52A1\uFF0C\u65E0\u6CD5\u5728\u7EBF\u6539\u5199\u7ED1\u5B9A\u5730\u5740");
  }
  const entry = editor.entries().find((row) => row.options.id === "webserver");
  if (entry === void 0) throw new Error("dsh-login: \u7EC4\u5408\u4E2D\u627E\u4E0D\u5230 webserver \u914D\u7F6E\u884C\uFF0C\u65E0\u6CD5\u4FEE\u6539\u7ED1\u5B9A\u5730\u5740");
  let target = LOOPBACK_HOST;
  let mode = "loopback";
  if (enabled) {
    if (supportsWildcardBind(deps.getWebServer())) {
      target = WILDCARD_HOST;
      mode = "wildcard";
    } else {
      const lan = (deps.detectLanHost ?? detectLanAddress)();
      if (lan === void 0) throw new Error("dsh-login: \u672A\u68C0\u6D4B\u5230\u5C40\u57DF\u7F51 IPv4 \u5730\u5740\uFF0C\u65E0\u6CD5\u5F00\u653E\u5C40\u57DF\u7F51\u8BBF\u95EE");
      target = lan;
      mode = "lan-ip";
    }
  }
  let applied = target;
  const relay = deps.relay;
  if (!enabled && relay !== void 0) await relay.pause();
  try {
    await editor.edit(entry, (current, inherited) => {
      const next = { ...current };
      if (enabled) {
        next.host = target;
        return next;
      }
      const fallback = inherited.host;
      next.host = typeof fallback === "string" || isJsExpression(fallback) ? fallback : LOOPBACK_HOST;
      applied = typeof fallback === "string" ? fallback : LOOPBACK_HOST;
      return next;
    });
  } finally {
    if (!enabled && relay !== void 0) relay.resume();
  }
  if (enabled && relay !== void 0) await relay.sync();
  return { host: applied, mode };
}
function lanAccessPatchYaml(host) {
  return [
    "# dsh-login: \u5F00\u653E\u5C40\u57DF\u7F51\u8BBF\u95EE\uFF08host \u6539\u4E3A\u5BF9\u5916\u5730\u5740\u540E\u91CD\u542F DSH \u751F\u6548\uFF09",
    "- id: webserver",
    "  config:",
    `    host: '${host}'`,
    "    port: !!js ctx.webStartup.port ?? 3080",
    "    tls: !!js ctx.webStartup.tls",
    "    compression: gzip",
    "    compressionLevel: 1",
    "    compressionThresholdBytes: 1024"
  ].join("\n");
}

// src/admin-api.ts
function requireSession(deps, req) {
  const token = extractSessionToken(req.headers.cookie);
  return token === void 0 ? void 0 : deps.store.verify(token);
}
async function readJsonObject(req) {
  let body;
  try {
    body = await readBody(req);
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(body);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}
function requireAdmin(deps, req, res) {
  const session = requireSession(deps, req);
  if (session === void 0) {
    sendJson(res, 401, { error: "authentication required" });
    return void 0;
  }
  if (!session.isAdmin) {
    sendJson(res, 403, { error: "admin required" });
    return void 0;
  }
  return session;
}
function createAdminRoutes(deps) {
  const sidebarSetting = deps.sidebarSetting;
  const me = { kind: "exact", path: "/api/auth/me", handler: async (req, res) => {
    const session = requireSession(deps, req);
    if (session === void 0) return sendJson(res, 401, { error: "authentication required" });
    const visible = sidebarSetting?.get() !== false;
    if (session.isAdmin) return sendJson(res, 200, { username: session.user, isAdmin: session.isAdmin, usersSidebarVisible: visible });
    return sendJson(res, 200, { username: session.user, isAdmin: session.isAdmin });
  } };
  const capabilitiesRoute = { kind: "exact", path: "/api/auth/capabilities", handler: async (req, res) => {
    const session = requireSession(deps, req);
    if (session === void 0) return sendJson(res, 401, { error: "authentication required" });
    return sendJson(res, 200, {
      username: session.user,
      isAdmin: session.isAdmin,
      capabilities: deriveCapabilities({ username: session.user, isAdmin: session.isAdmin })
    });
  } };
  const usersRoute = { kind: "exact", path: "/api/auth/admin/users", handler: async (req, res) => {
    if (req.method === "GET") {
      if (requireAdmin(deps, req, res) === void 0) return;
      const records = await deps.users.list();
      const online = deps.store.onlineCounts();
      return sendJson(res, 200, {
        users: records.map((record) => ({
          username: record.username,
          isAdmin: record.isAdmin,
          lastLoginAt: record.lastLoginAt ?? null,
          disabled: record.disabled === true,
          external: record.external === true,
          onlineSessions: online.get(record.username) ?? 0
        }))
      });
    }
    if (requireAdmin(deps, req, res) === void 0) return;
    const body = await readJsonObject(req);
    if (body === null) return sendJson(res, 400, { error: "bad request" });
    const { username, password, isAdmin } = body;
    if (typeof username !== "string" || typeof password !== "string" || password.length === 0) {
      return sendJson(res, 400, { error: "bad request" });
    }
    if (isAdmin !== void 0 && typeof isAdmin !== "boolean") return sendJson(res, 400, { error: "bad request" });
    if ((await deps.users.list()).some((u) => u.username === username)) {
      return sendJson(res, 409, { error: "user exists" });
    }
    try {
      await deps.users.create(username, password, isAdmin === true);
    } catch {
      return sendJson(res, 400, { error: "bad request" });
    }
    return sendJson(res, 201, { ok: true });
  } };
  const userPassword = { kind: "exact", path: "/api/auth/admin/users/password", handler: async (req, res) => {
    if (requireAdmin(deps, req, res) === void 0) return;
    const body = await readJsonObject(req);
    if (body === null) return sendJson(res, 400, { error: "bad request" });
    const { username, password } = body;
    if (typeof username !== "string" || typeof password !== "string" || password.length === 0) {
      return sendJson(res, 400, { error: "bad request" });
    }
    try {
      await deps.users.setPassword(username, password);
    } catch (err) {
      const message = err instanceof Error ? err.message : "";
      if (message.includes("unknown user")) return sendJson(res, 404, { error: "unknown user" });
      return sendJson(res, 400, { error: "bad request" });
    }
    deps.store.revokeAllFor(username);
    return sendJson(res, 200, { ok: true });
  } };
  const userRemove = { kind: "exact", path: "/api/auth/admin/users/remove", handler: async (req, res) => {
    if (requireAdmin(deps, req, res) === void 0) return;
    const body = await readJsonObject(req);
    if (body === null || typeof body.username !== "string") return sendJson(res, 400, { error: "bad request" });
    const target = body.username;
    const records = await deps.users.list();
    const record = records.find((u) => u.username === target);
    if (record === void 0) return sendJson(res, 404, { error: "unknown user" });
    if (record.isAdmin && records.filter((u) => u.isAdmin).length === 1) {
      return sendJson(res, 409, { error: "cannot remove the last admin" });
    }
    await deps.users.remove(target);
    deps.store.revokeAllFor(target);
    return sendJson(res, 200, { ok: true });
  } };
  const hosts = deps.hosts;
  const hostsRoute = hosts === void 0 ? void 0 : { kind: "exact", path: "/api/auth/admin/hosts", handler: async (req, res) => {
    if (req.method === "GET") {
      if (requireAdmin(deps, req, res) === void 0) return;
      return sendJson(res, 200, { hosts: hosts.list() });
    }
    if (req.method !== "POST" && req.method !== "DELETE") {
      if (requireAdmin(deps, req, res) === void 0) return;
      return sendJson(res, 405, { error: "method not allowed" });
    }
    if (requireAdmin(deps, req, res) === void 0) return;
    const body = await readJsonObject(req);
    if (body === null || typeof body.host !== "string" || body.host.length === 0) {
      return sendJson(res, 400, { error: "bad request" });
    }
    const raw = body.host;
    if (raw.length > MAX_HOST_LENGTH || !isBareAuthority(raw)) {
      return sendJson(res, 400, { error: "invalid host" });
    }
    const canonical = hosts.canonicalize(raw);
    if (req.method === "POST") {
      const added = hosts.add(raw);
      return sendJson(res, added ? 201 : 200, { ok: true, host: canonical });
    }
    hosts.remove(canonical);
    return sendJson(res, 200, { ok: true, host: canonical });
  } };
  const userDisable = { kind: "exact", path: "/api/auth/admin/users/disable", handler: async (req, res) => {
    if (requireAdmin(deps, req, res) === void 0) return;
    const body = await readJsonObject(req);
    if (body === null || typeof body.username !== "string" || typeof body.disabled !== "boolean") {
      return sendJson(res, 400, { error: "bad request" });
    }
    const target = body.username;
    const records = await deps.users.list();
    const record = records.find((u) => u.username === target);
    if (record === void 0) return sendJson(res, 404, { error: "unknown user" });
    if (body.disabled && record.isAdmin && records.filter((u) => u.isAdmin && u.disabled !== true).length === 1) {
      return sendJson(res, 409, { error: "cannot disable the last enabled admin" });
    }
    await deps.users.setDisabled(target, body.disabled);
    if (body.disabled) deps.store.revokeAllFor(target);
    return sendJson(res, 200, { ok: true });
  } };
  const setting = deps.defaultWorkspaceSetting;
  const settingRoute = setting === void 0 ? void 0 : { kind: "exact", path: "/api/auth/admin/settings/default-workspace", handler: async (req, res) => {
    if (requireAdmin(deps, req, res) === void 0) return;
    if (req.method === "GET") return sendJson(res, 200, { enabled: setting.get() });
    if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
    const body = await readJsonObject(req);
    if (body === null || typeof body.enabled !== "boolean") return sendJson(res, 400, { error: "bad request" });
    setting.set(body.enabled);
    return sendJson(res, 200, { ok: true, enabled: setting.get() });
  } };
  const remoteSetting = deps.remoteWebUiSetting;
  const remoteSettingRoute = remoteSetting === void 0 ? void 0 : { kind: "exact", path: "/api/auth/admin/settings/remote-web-ui-compat", handler: async (req, res) => {
    if (requireAdmin(deps, req, res) === void 0) return;
    if (req.method === "GET") return sendJson(res, 200, { enabled: remoteSetting.get() });
    if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
    const body = await readJsonObject(req);
    if (body === null || typeof body.enabled !== "boolean") return sendJson(res, 400, { error: "bad request" });
    remoteSetting.set(body.enabled);
    let applied = "skipped";
    if (deps.onRemoteWebUiApply !== void 0) applied = await deps.onRemoteWebUiApply(body.enabled);
    return sendJson(res, 200, { ok: true, enabled: remoteSetting.get(), applied });
  } };
  const sidebarRoute = sidebarSetting === void 0 ? void 0 : { kind: "exact", path: "/api/auth/admin/settings/sidebar", handler: async (req, res) => {
    if (requireAdmin(deps, req, res) === void 0) return;
    if (req.method === "GET") return sendJson(res, 200, { enabled: sidebarSetting.get() });
    if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
    const body = await readJsonObject(req);
    if (body === null || typeof body.enabled !== "boolean") return sendJson(res, 400, { error: "bad request" });
    sidebarSetting.set(body.enabled);
    return sendJson(res, 200, { ok: true, enabled: sidebarSetting.get() });
  } };
  const lanAccess = deps.lanAccess;
  const lanAccessRoute = lanAccess === void 0 ? void 0 : { kind: "exact", path: "/api/auth/admin/settings/lan-access", handler: async (req, res) => {
    if (requireAdmin(deps, req, res) === void 0) return;
    if (req.method === "GET") return sendJson(res, 200, lanAccess.state());
    if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
    const body = await readJsonObject(req);
    if (body === null || typeof body.enabled !== "boolean") return sendJson(res, 400, { error: "bad request" });
    const state = lanAccess.state();
    if (!state.hotApply) {
      return sendJson(res, 501, {
        error: "config editor unavailable",
        patchPath: state.patchPath,
        yaml: lanAccessPatchYaml(state.host ?? state.boundHost),
        message: "\u5F53\u524D DSH \u6CA1\u6709 configEditor \u670D\u52A1\uFF0C\u8BF7\u628A yaml \u5199\u5165 profile \u8865\u4E01\u540E\u91CD\u542F DSH\u3002"
      });
    }
    if (body.enabled && state.host === null) {
      return sendJson(res, 409, { error: "no lan address", message: "\u672A\u68C0\u6D4B\u5230\u5C40\u57DF\u7F51 IPv4 \u5730\u5740\uFF0C\u65E0\u6CD5\u5F00\u653E\u5C40\u57DF\u7F51\u8BBF\u95EE\u3002" });
    }
    const target = body.enabled ? state.host ?? LOOPBACK_HOST : LOOPBACK_HOST;
    const loopbackUrl = state.port === null ? null : !body.enabled || state.wildcard || state.relayAvailable ? `http://${LOOPBACK_HOST}:${String(state.port)}` : null;
    sendJson(res, 202, {
      ok: true,
      pending: true,
      enabled: body.enabled,
      host: target,
      port: state.port,
      url: state.port === null ? "" : `http://${target}:${String(state.port)}`,
      loopbackUrl,
      wildcard: state.wildcard,
      lanHost: state.lanHost
    });
    await new Promise((resolve4) => setTimeout(resolve4, 250));
    try {
      await lanAccess.set(body.enabled);
    } catch {
    }
  } };
  const routes = [me, capabilitiesRoute, usersRoute, userPassword, userRemove, userDisable];
  if (hostsRoute !== void 0) routes.push(hostsRoute);
  if (settingRoute !== void 0) routes.push(settingRoute);
  if (remoteSettingRoute !== void 0) routes.push(remoteSettingRoute);
  if (sidebarRoute !== void 0) routes.push(sidebarRoute);
  if (lanAccessRoute !== void 0) routes.push(lanAccessRoute);
  return routes;
}

// src/plugin-api.ts
var PLUGIN_API_VERSION = 1;
function noStore(res) {
  res.setHeader("cache-control", "no-store");
  res.setHeader("vary", "cookie");
}
function methodNotAllowed(res) {
  res.setHeader("allow", "GET");
  sendJson(res, 405, { apiVersion: PLUGIN_API_VERSION, error: "method not allowed" });
}
function createPluginApiRoutes(deps) {
  const session = {
    kind: "exact",
    path: "/api/dsh-login/v1/session",
    handler: async (req, res) => {
      noStore(res);
      if (req.method !== "GET") return methodNotAllowed(res);
      const result = await deps.auth.whoami(req.headers);
      sendJson(res, 200, { apiVersion: PLUGIN_API_VERSION, ...result });
    }
  };
  const capabilities = {
    kind: "exact",
    path: "/api/dsh-login/v1/capabilities",
    handler: async (req, res) => {
      noStore(res);
      if (req.method !== "GET") return methodNotAllowed(res);
      const result = await deps.auth.whoami(req.headers);
      const caps = result.user === null ? null : deriveCapabilities({ username: result.user.username, isAdmin: result.user.isAdmin });
      sendJson(res, 200, { apiVersion: PLUGIN_API_VERSION, ...result, capabilities: caps });
    }
  };
  return [session, capabilities];
}

// src/login-page.ts
var BOARD_JS = `
    (function () {
      var reduce = window.matchMedia
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      var board = document.getElementById('board');
      var pane = document.getElementById('paneDark');
      var CELL = 72, SIZE = 56;

      function layout() {
        board.innerHTML = '';
        var W = pane.clientWidth, H = pane.clientHeight;
        var cols = Math.ceil(W / CELL);
        var rows = Math.ceil(H / CELL);
        var count = Math.min(18, Math.max(8, Math.round(cols * rows * 0.04)));
        var picks = {};
        var placed = 0, guard = 0;
        while (placed < count && guard++ < cols * rows * 4) {
          var c = Math.floor(Math.random() * cols);
          var r = Math.floor(Math.random() * rows);
          var x = c * CELL + (CELL - SIZE) / 2;
          var y = r * CELL + (CELL - SIZE) / 2;
          // keep the space behind the text block clean
          if (x < 520 && y > H * 0.18 && y < H * 0.82) continue;
          var key = c + ':' + r;
          if (picks[key]) continue;
          picks[key] = true;
          var t = document.createElement('div');
          t.className = 'tile' + (Math.random() < 0.35 ? ' tile--lit' : '');
          t.style.left = x + 'px';
          t.style.top = y + 'px';
          t.style.setProperty('--d', (placed * 45) + 'ms');
          if (!reduce && Math.random() < 0.4) {
            t.style.setProperty('--breath-delay', (6 + Math.random() * 16) + 's');
          }
          board.appendChild(t);
          placed++;
        }
      }

      var tm;
      window.addEventListener('resize', function () {
        clearTimeout(tm);
        tm = setTimeout(layout, 200);
      });
      layout();
    })();
`;
var BASE_CSS = `
    :root {
      --bg: #0f1420;
      --panel: #151b2c;
      --inset: #0d1220;
      --line: #262f47;
      --line-soft: #1c2438;
      --text: #e8ebf4;
      --muted: #97a0b6;
      --accent: #6f9bff;
      --accent-soft: rgba(111, 155, 255, 0.14);
      --ok: #46d19a;
      --lt-bg: #f3f5fa;
      --lt-card: #ffffff;
      --lt-line: #e1e6f1;
      --lt-inset: #f6f8fc;
      --lt-text: #1d2536;
      --lt-muted: #67718c;
      --danger: #d64545;
    }
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI",
        "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      min-height: 100vh;
    }

    .split {
      display: flex;
      min-height: 100vh;
    }
    .pane { flex: 1 1 50%; position: relative; }

    /* ---- left: the dark DSH side ---- */
    .pane--dark {
      flex-basis: 53%;
      background: var(--bg);
      overflow: hidden;
    }
    .board-bg {
      position: absolute;
      inset: 0;
      pointer-events: none;
      background-image:
        linear-gradient(var(--line-soft) 1px, transparent 1px),
        linear-gradient(90deg, var(--line-soft) 1px, transparent 1px);
      background-size: 72px 72px;
      opacity: 0.35;
    }
    .board-bg::after {
      content: '';
      position: absolute;
      inset: 0;
      background: radial-gradient(
        ellipse 90% 80% at 30% 50%,
        transparent 30%, var(--bg) 100%
      );
    }
    #board { position: absolute; inset: 0; pointer-events: none; }
    .tile {
      position: absolute;
      width: 56px;
      height: 56px;
      border: 1px solid var(--line);
      border-radius: 12px;
      background: rgba(21, 27, 44, 0.55);
      opacity: 0;
      animation: tileIn 0.6s ease both;
      animation-delay: var(--d, 0ms);
    }
    .tile--lit {
      border-color: rgba(111, 155, 255, 0.45);
      background: var(--accent-soft);
      animation: tileIn 0.6s ease both, breath 7s ease-in-out infinite;
      animation-delay: var(--d, 0ms), var(--breath-delay, 4s);
    }
    .tile--lit::before {
      content: '';
      position: absolute;
      top: 50%;
      left: 50%;
      width: 6px;
      height: 6px;
      margin: -3px 0 0 -3px;
      border-radius: 50%;
      background: var(--accent);
      opacity: 0.8;
    }
    @keyframes tileIn {
      from { opacity: 0; transform: translateY(8px); }
      to { opacity: 0.9; transform: none; }
    }
    @keyframes breath {
      0%, 100% { box-shadow: 0 0 0 0 rgba(111, 155, 255, 0); }
      50% { box-shadow: 0 0 22px 0 rgba(111, 155, 255, 0.16); }
    }

    .pane-content {
      position: relative;
      height: 100%;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      justify-content: center;
      padding: 48px 60px;
      max-width: 560px;
      animation: rise 0.55s cubic-bezier(0.22, 0.8, 0.36, 1) both;
    }
    @keyframes rise {
      from { opacity: 0; transform: translateY(12px); }
      to { opacity: 1; transform: none; }
    }

    .brand-row {
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .brand-row svg { flex: none; }
    .brand-row .wordmark {
      font-size: 2.35rem;
      font-weight: 750;
      letter-spacing: 0.02em;
      line-height: 1;
    }
    .kicker {
      margin-top: 16px;
      font-size: 0.82rem;
      font-weight: 600;
      color: var(--accent);
      letter-spacing: 0.01em;
    }
    .lead {
      margin-top: 10px;
      font-size: 0.88rem;
      color: var(--muted);
      line-height: 1.75;
      max-width: 26em;
    }

    .features {
      list-style: none;
      margin-top: 44px;
      display: flex;
      flex-direction: column;
      gap: 20px;
    }
    .features li {
      display: flex;
      align-items: flex-start;
      gap: 14px;
    }
    .features li i {
      flex: none;
      width: 9px;
      height: 9px;
      margin-top: 5px;
      border-radius: 2.5px;
      background: var(--accent-soft);
      border: 1px solid rgba(111, 155, 255, 0.5);
    }
    .features li b {
      display: block;
      font-size: 0.92rem;
      font-weight: 600;
      color: var(--text);
      margin-bottom: 3px;
    }
    .features li span {
      display: block;
      font-size: 0.78rem;
      color: var(--muted);
      line-height: 1.6;
    }

    .footnote {
      position: absolute;
      left: 60px;
      bottom: 56px;
      font-size: 0.7rem;
      color: #6b7490;
      line-height: 1.6;
    }
    .loaded {
      position: absolute;
      left: 60px;
      bottom: 30px;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 0.7rem;
      color: #6b7490;
    }
    .loaded i {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--ok);
      box-shadow: 0 0 6px rgba(70, 209, 154, 0.55);
    }

    /* ---- right: the light form side ---- */
    .pane--light {
      background: var(--lt-bg);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 40px 32px;
    }
    /* soft blue glow seating the card */
    .pane--light::after {
      content: '';
      position: absolute;
      inset: 0;
      pointer-events: none;
      background: radial-gradient(
        ellipse 55% 48% at 50% 46%,
        rgba(111, 155, 255, 0.09), transparent 70%
      );
    }

    /* ghost plugin tiles: the board's quiet echoes on this side */
    .ghost {
      position: absolute;
      width: 46px;
      height: 46px;
      border: 1px solid #dfe5f0;
      border-radius: 10px;
      background: rgba(255, 255, 255, 0.7);
      pointer-events: none;
      animation: rise 0.7s cubic-bezier(0.22, 0.8, 0.36, 1) both;
    }
    .ghost--g1 { top: 11%; left: 13%; animation-delay: 320ms; }
    .ghost--g2 { bottom: 13%; right: 11%; animation-delay: 420ms; }
    .ghost--g3 {
      top: 15%;
      right: 15%;
      border-color: rgba(111, 155, 255, 0.4);
      background: #eef2fd;
      animation-delay: 520ms;
    }
    .ghost--g3::before {
      content: '';
      position: absolute;
      top: 50%;
      left: 50%;
      width: 5px;
      height: 5px;
      margin: -2.5px 0 0 -2.5px;
      border-radius: 50%;
      background: var(--accent);
      opacity: 0.7;
    }

    /* free plugin slots, top-right: one is taken */
    .slots {
      position: absolute;
      top: 26px;
      right: 30px;
      display: flex;
      gap: 7px;
      pointer-events: none;
      animation: rise 0.7s cubic-bezier(0.22, 0.8, 0.36, 1) both;
      animation-delay: 600ms;
    }
    .slots span {
      width: 9px;
      height: 9px;
      border: 1px solid #cdd6e6;
      border-radius: 3px;
    }
    .slots span:first-child {
      background: var(--accent);
      border-color: var(--accent);
      opacity: 0.75;
    }

    .card {
      position: relative;
      z-index: 1;
      width: 372px;
      max-width: 100%;
      background: var(--lt-card);
      border: 1px solid var(--lt-line);
      border-radius: 16px;
      padding: 34px 34px 30px;
      box-shadow: 0 14px 36px rgba(23, 32, 55, 0.08);
      animation: rise 0.55s cubic-bezier(0.22, 0.8, 0.36, 1) both;
      animation-delay: 130ms;
    }
    .card h1 {
      font-size: 1.3rem;
      font-weight: 650;
      color: var(--lt-text);
      margin-bottom: 6px;
    }
    .card .subtitle {
      font-size: 0.82rem;
      color: var(--lt-muted);
      line-height: 1.6;
      margin-bottom: 20px;
    }
    .field { margin-bottom: 14px; }
    .card input[type="text"], .card input[type="password"] {
      width: 100%;
      padding: 11px 14px;
      background: var(--lt-inset);
      border: 1px solid var(--lt-line);
      border-radius: 9px;
      color: var(--lt-text);
      font-size: 0.95rem;
      outline: none;
      transition: border-color 0.15s;
    }
    .card input::placeholder { color: #9aa3b8; }
    .card input[type="text"]:focus,
    .card input[type="password"]:focus {
      border-color: var(--accent);
    }
    .card input:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 1px;
    }
    .card button[type="submit"] {
      width: 100%;
      padding: 11px;
      margin-top: 4px;
      background: var(--accent);
      border: none;
      border-radius: 9px;
      color: #fff;
      font-size: 0.95rem;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.15s;
    }
    .card button[type="submit"]:hover { background: #5d8dfe; }
    .card button[type="submit"]:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
    .card button[type="submit"]:disabled {
      background: #b6c4e4;
      cursor: not-allowed;
    }
    .error {
      color: var(--danger);
      font-size: 0.82rem;
      min-height: 1.3em;
      margin-bottom: 10px;
    }

    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after {
        animation: none !important;
        transition: none !important;
      }
      .tile { opacity: 0.9; }
    }

    /* ---- narrow screens: dark story stacks on top of the form ---- */
    @media (max-width: 880px) {
      .split { flex-direction: column; }
      .pane--dark { flex-basis: auto; overflow: visible; }
      .pane-content {
        min-height: 0;
        padding: 36px 28px 30px;
      }
      .features { margin-top: 28px; gap: 14px; }
      .footnote { position: static; margin-top: 24px; }
      .loaded { position: static; margin-top: 10px; }
      .tile { display: none; }
      .pane--light { padding: 36px 24px 44px; }
      .ghost, .slots { display: none; }
    }
`;
var PLUG_SVG = `
      <svg width="26" height="26" viewBox="0 0 24 24" fill="none"
        stroke="var(--accent)" stroke-width="1.8" stroke-linecap="round"
        stroke-linejoin="round" aria-hidden="true">
        <path d="M9 7V3" /><path d="M15 7V3" />
        <path d="M7 7h10v4a5 5 0 0 1-5 5 5 5 0 0 1-5-5V7z" />
        <path d="M12 16v5" />
      </svg>`;
function renderPage(opts) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${opts.title}</title>
  <style>${BASE_CSS}</style>
</head>
<body>
  <main class="split">
    <section class="pane pane--dark" id="paneDark">
      <div class="board-bg" aria-hidden="true"></div>
      <div id="board" aria-hidden="true"></div>
      <div class="pane-content">
        <header class="brand">
          <div class="brand-row">${PLUG_SVG}<div class="wordmark">DSH</div></div>
          <p class="kicker">\u591A\u7528\u6237\u767B\u5F55\u7F51\u5173\uFF0C\u800C\u8FD9\u9053\u95E8\u672C\u8EAB\u4E5F\u662F\u4E00\u4E2A\u63D2\u4EF6\u3002</p>
          <p class="lead">DSH \u7684 Web GUI \u6309\u300C\u5355\u7528\u6237\u3001localhost\u300D\u8BBE\u8BA1\u2014\u2014\u4E00\u65E6\u66B4\u9732\u5230\u7F51\u7EDC\uFF0C\u4EFB\u4F55\u4EBA\u90FD\u80FD\u6253\u5F00\u5B83\u3002dsh-login \u52A0\u4E00\u9053\u767B\u5F55\u5899\uFF0C\u628A\u5B83\u53D8\u6210\u5B89\u5168\u7684\u591A\u7528\u6237\u90E8\u7F72\u3002</p>
        </header>
        <ul class="features">
          <li><i></i><div><b>\u767B\u5F55\u5899</b><span>\u9875\u9762\u3001\u9759\u6001\u8D44\u6E90\u3001API \u4E0E WebSocket \u5168\u90E8\u8981\u6C42\u6709\u6548\u4F1A\u8BDD\uFF0C\u672A\u767B\u5F55\u4E00\u5F8B\u56DE\u5230\u8FD9\u9053\u95E8</span></div></li>
          <li><i></i><div><b>\u4F1A\u8BDD\u9694\u79BB</b><span>\u666E\u901A\u7528\u6237\u53EA\u770B\u5230\u81EA\u5DF1\u7684\u5BF9\u8BDD\u3001\u5B50\u4EE3\u7406\u4E0E\u5DE5\u4F5C\u533A\uFF1B\u51ED\u636E\u3001\u5BBF\u4E3B\u8BBE\u7F6E\u7B49\u7BA1\u7406\u57DF\u6574\u4F53\u7981\u7528</span></div></li>
          <li><i></i><div><b>\u7528\u6237\u7BA1\u7406</b><span>\u7BA1\u7406\u5458\u5728 \u8BBE\u7F6E \u2192 \u7528\u6237\u7BA1\u7406 \u65B0\u5EFA\u3001\u91CD\u7F6E\u5BC6\u7801\u3001\u7981\u7528\u3001\u5220\u9664\uFF0C\u64CD\u4F5C\u7ACB\u5373\u540A\u9500\u8BE5\u7528\u6237\u7684\u4F1A\u8BDD</span></div></li>
          <li><i></i><div><b>\u8FDC\u7A0B\u53CB\u597D</b><span>frp\u3001\u96A7\u9053\u6216\u5C40\u57DF\u7F51\u8BBF\u95EE\uFF0C\u767B\u5F55\u4E00\u6B21\u5373\u81EA\u52A8\u4FE1\u4EFB\u4E3B\u673A\uFF0C\u65E0\u9700\u624B\u52A8\u6539\u914D\u7F6E</span></div></li>
        </ul>
      </div>
      <div class="footnote">\u5BC6\u7801\u4EE5 scrypt \u54C8\u5E0C\u5B58\u50A8\uFF0C\u4F1A\u8BDD Cookie \u4E3A HttpOnly\uFF0C\u91CD\u542F\u540E\u767B\u5F55\u4F9D\u7136\u6709\u6548\u3002</div>
      <div class="loaded"><i></i>dsh-login \u5DF2\u52A0\u8F7D</div>
    </section>
    <section class="pane pane--light">
      <div class="ghost ghost--g1" aria-hidden="true"></div>
      <div class="ghost ghost--g2" aria-hidden="true"></div>
      <div class="ghost ghost--g3" aria-hidden="true"></div>
      <div class="slots" aria-hidden="true"><span></span><span></span><span></span><span></span></div>
      <div class="card">
        <h1>${opts.heading}</h1>
        <div class="subtitle">${opts.subtitle}</div>
        <div class="error" id="error" role="alert"></div>
        <form id="authForm">${opts.fields}</form>
      </div>
    </section>
  </main>
  <script>window.__DSH_LOGIN_BASE__=${JSON.stringify(opts.basePath ?? "")};</script>
  <script>${opts.script}</script>
  <script>${BOARD_JS}</script>
</body>
</html>`;
}
function renderLoginPage(basePath = "") {
  return renderPage({
    title: "DSH \u767B\u5F55",
    heading: "\u767B\u5F55 DSH",
    subtitle: "\u591A\u7528\u6237\u7F51\u5173\uFF1A\u6BCF\u4EBA\u72EC\u7ACB\u4F1A\u8BDD\uFF0C\u6743\u9650\u5404\u5F52\u5176\u4F4D\u3002",
    basePath,
    fields: `
        <div class="field">
          <input type="text" name="username" id="username" placeholder="\u7528\u6237\u540D"
            autocomplete="username" autofocus required>
        </div>
        <div class="field">
          <input type="password" name="password" id="password" placeholder="\u5BC6\u7801"
            autocomplete="current-password" required>
        </div>
        <button type="submit" id="submit">\u767B\u5F55</button>`,
    script: `
    // DSH \u53EF\u80FD\u6302\u8F7D\u5728\u5B50\u8DEF\u5F84\u4E0B\uFF08\u5982 https://host/dsh/\uFF09\uFF1A\u4F18\u5148\u7528\u670D\u52A1\u7AEF\u6CE8\u5165\u7684
    // \u5168\u5C40\u524D\u7F00 window.__DSH_LOGIN_BASE__\uFF0C\u672A\u914D\u7F6E\u65F6\u518D\u6309\u9875\u9762\u57FA\u5740\u89E3\u6790\u3002
    function apiUrl(path) {
      var rel = path.replace(/^\\//, '');
      var prefix = '';
      try {
        var configured = window.__DSH_LOGIN_BASE__;
        if (typeof configured === 'string' && configured !== '' && configured !== '/') prefix = configured.replace(/\\/+$/, '');
      } catch (err) { prefix = ''; }
      if (prefix !== '') return prefix + '/' + rel;
      try { return new URL(rel, document.baseURI).href } catch (err) { return path }
    }
    function homeUrl() {
      var prefix = '';
      try {
        var configured = window.__DSH_LOGIN_BASE__;
        if (typeof configured === 'string' && configured !== '' && configured !== '/') prefix = configured.replace(/\\/+$/, '');
      } catch (err) { prefix = ''; }
      if (prefix !== '') return prefix + '/';
      try { return new URL('./', document.baseURI).href } catch (err) { return '/' }
    }
    var form = document.getElementById('authForm');
    var username = document.getElementById('username');
    var password = document.getElementById('password');
    var error = document.getElementById('error');
    var submit = document.getElementById('submit');

    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      error.textContent = '';
      submit.disabled = true;
      submit.textContent = '\u9A8C\u8BC1\u4E2D\u2026';
      try {
        var res = await fetch(apiUrl('/api/auth/login'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: username.value, password: password.value }),
        });
        var data = null;
        try { data = await res.json(); } catch (err) { data = null; }
        if (res.ok) {
          window.location = homeUrl();
        } else if (data && data.redirectUrl) {
          // \u5916\u90E8\u8EAB\u4EFD\u6A21\u5F0F\u4E0B\u63A5\u53E3\u5931\u8D25\u65F6\u540E\u7AEF\u7ED9\u51FA\u767B\u5F55\u9875\u5730\u5740\uFF0C\u7531\u6D4F\u89C8\u5668\u5B8C\u6210\u8DF3\u8F6C\u3002
          // \u4E0D\u7528 302 \u76F4\u63A5\u54CD\u5E94 fetch\uFF1Afetch \u4F1A\u81EA\u52A8\u8DDF\u968F\u5E76\u628A POST \u6539\u6210 GET\u3002
          window.location = data.redirectUrl;
        } else if (res.status === 401) {
          error.textContent = '\u7528\u6237\u540D\u6216\u5BC6\u7801\u9519\u8BEF';
          password.value = '';
          password.focus();
        } else if (res.status === 400) {
          error.textContent = '\u8BF7\u6C42\u65E0\u6548';
        } else if (res.status === 500) {
          error.textContent = '\u5C1A\u672A\u521B\u5EFA\u4EFB\u4F55\u7528\u6237\uFF0C\u8BF7\u5237\u65B0\u9875\u9762\u5B8C\u6210\u521D\u59CB\u5316';
        } else {
          error.textContent = '\u672A\u77E5\u9519\u8BEF';
        }
      } catch (err) {
        error.textContent = '\u7F51\u7EDC\u9519\u8BEF\uFF0C\u8BF7\u91CD\u8BD5';
      } finally {
        submit.disabled = false;
        submit.textContent = '\u767B\u5F55';
      }
    });`
  });
}
function renderSetupPage(basePath = "") {
  return renderPage({
    title: "DSH \u521D\u59CB\u5316",
    heading: "\u521D\u59CB\u5316 DSH",
    subtitle: "\u521B\u5EFA\u7B2C\u4E00\u4E2A\u8D26\u6237\uFF0C\u5B83\u5C06\u81EA\u52A8\u6210\u4E3A\u7BA1\u7406\u5458\u3002",
    basePath,
    fields: `
        <div class="field">
          <input type="text" name="username" id="username" placeholder="\u7528\u6237\u540D"
            autocomplete="username" autofocus required>
        </div>
        <div class="field">
          <input type="password" name="password" id="password" placeholder="\u8BBE\u7F6E\u5BC6\u7801"
            autocomplete="new-password" required>
        </div>
        <div class="field">
          <input type="password" id="confirm" placeholder="\u786E\u8BA4\u5BC6\u7801"
            autocomplete="new-password" required>
        </div>
        <button type="submit" id="submit">\u521B\u5EFA\u8D26\u6237</button>`,
    script: `
    // \u540C\u767B\u5F55\u9875\uFF1A\u4F18\u5148\u7528\u670D\u52A1\u7AEF\u6CE8\u5165\u7684\u5168\u5C40\u524D\u7F00\uFF0C\u672A\u914D\u7F6E\u65F6\u6309\u9875\u9762\u57FA\u5740\u89E3\u6790\u3002
    function apiUrl(path) {
      var rel = path.replace(/^\\//, '');
      var prefix = '';
      try {
        var configured = window.__DSH_LOGIN_BASE__;
        if (typeof configured === 'string' && configured !== '' && configured !== '/') prefix = configured.replace(/\\/+$/, '');
      } catch (err) { prefix = ''; }
      if (prefix !== '') return prefix + '/' + rel;
      try { return new URL(rel, document.baseURI).href } catch (err) { return path }
    }
    function homeUrl() {
      var prefix = '';
      try {
        var configured = window.__DSH_LOGIN_BASE__;
        if (typeof configured === 'string' && configured !== '' && configured !== '/') prefix = configured.replace(/\\/+$/, '');
      } catch (err) { prefix = ''; }
      if (prefix !== '') return prefix + '/';
      try { return new URL('./', document.baseURI).href } catch (err) { return '/' }
    }
    var form = document.getElementById('authForm');
    var username = document.getElementById('username');
    var pw = document.getElementById('password');
    var cf = document.getElementById('confirm');
    var error = document.getElementById('error');
    var submit = document.getElementById('submit');

    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      error.textContent = '';
      if (username.value.length < 1) {
        error.textContent = '\u7528\u6237\u540D\u4E0D\u80FD\u4E3A\u7A7A';
        return;
      }
      if (pw.value.length < 1) {
        error.textContent = '\u5BC6\u7801\u4E0D\u80FD\u4E3A\u7A7A';
        return;
      }
      if (pw.value !== cf.value) {
        error.textContent = '\u4E24\u6B21\u8F93\u5165\u7684\u5BC6\u7801\u4E0D\u4E00\u81F4';
        cf.value = '';
        cf.focus();
        return;
      }
      submit.disabled = true;
      submit.textContent = '\u521B\u5EFA\u4E2D\u2026';
      try {
        var res = await fetch(apiUrl('/api/auth/setup'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: username.value, password: pw.value }),
        });
        if (res.ok) {
          window.location = homeUrl();
        } else if (res.status === 403) {
          error.textContent = '\u521D\u59CB\u5316\u5DF2\u5B8C\u6210\uFF0C\u8BF7\u76F4\u63A5\u767B\u5F55';
        } else if (res.status === 400) {
          error.textContent = '\u8BF7\u6C42\u65E0\u6548\uFF08\u7528\u6237\u540D\u9650\u5B57\u6BCD\u3001\u6570\u5B57\u3001\u4E0B\u5212\u7EBF\u548C\u8FDE\u5B57\u7B26\uFF0C\u6700\u957F 32 \u4F4D\uFF09';
        } else {
          error.textContent = '\u672A\u77E5\u9519\u8BEF';
        }
      } catch (err) {
        error.textContent = '\u7F51\u7EDC\u9519\u8BEF\uFF0C\u8BF7\u91CD\u8BD5';
      } finally {
        submit.disabled = false;
        submit.textContent = '\u521B\u5EFA\u8D26\u6237';
      }
    });`
  });
}

// src/web-runtime.ts
import { networkInterfaces as networkInterfaces2 } from "node:os";
import { createRequire } from "node:module";
var ALL_INTERFACES_HOST = "0.0.0.0";
function resolveLanTrust(bindHost, extra) {
  const lanAddresses = bindHost === ALL_INTERFACES_HOST ? Object.values(networkInterfaces2()).flat().filter((iface) => iface !== void 0 && iface.family === "IPv4" && !iface.internal).map((iface) => iface.address) : [];
  return { lanAddresses, trustedHosts: [...lanAddresses, ...extra] };
}
function resolveDistIndex() {
  const require2 = createRequire(import.meta.url);
  try {
    return require2.resolve("@deepseek-ai/dsh-web-frontend/dist/index.html");
  } catch {
    throw new Error("dsh-login: frontend dist not found; run pnpm run build from the deepseek-harness repository root first, or set config.distIndex explicitly");
  }
}
var DSH_WEB_URL = "DSH_WEB_URL";
var LOOPBACK_HOST2 = "127.0.0.1";
function urlHost(bindHost) {
  return bindHost === ALL_INTERFACES_HOST ? LOOPBACK_HOST2 : bindHost;
}
function printWebUrl(ctx, runtime) {
  const print = () => {
    const webServer = ctx.get("webServer");
    if (webServer === void 0) return;
    const host = urlHost(webServer.host);
    const lanCandidate = runtime.lanAddresses[0];
    const suffix = lanCandidate === void 0 ? "" : ` (LAN: http://${lanCandidate}:${String(webServer.port)})`;
    console.log(`dsh web: http://${host}:${String(webServer.port)}${suffix}`);
  };
  const settled = ctx.get("loader")?.await();
  if (settled === void 0) print();
  else void settled.then(() => print(), () => {
  });
}
function advertisedUrl(ctx) {
  const webServer = ctx.get("webServer");
  if (webServer === void 0) return "";
  const origin = webServer;
  if (typeof origin.getOrigin === "function") {
    try {
      return origin.getOrigin();
    } catch {
    }
  }
  return `http://${urlHost(webServer.host)}:${String(webServer.port)}`;
}
function provideWebRuntime(ctx, trustedHosts) {
  const runtime = resolveLanTrust(ctx.webServer.host, trustedHosts);
  ctx.provide("webRuntime", runtime);
  ctx.provide("webApp", { getAdvertisedUrl: () => advertisedUrl(ctx) });
  printWebUrl(ctx, runtime);
  const shellEnv = ctx.get("shellEnv");
  if (shellEnv !== void 0) {
    ctx.effect(() => shellEnv.register({
      name: "web-runtime",
      variables: {
        [DSH_WEB_URL]: { description: "Canonical local URL of the DeepSeek Harness Web GUI serving this session." }
      },
      resolve: () => {
        const webServer = ctx.get("webServer");
        if (webServer === void 0) return { [DSH_WEB_URL]: "" };
        return { [DSH_WEB_URL]: `http://${urlHost(webServer.host)}:${String(webServer.port)}` };
      }
    }), "dsh-login: DSH_WEB_URL shell variable");
  }
  return runtime;
}

// src/env-config.ts
var ENV_KEYS = {
  authApiUrl: "DSH_LOGIN_AUTH_API_URL",
  localAuth: "DSH_LOGIN_LOCAL_AUTH",
  authApiLocalhostUrl: "DSH_LOGIN_AUTH_API_LOCALHOST_URL",
  authApiMethod: "DSH_LOGIN_AUTH_API_METHOD",
  authApiToken: "DSH_LOGIN_AUTH_API_TOKEN",
  authApiForwardHeaders: "DSH_LOGIN_AUTH_API_FORWARD_HEADERS",
  authApiTimeoutMs: "DSH_LOGIN_AUTH_API_TIMEOUT_MS",
  authApiUserField: "DSH_LOGIN_AUTH_API_USER_FIELD",
  authApiAdminField: "DSH_LOGIN_AUTH_API_ADMIN_FIELD",
  authApiAdminRoles: "DSH_LOGIN_AUTH_API_ADMIN_ROLES",
  authApiCookieMode: "DSH_LOGIN_AUTH_API_COOKIE_MODE",
  authApiCheckMethod: "DSH_LOGIN_AUTH_API_CHECK_METHOD",
  authApiRealtimeCheck: "DSH_LOGIN_AUTH_API_REALTIME_CHECK",
  authApiFailClosed: "DSH_LOGIN_AUTH_API_FAIL_CLOSED",
  loginRedirectUrl: "DSH_LOGIN_LOGIN_REDIRECT_URL",
  webBasePath: "DSH_LOGIN_WEB_BASE_PATH"
};
function text(env, key, trim = false) {
  const value = env[key];
  if (value === void 0) return void 0;
  return trim ? value.trim() : value;
}
function list(env, key, fallback) {
  const value = text(env, key);
  if (value === void 0) return [...fallback];
  return value.split(",").map((item) => item.trim()).filter((item) => item !== "");
}
function positiveInt(env, key, fallback) {
  const value = text(env, key, true);
  if (value === void 0) return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
function bool(env, key, fallback) {
  const value = text(env, key, true)?.toLowerCase();
  if (value === void 0) return fallback;
  if (value === "1" || value === "true" || value === "yes" || value === "on") return true;
  if (value === "0" || value === "false" || value === "no" || value === "off") return false;
  return fallback;
}
function applyEnvOverrides(config, env = process.env) {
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
    webBasePath: text(env, ENV_KEYS.webBasePath, true) ?? config.webBasePath
  };
}

// src/database-state.ts
import {
  credentialKey
} from "@deepseek-ai/dsh-credentials";
var BUCKETS = ["sessions", "ownership", "hosts", "settings"];
var POLL_INTERVAL_MS = 500;
var STATE_VERSION = 1;
function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function copyValues(value) {
  return Object.fromEntries(Object.entries(value));
}
function decodeValues(record, bucket) {
  if (record === void 0 || record.kind !== "grant" || !isObject(record.payload)) {
    throw new Error(`dsh-login: invalid database state record for "${bucket}"`);
  }
  if (record.payload.version !== STATE_VERSION || !isObject(record.payload.values)) {
    throw new Error(`dsh-login: unsupported database state record for "${bucket}"`);
  }
  return copyValues(record.payload.values);
}
function stateKey(bucket) {
  return credentialKey("dsh-login", `shared-state-${bucket}`);
}
function stateRecord(values) {
  return { kind: "grant", payload: { version: STATE_VERSION, values: copyValues(values) } };
}
var LoginDatabaseState = class _LoginDatabaseState {
  constructor(provider, onError) {
    this.provider = provider;
    this.onError = onError;
  }
  provider;
  onError;
  snapshots = /* @__PURE__ */ new Map();
  listeners = /* @__PURE__ */ new Map();
  pending = /* @__PURE__ */ new Map();
  lastErrors = /* @__PURE__ */ new Set();
  pollTimer;
  closed = false;
  refreshing = false;
  static async open(provider, seeds, onError) {
    const state = new _LoginDatabaseState(provider, onError);
    for (const bucket of BUCKETS) {
      const key = stateKey(bucket);
      const record = await provider.modifyRecord(key, async (current) => {
        if (current === void 0) return stateRecord(seeds[bucket]);
        if (bucket !== "settings") return void 0;
        const values = decodeValues(current, bucket);
        const missingSettings = Object.fromEntries(
          Object.entries(seeds.settings).filter(([setting]) => !(setting in values))
        );
        return Object.keys(missingSettings).length === 0 ? void 0 : stateRecord({ ...values, ...missingSettings });
      });
      state.snapshots.set(bucket, decodeValues(record, bucket));
    }
    state.pollTimer = setInterval(() => {
      void state.refresh();
    }, POLL_INTERVAL_MS);
    state.pollTimer.unref?.();
    return state;
  }
  read(bucket) {
    return copyValues(this.snapshots.get(bucket) ?? {});
  }
  subscribe(bucket, listener) {
    let listeners = this.listeners.get(bucket);
    if (listeners === void 0) {
      listeners = /* @__PURE__ */ new Set();
      this.listeners.set(bucket, listeners);
    }
    listeners.add(listener);
    return () => listeners.delete(listener);
  }
  set(bucket, key, value) {
    this.mutate(bucket, (values) => {
      Object.defineProperty(values, key, {
        configurable: true,
        enumerable: true,
        value,
        writable: true
      });
    });
  }
  delete(bucket, key) {
    this.mutate(bucket, (values) => {
      delete values[key];
    });
  }
  removeWhere(bucket, predicate) {
    this.mutate(bucket, (values) => {
      for (const [key, value] of Object.entries(values)) {
        if (predicate(value)) delete values[key];
      }
    });
  }
  async flush() {
    const results = await Promise.allSettled([...this.pending.values()].flatMap((operations) => [...operations]));
    const failures = results.filter((result) => result.status === "rejected");
    if (failures.length > 0) {
      throw new AggregateError(failures.map((result) => result.reason), "dsh-login: database state writes failed");
    }
    if (this.lastErrors.size > 0) {
      const error = this.lastErrors.values().next().value;
      this.lastErrors.clear();
      throw new Error("dsh-login: database state persistence failed", { cause: error });
    }
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this.pollTimer !== void 0) clearInterval(this.pollTimer);
    try {
      await this.flush();
    } finally {
      this.listeners.clear();
    }
  }
  mutate(bucket, change) {
    const key = stateKey(bucket);
    const operation = this.provider.modifyRecord(key, async (current) => {
      const values = current === void 0 ? this.read(bucket) : decodeValues(current, bucket);
      change(values);
      return stateRecord(values);
    }).then((record) => {
      this.commit(bucket, decodeValues(record, bucket));
    });
    let operations = this.pending.get(bucket);
    if (operations === void 0) {
      operations = /* @__PURE__ */ new Set();
      this.pending.set(bucket, operations);
    }
    operations.add(operation);
    void operation.catch((error) => {
      this.lastErrors.add(error);
      this.commit(bucket, {});
      this.onError(`dsh-login: failed to persist database state "${bucket}"`, error);
    }).finally(() => {
      operations.delete(operation);
      if (operations.size === 0) this.pending.delete(bucket);
    }).catch(() => void 0);
  }
  async refresh() {
    if (this.closed || this.refreshing) return;
    this.refreshing = true;
    try {
      for (const bucket of BUCKETS) {
        if (this.closed) break;
        if (this.pending.get(bucket)?.size) continue;
        try {
          const record = await this.provider.readRecord(stateKey(bucket));
          if (this.closed) return;
          this.commit(bucket, decodeValues(record, bucket));
        } catch (error) {
          if (this.closed) return;
          this.commit(bucket, {});
          this.onError(`dsh-login: failed to refresh database state "${bucket}"`, error);
        }
      }
    } finally {
      this.refreshing = false;
    }
  }
  commit(bucket, values) {
    const previous = this.snapshots.get(bucket);
    const next = copyValues(values);
    if (previous !== void 0 && JSON.stringify(previous) === JSON.stringify(next)) return;
    this.snapshots.set(bucket, next);
    for (const listener of this.listeners.get(bucket) ?? []) listener(copyValues(next));
  }
};

// src/shared-workspace.ts
import { access as access2, lstat, readFile as readFile3, stat as stat2 } from "node:fs/promises";
import { constants as fsConstants2 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { isAbsolute, join as join4, resolve as resolve3 } from "node:path";
var CONFIG_FILENAME = ".dsh-storage-db.json";
var consoleWarn = (message) => console.warn(message);
function configPath() {
  const configured = process.env.DSH_STORAGE_DB_CONFIG_PATH?.trim();
  if (configured !== void 0 && configured !== "") {
    if (!isAbsolute(configured)) {
      throw new Error("dsh-login: DSH_STORAGE_DB_CONFIG_PATH must be an absolute path");
    }
    return resolve3(configured);
  }
  const dshHome = process.env.DSH_HOME?.trim();
  return resolve3(dshHome || join4(homedir2(), ".dsh"), CONFIG_FILENAME);
}
async function loadSharedWorkspaceRoot(warn = consoleWarn) {
  let path;
  try {
    path = configPath();
  } catch (error) {
    warn(`dsh-login: cannot resolve database storage config path: ${messageOf(error)}; using the local workspace default`);
    return void 0;
  }
  let contents;
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) {
      warn(`dsh-login: database storage config is not a regular file: ${path}; using the local workspace default`);
      return void 0;
    }
    if (process.platform !== "win32" && (info.mode & 63) !== 0) {
      warn(`dsh-login: database storage config permissions are too broad: ${path}; using the local workspace default`);
      return void 0;
    }
    contents = await readFile3(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return void 0;
    warn(`dsh-login: cannot read database storage config ${path}: ${messageOf(error)}; using the local workspace default`);
    return void 0;
  }
  let parsed;
  try {
    parsed = JSON.parse(contents);
  } catch (error) {
    warn(`dsh-login: database storage config is invalid JSON: ${path}; using the local workspace default`);
    return void 0;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    warn(`dsh-login: database storage config must contain an object: ${path}; using the local workspace default`);
    return void 0;
  }
  const configured = Reflect.get(parsed, "sharedWorkspaceRoot");
  if (configured === void 0 || configured === "") return void 0;
  if (typeof configured !== "string" || configured.trim() === "" || !isAbsolute(configured)) {
    warn("dsh-login: sharedWorkspaceRoot must be an absolute server path; using the local workspace default");
    return void 0;
  }
  const root = resolve3(configured.trim());
  try {
    const info = await stat2(root);
    if (!info.isDirectory()) {
      warn(`dsh-login: shared workspace root is not a directory: ${root}; using the local workspace default`);
      return void 0;
    }
    await access2(root, fsConstants2.R_OK | fsConstants2.W_OK | fsConstants2.X_OK);
  } catch (error) {
    warn(`dsh-login: shared workspace root is not accessible: ${root}: ${messageOf(error)}; using the local workspace default`);
    return void 0;
  }
  return root;
}
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

// src/loopback-relay.ts
import { createServer, connect, isIP } from "node:net";
var LOOPBACK_RELAY_HOST = "127.0.0.1";
var LISTEN_RETRY_ATTEMPTS = 12;
function isRelayableBind(host) {
  if (host === void 0) return false;
  let value = host.trim().toLowerCase();
  if (value === "" || value === "localhost") return false;
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  const zoneAt = value.indexOf("%");
  const bare = zoneAt === -1 ? value : value.slice(0, zoneAt);
  if (bare === "0.0.0.0" || bare === "::") return false;
  if (bare === "::1") return false;
  if (bare.startsWith("127.") || bare.startsWith("::ffff:127.")) return false;
  return isIP(bare) !== 0;
}
var LoopbackRelay = class {
  constructor(deps) {
    this.deps = deps;
    this.listenHost = deps.listenHost ?? LOOPBACK_RELAY_HOST;
    this.needsRelay = deps.needsRelay ?? isRelayableBind;
    this.retryDelayMs = deps.retryDelayMs ?? 150;
  }
  deps;
  listenHost;
  needsRelay;
  retryDelayMs;
  server;
  listenPort;
  sockets = /* @__PURE__ */ new Set();
  target;
  error = null;
  lastWarnKey = "";
  retryTimer;
  retryLeft = LISTEN_RETRY_ATTEMPTS;
  paused = false;
  disposed = false;
  /** Serialized reconcile queue; `queued` marks one not-yet-started run. */
  queue = Promise.resolve();
  queued = false;
  status() {
    return {
      active: this.server !== void 0,
      listenHost: this.listenHost,
      listenPort: this.listenPort ?? null,
      targetHost: this.target?.host ?? null,
      targetPort: this.target?.port ?? null,
      error: this.error
    };
  }
  sync() {
    if (this.disposed || this.paused) return this.queue;
    if (!this.queued) {
      this.queued = true;
      this.queue = this.queue.then(async () => {
        this.queued = false;
        try {
          await this.reconcile();
        } catch (error) {
          this.report("reconcile", error);
        }
      });
    }
    return this.queue;
  }
  async pause() {
    this.paused = true;
    this.clearRetry();
    this.queue = this.queue.then(async () => {
      this.queued = false;
      await this.closeListener();
    });
    await this.queue;
  }
  resume() {
    this.paused = false;
    this.retryLeft = LISTEN_RETRY_ATTEMPTS;
    if (!this.disposed) void this.sync();
  }
  async shutdown() {
    this.disposed = true;
    this.clearRetry();
    this.queue = this.queue.then(async () => {
      this.queued = false;
      await this.closeListener();
    });
    await this.queue;
  }
  async reconcile() {
    if (this.disposed || this.paused) {
      await this.closeListener();
      return;
    }
    const raw = this.deps.readTarget();
    const target = raw !== void 0 && this.needsRelay(raw.host) && Number.isInteger(raw.port) && raw.port > 0 ? { host: raw.host, port: raw.port } : void 0;
    this.target = target;
    if (target === void 0) {
      this.clearRetry();
      await this.closeListener();
      return;
    }
    if (this.server !== void 0 && this.listenPort === target.port) return;
    if (this.server !== void 0) await this.closeListener();
    await this.openListener(target.port);
  }
  openListener(port) {
    return new Promise((resolve4) => {
      const server = createServer({ allowHalfOpen: true }, (client) => this.bridge(client));
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        resolve4();
      };
      const onStartupError = (error) => {
        const code = error.code;
        if (code === "EADDRINUSE" && !this.disposed && !this.paused && this.retryLeft > 0) {
          this.retryLeft -= 1;
          this.retryTimer = setTimeout(() => {
            this.retryTimer = void 0;
            void this.sync();
          }, this.retryDelayMs);
        } else {
          this.report(`listen ${this.listenHost}:${String(port)}`, error);
        }
        settle();
      };
      server.once("error", onStartupError);
      server.listen({ host: this.listenHost, port }, () => {
        server.off("error", onStartupError);
        if (this.disposed || this.paused) {
          server.close(() => settle());
          return;
        }
        this.server = server;
        this.listenPort = port;
        this.error = null;
        this.lastWarnKey = "";
        this.retryLeft = LISTEN_RETRY_ATTEMPTS;
        server.on("error", (error) => this.report(`listen ${this.listenHost}:${String(port)}`, error));
        settle();
      });
    });
  }
  /** Pipe one accepted browser connection to the live webserver bind. */
  bridge(client) {
    const target = this.target;
    this.sockets.add(client);
    client.once("close", () => this.sockets.delete(client));
    client.on("error", () => {
    });
    if (target === void 0 || this.disposed) {
      client.destroy();
      return;
    }
    const upstream = connect({ host: target.host, port: target.port, allowHalfOpen: true });
    this.sockets.add(upstream);
    upstream.once("close", () => this.sockets.delete(upstream));
    upstream.on("error", (error) => {
      this.report(`connect ${target.host}:${String(target.port)}`, error);
      client.destroy();
      upstream.destroy();
    });
    client.on("close", () => {
      if (!upstream.destroyed) upstream.destroy();
    });
    upstream.on("close", () => {
      if (!client.destroyed) client.destroy();
    });
    client.pipe(upstream);
    upstream.pipe(client);
  }
  async closeListener() {
    const server = this.server;
    this.server = void 0;
    this.listenPort = void 0;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    if (server === void 0) return;
    await new Promise((resolve4) => {
      server.close(() => resolve4());
    });
  }
  clearRetry() {
    if (this.retryTimer === void 0) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = void 0;
  }
  report(key, error) {
    this.error = error instanceof Error ? error.message : String(error);
    if (key === this.lastWarnKey) return;
    this.lastWarnKey = key;
    this.deps.warn(`dsh-login: \u56DE\u73AF\u8F6C\u53D1\uFF08${key}\uFF09\u5F02\u5E38`, error);
  }
};

// src/glue.ts
var DSH_LOGIN_OWNERSHIP_SERVICE = "dshLoginOwnership";
function createDshLoginIsolation(deps) {
  return createRemoteIsolation({
    ownership: deps.ownership,
    currentSessionId: deps.currentSessionId ?? (() => void 0),
    isAdmin: deps.isAdmin
  });
}
function composeGuardedGateway(gateway, isolation) {
  return wrapRemoteGateway(gateway, isolation.resolveUser, isolation.owns);
}
function getDshLoginOwnership(ctx) {
  try {
    const get = ctx.get;
    return get.call(ctx, DSH_LOGIN_OWNERSHIP_SERVICE);
  } catch {
    return void 0;
  }
}
function composeDshLoginGuard(ctx, gateway) {
  const ownership = getDshLoginOwnership(ctx);
  if (ownership === void 0) return gateway;
  const agents = ctx.agents;
  const isolation = createDshLoginIsolation({
    ownership,
    currentSessionId: () => agents?.currentInitiator?.()?.id
  });
  return composeGuardedGateway(gateway, isolation);
}

// src/index.ts
var name = "dsh-login";
var inject = ["webServer", "credentials"];
var provide = ["dshLoginOwnership", DSH_LOGIN_AUTH_SERVICE];
function registerGatewayFallback(webServer, handler, store, identity) {
  const seat = webServer.registerFallback(handler);
  const retained = webServer.fallback;
  const normalized = typeof retained === "object" && retained !== null && retained.handler === handler;
  if (!normalized) return seat;
  seat();
  return webServer.registerFallback({
    handler,
    // Require a Peer only where this deployment can actually mint one: the
    // connection seam's provider is registered when `connection` loads. A
    // boot without it (tests, minimal hosts) keeps serving the shell, exactly
    // as the rc.5 path did, because the gateway still runs its own cookie wall.
    auth: (request) => {
      const session = sessionFromHeaders(request.headers, store);
      if (session === void 0) return "anonymous";
      return identity.peerForSession(session.token, session.user) === void 0 ? "anonymous" : "required";
    }
  });
}
async function apply(ctx, rawConfig) {
  const config = applyEnvOverrides(rawConfig);
  if (!config.enabled) return;
  const dataDir = config.dataDir === "" ? join5(resolveDshHome(), ".dsh-login") : config.dataDir;
  const store = new SessionStore(config.sessionTtl, join5(dataDir, "sessions.json"));
  const users = new UserStore(ctx.credentials, credentialRef(`${config.password}_USERS`));
  const ownership = new OwnershipIndex(join5(dataDir, "ownership.json"));
  ctx.provide("dshLoginOwnership", ownership);
  const hosts = new TrustedHosts(join5(dataDir, "trusted-hosts.json"));
  const defaultWorkspaceSetting = new DefaultWorkspaceSetting(join5(dataDir, "settings.json"), config.defaultWorkspace);
  const remoteWebUiSetting = new BooleanSetting(join5(dataDir, "settings-remote-web-ui.json"), config.remoteWebUiCompat, "remote-web-ui");
  const sidebarSetting = new BooleanSetting(join5(dataDir, "settings-sidebar.json"), true, "sidebar");
  let sharedState;
  const credentialProvider = ctx.credentials;
  if (credentialProvider.name === "credentials-runtime") {
    const logger = ctx.logger;
    sharedState = await LoginDatabaseState.open(credentialProvider, {
      sessions: store.snapshot(),
      ownership: ownership.snapshot(),
      hosts: hosts.snapshot(),
      settings: {
        "default-workspace": defaultWorkspaceSetting.get(),
        "remote-web-ui": remoteWebUiSetting.get(),
        sidebar: sidebarSetting.get()
      }
    }, (message, error) => {
      const detail = error instanceof Error ? error.message : String(error);
      const output = `${message}: ${detail}`;
      if (typeof logger?.warn === "function") logger.warn(output);
      else console.warn(output);
    });
    store.attachSharedState(sharedState);
    ownership.attachSharedState(sharedState);
    hosts.attachSharedState(sharedState);
    defaultWorkspaceSetting.attachSharedState(sharedState);
    remoteWebUiSetting.attachSharedState(sharedState);
    sidebarSetting.attachSharedState(sharedState);
  }
  const remoteWebUiCompat = new RemoteWebUiCompat({
    getSettings: () => ctx.get("settings")
  });
  const distIndex = config.distIndex === "" ? resolveDistIndex() : config.distIndex;
  const localAuth = config.localAuth === true;
  const effectiveLoginRedirectUrl = localAuth ? "" : config.loginRedirectUrl;
  const gatewayConfig = { ...config, distIndex, loginRedirectUrl: effectiveLoginRedirectUrl };
  const externalBase = {
    method: config.authApiMethod,
    token: config.authApiToken,
    forwardHeaders: config.authApiForwardHeaders,
    timeoutMs: config.authApiTimeoutMs,
    userField: config.authApiUserField,
    adminField: config.authApiAdminField,
    adminRoles: config.authApiAdminRoles
  };
  const externalAuth = localAuth || config.authApiUrl === "" ? void 0 : {
    ...externalBase,
    url: config.authApiUrl
  };
  const externalAuthLocalhost = localAuth || config.authApiLocalhostUrl === "" ? void 0 : {
    ...externalBase,
    url: config.authApiLocalhostUrl
  };
  const loginAuth = createDshLoginAuthService(store, {
    external: () => externalAuth,
    externalLocalhost: () => externalAuthLocalhost,
    checkMethod: () => config.authApiCheckMethod
  });
  ctx.provide(DSH_LOGIN_AUTH_SERVICE, loginAuth);
  const loginDeps = {
    users,
    store,
    sessionTtl: config.sessionTtl,
    hosts,
    autoTrust: config.autoTrustHosts,
    external: externalAuth,
    externalLocalhost: externalAuthLocalhost,
    loginRedirectUrl: effectiveLoginRedirectUrl
  };
  const runtime = config.takeOverWebRuntime ? provideWebRuntime(ctx, config.trustedHosts) : void 0;
  const sharedRootWarn = (message) => {
    const logger = ctx.logger;
    if (typeof logger?.warn === "function") logger.warn(message);
    else console.warn(message);
  };
  const workspaceRoot = config.workspaceRoot === "" ? await loadSharedWorkspaceRoot(sharedRootWarn) ?? join5(resolveDshHome(), "workspaces") : config.workspaceRoot;
  const provisioner = new DefaultWorkspaceProvisioner({
    workspaceRoot,
    getApi: createHostSessionApi(ctx),
    ownership,
    getRegistry: () => tryGetService(ctx, "workspaceRegistry"),
    enabled: () => defaultWorkspaceSetting.get()
  });
  const loginPageRoute = {
    kind: "exact",
    path: "/login",
    // DSH 0.2.3-alpha.1 admission: every route defaults to `required`, so the
    // login wall's own pages must declare themselves reachable without a Peer
    // (otherwise the webserver answers 503 before the cookie check runs).
    // rc.5 lines ignore the field.
    auth: "anonymous",
    handler: async (req, res) => {
      const basePath = mountPrefix(req, config.webBasePath);
      const html = externalAuth === void 0 && externalAuthLocalhost === void 0 && await users.isEmpty() ? renderSetupPage(basePath) : renderLoginPage(basePath);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    }
  };
  const identity = createWebIdentity(ctx, store);
  const gatewayHandler = createGatewayHandler(ctx, gatewayConfig, store, identity, {
    provisioner,
    external: externalAuth,
    externalLocalhost: externalAuthLocalhost,
    hosts,
    autoTrust: config.autoTrustHosts,
    users
  });
  const getOptional = (key) => ctx.get(key);
  const warnLog = (message, error) => {
    const logger = ctx.logger;
    if (typeof logger?.warn === "function") logger.warn(message, error);
    else console.warn(message, error);
  };
  const relay = new LoopbackRelay({
    readTarget: () => {
      const webServer = getOptional("webServer");
      if (webServer === void 0 || typeof webServer.port !== "number" || webServer.port <= 0) return void 0;
      const host = typeof webServer.host === "string" && webServer.host !== "" ? webServer.host : LOOPBACK_HOST;
      return { host, port: webServer.port };
    },
    warn: warnLog
  });
  const lanAccessDeps = {
    getWebServer: () => ctx.get("webServer"),
    getEditor: () => getOptional("configEditor"),
    getPatchPath: () => {
      const editor = getOptional("configEditor");
      if (typeof editor?.documentPath === "string" && editor.documentPath !== "") return editor.documentPath;
      const profile = getOptional("profileContext");
      return profile?.patchPath ?? "";
    },
    warn: warnLog,
    relay
  };
  const lanAccess = {
    state: () => {
      void relay.sync();
      return readLanAccessState(lanAccessDeps);
    },
    set: async (enabled) => {
      try {
        return await setLanAccess(lanAccessDeps, enabled);
      } catch (error) {
        lanAccessDeps.warn("dsh-login: \u5C40\u57DF\u7F51\u8BBF\u95EE\u5207\u6362\u5931\u8D25", error);
        throw error;
      }
    }
  };
  ctx.effect(() => {
    const timer = setInterval(() => {
      void relay.sync();
    }, 3e3);
    void relay.sync();
    return async () => {
      clearInterval(timer);
      await relay.shutdown();
    };
  }, "dsh-login: loopback relay");
  ctx.effect(() => ctx.webServer.register(loginPageRoute), "dsh-login: /login");
  ctx.effect(() => ctx.webServer.register({
    kind: "exact",
    path: "/api/auth/setup",
    auth: "anonymous",
    handler: createSetupHandler(loginDeps)
  }), "dsh-login: /api/auth/setup");
  ctx.effect(() => ctx.webServer.register({
    kind: "exact",
    path: "/api/auth/login",
    auth: "anonymous",
    handler: createLoginHandler(loginDeps)
  }), "dsh-login: /api/auth/login");
  ctx.effect(() => ctx.webServer.register({
    kind: "exact",
    path: "/api/auth/logout",
    auth: "anonymous",
    handler: createLogoutHandler(store)
  }), "dsh-login: /api/auth/logout");
  ctx.effect(() => ctx.webServer.register({
    kind: "exact",
    path: "/logout",
    auth: "anonymous",
    handler: createLogoutRedirectHandler(store, config.webBasePath)
  }), "dsh-login: /logout");
  for (const route of createAdminRoutes({ users, store, hosts, defaultWorkspaceSetting, remoteWebUiSetting, sidebarSetting, remoteWebUiCompat, onRemoteWebUiApply: (enabled) => applyWithRetry(remoteWebUiCompat, enabled, config.remoteWebUiPublicBaseUrl, 3, 50), lanAccess })) {
    ctx.effect(() => ctx.webServer.register({ ...route, auth: "anonymous" }), `dsh-login: ${route.path}`);
  }
  for (const route of createPluginApiRoutes({ auth: loginAuth })) {
    ctx.effect(() => ctx.webServer.register({ ...route, auth: "anonymous" }), `dsh-login: ${route.path}`);
  }
  const bootCompat = applyWithRetry(remoteWebUiCompat, remoteWebUiSetting.get(), config.remoteWebUiPublicBaseUrl);
  void bootCompat;
  ctx.effect(
    () => registerGatewayFallback(ctx.webServer, gatewayHandler, store, identity),
    "dsh-login: gateway fallback"
  );
  ctx.effect(
    () => ctx.on("webserver/request", createRootRouteListener(gatewayHandler)),
    "dsh-login: root route hook"
  );
  ctx.inject(["connection", "connection.authentication"], (fork) => {
    fork.effect(
      () => identity.register(fork.connection),
      "dsh-login: connection authentication provider"
    );
  });
  if (config.apiBridgeAuth) {
    const reported = /* @__PURE__ */ new Set();
    const reportUnknownMethod = (method, username) => {
      if (reported.has(method)) return;
      reported.add(method);
      const message = `dsh-login: /api/${method} was denied for '${username}' but is not part of the DSH ${WIRE_SURFACE_DSH_VERSION} wire surface this build knows \u2014 upstream may have renamed it; refresh src/api-filter.ts (node scripts/dump-wire-surface.mjs)`;
      const logger = ctx.logger;
      if (typeof logger?.warn === "function") logger.warn(message);
      else console.warn(message);
    };
    const ownedProvider = (username) => probeOwnedSessionIds(username, ownership, createHostSessionSource(ctx));
    ctx.effect(
      () => ctx.on("connection/request", createApiBridgeAuth({
        store,
        ownership,
        quietDenials: config.quietDenials,
        ownedProvider,
        provisioner,
        onUnknownMethod: reportUnknownMethod
      }), { global: true }),
      "dsh-login: /api bridge auth wall"
    );
  }
  if (config.apiBridgeAuth) {
    const warnLog2 = (message) => {
      const logger = ctx.logger;
      if (typeof logger?.warn === "function") logger.warn(message);
      else console.warn(message);
    };
    const guardDeps = {
      store,
      ownership,
      sessionSource: () => createHostSessionSource(ctx)
    };
    ctx.inject(["connection", "typertGateway"], (fork) => {
      fork.effect(() => {
        const uninstallAdmit = installAdmitShadow(fork.connection, guardDeps, warnLog2);
        const uninstallDispatch = installDispatchShadows(tryGetService(fork, "typertGateway"), guardDeps, warnLog2);
        return () => {
          uninstallAdmit();
          uninstallDispatch();
        };
      }, "dsh-login: dispatch-seam guard");
    });
  }
  const cap = deriveCapabilities({ username: "", isAdmin: false });
  const sessionBaselineScript = `window.__DSH_SESSION__={username:null,isAdmin:false,capabilities:${JSON.stringify(cap)}};`;
  ctx.effect(() => ctx.on("webserver/index-inject", (table) => {
    table.push({ kind: "script", placement: "head", text: sessionBaselineScript });
  }), "dsh-login: capability baseline injection");
  ctx.effect(() => () => {
    identity.disposeAll();
    if (sharedState !== void 0) return sharedState.close();
    return Promise.all([store.flush(), ownership.flush(), hosts.flush(), defaultWorkspaceSetting.flush(), remoteWebUiSetting.flush(), sidebarSetting.flush()]);
  }, "dsh-login: sessions + ownership + hosts + settings flush");
}
export {
  Config,
  DSH_LOGIN_OWNERSHIP_SERVICE,
  apply,
  composeDshLoginGuard,
  composeGuardedGateway,
  createDshLoginIsolation,
  createRemoteIsolation,
  getDshLoginOwnership,
  inject,
  name,
  provide,
  wrapRemoteGateway
};
//# sourceMappingURL=index.js.map
