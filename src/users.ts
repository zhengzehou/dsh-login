import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import type { CredentialProvider, CredentialRef } from '@deepseek-ai/dsh-credentials'

export interface UserRecord {
  username: string
  hash: string
  salt: string
  isAdmin: boolean
  createdAt: number
  /** Epoch ms of the user's most recent successful login; absent = never. */
  lastLoginAt?: number
  /** Disabled accounts cannot log in; absent on legacy records (= false). */
  disabled?: boolean
  /**
   * 外部身份自动登记的用户（来自 authApiUrl 校验结果）。这类记录持有不可知的
   * 随机密码哈希，永远不能通过本地密码校验；账号列表用它区分来源。
   */
  external?: boolean
}

const USERNAME_PATTERN = /^[a-zA-Z0-9_-]{1,32}$/
const KEY_LEN = 64

function hashPassword(password: string, saltHex: string): string {
  return scryptSync(password, Buffer.from(saltHex, 'hex'), KEY_LEN).toString('hex')
}

function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))
}

export class UserStore {
  constructor(
    private readonly credentials: CredentialProvider,
    private readonly ref: CredentialRef,
  ) {}

  async list(): Promise<UserRecord[]> {
    const resolved = await this.credentials.resolve(this.ref)
    if (resolved === undefined) return []
    try {
      const parsed = JSON.parse(resolved.value) as UserRecord[]
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }

  async isEmpty(): Promise<boolean> {
    return (await this.list()).length === 0
  }

  async create(username: string, password: string, isAdmin: boolean): Promise<UserRecord> {
    if (!USERNAME_PATTERN.test(username)) throw new Error('invalid username')
    if (password.length === 0) throw new Error('password must not be empty')
    const records = await this.list()
    if (records.some(u => u.username === username)) throw new Error(`user "${username}" already exists`)
    const salt = randomBytes(16).toString('hex')
    const record: UserRecord = {
      username, salt, hash: hashPassword(password, salt),
      isAdmin: records.length === 0 ? true : isAdmin,
      createdAt: Date.now(),
    }
    await this.credentials.set(this.ref, JSON.stringify([...records, record]))
    return record
  }

  async verify(username: string, password: string): Promise<UserRecord | undefined> {
    const record = (await this.list()).find(u => u.username === username)
    if (record === undefined) return undefined
    // Disabled accounts fail closed with the same generic miss as unknown
    // users — no signal that the account exists. External identities never
    // carry a usable local password: their hash is random and unknown.
    if (record.disabled === true || record.external === true) return undefined
    return constantTimeEqualHex(hashPassword(password, record.salt), record.hash) ? record : undefined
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
  async upsertExternal(username: string, isAdmin: boolean): Promise<UserRecord | undefined> {
    if (!USERNAME_PATTERN.test(username)) throw new Error('invalid username')
    const records = await this.list()
    const existing = records.find(u => u.username === username)
    if (existing !== undefined) {
      if (existing.disabled === true) return undefined
      // 同名本地账号：保留其密码与角色，不劫持本地账号治理；只记审计时间。
      // 同名外部账号：接口是角色权威，同步 isAdmin。
      if (existing.external === true) existing.isAdmin = isAdmin
      existing.lastLoginAt = Date.now()
      await this.credentials.set(this.ref, JSON.stringify(records))
      return existing
    }
    const salt = randomBytes(16).toString('hex')
    const record: UserRecord = {
      username,
      salt,
      // 32 字节随机密码的哈希：任何人（包括管理员）都无法用本地密码登录。
      hash: hashPassword(randomBytes(32).toString('hex'), salt),
      isAdmin,
      external: true,
      createdAt: Date.now(),
      lastLoginAt: Date.now(),
    }
    await this.credentials.set(this.ref, JSON.stringify([...records, record]))
    return record
  }

  /**
   * Set or clear the disabled flag for `username`. The caller (admin API)
   * owns the last-enabled-admin guard and session revocation.
   */
  async setDisabled(username: string, disabled: boolean): Promise<void> {
    const records = await this.list()
    const record = records.find(u => u.username === username)
    if (record === undefined) throw new Error(`unknown user "${username}"`)
    if (disabled) record.disabled = true
    else delete record.disabled
    await this.credentials.set(this.ref, JSON.stringify(records))
  }

  /**
   * Stamp `lastLoginAt` for a verified login. Best-effort audit field:
   * unknown users are a silent no-op so this can never fail a login.
   */
  async touchLastLogin(username: string): Promise<void> {
    const records = await this.list()
    const record = records.find(u => u.username === username)
    if (record === undefined) return
    record.lastLoginAt = Date.now()
    await this.credentials.set(this.ref, JSON.stringify(records))
  }

  async setPassword(username: string, password: string): Promise<void> {
    if (password.length === 0) throw new Error('password must not be empty')
    const records = await this.list()
    const record = records.find(u => u.username === username)
    if (record === undefined) throw new Error(`unknown user "${username}"`)
    record.salt = randomBytes(16).toString('hex')
    record.hash = hashPassword(password, record.salt)
    await this.credentials.set(this.ref, JSON.stringify(records))
  }

  async remove(username: string): Promise<void> {
    const records = await this.list()
    const next = records.filter(u => u.username !== username)
    if (next.length === records.length) throw new Error(`unknown user "${username}"`)
    await this.credentials.set(this.ref, JSON.stringify(next))
  }
}
