import { describe, expect, it } from 'vitest'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { UserStore } from '../src/users.ts'
import { MemoryCredentials } from './memory-credentials.ts'

const ref = credentialRef('DSH_LOGIN_PASSWORD_USERS')

function makeStore(): { store: UserStore; creds: MemoryCredentials } {
  const creds = new MemoryCredentials()
  return { store: new UserStore(creds as never, ref), creds }
}

describe('UserStore disabled accounts', () => {
  it('setDisabled(true) blocks verify; setDisabled(false) restores it', async () => {
    const { store } = makeStore()
    await store.create('alice', 'pw', true)
    await store.setDisabled('alice', true)
    expect((await store.list()).find(u => u.username === 'alice')?.disabled).toBe(true)
    expect(await store.verify('alice', 'pw')).toBeUndefined()
    await store.setDisabled('alice', false)
    expect((await store.list()).find(u => u.username === 'alice')?.disabled).toBeUndefined()
    expect((await store.verify('alice', 'pw'))?.username).toBe('alice')
  })

  it('setDisabled throws for an unknown user', async () => {
    const { store } = makeStore()
    await expect(store.setDisabled('ghost', true)).rejects.toThrow(/unknown user/i)
  })
})

describe('UserStore external accounts', () => {
  it('upsertExternal creates a non-local-loginable record with an audit stamp', async () => {
    const { store } = makeStore()
    const record = await store.upsertExternal('alice', true)
    expect(record).toMatchObject({ username: 'alice', isAdmin: true, external: true })
    expect(record!.lastLoginAt).toBeGreaterThan(0)
    // 随机密码哈希：任何本地密码都校验不过。
    expect(await store.verify('alice', 'anything')).toBeUndefined()
    expect(await store.isEmpty()).toBe(false)
  })

  it('upsertExternal refreshes the role and audit stamp of an existing external user', async () => {
    const { store } = makeStore()
    await store.upsertExternal('alice', false)
    const refreshed = await store.upsertExternal('alice', true)
    expect(refreshed?.isAdmin).toBe(true)
    expect((await store.list()).filter(u => u.username === 'alice')).toHaveLength(1)
  })

  it('upsertExternal never hijacks a local account password or role', async () => {
    const { store } = makeStore()
    await store.create('root', 'root-pw', true)
    await store.create('alice', 'local-pw', false)
    await store.upsertExternal('alice', true)
    expect(await store.verify('alice', 'local-pw')).toMatchObject({ username: 'alice', isAdmin: false })
    expect((await store.list()).find(u => u.username === 'alice')?.external).toBeUndefined()
  })

  it('upsertExternal refuses a disabled account', async () => {
    const { store } = makeStore()
    await store.upsertExternal('alice', false)
    await store.setDisabled('alice', true)
    expect(await store.upsertExternal('alice', true)).toBeUndefined()
  })

  it('upsertExternal rejects invalid usernames', async () => {
    const { store } = makeStore()
    await expect(store.upsertExternal('bad name', false)).rejects.toThrow(/username/i)
  })
})

describe('UserStore', () => {
  it('starts empty', async () => {
    const { store } = makeStore()
    expect(await store.isEmpty()).toBe(true)
  })

  it('first user becomes admin, second not by default', async () => {
    const { store } = makeStore()
    const admin = await store.create('alice', 'pw-a-123456', true)
    expect(admin.isAdmin).toBe(true)
    const bob = await store.create('bob', 'pw-b-123456', false)
    expect(bob.isAdmin).toBe(false)
    expect((await store.list()).map(u => u.username)).toEqual(['alice', 'bob'])
  })

  it('verify accepts correct password and rejects wrong/unknown', async () => {
    const { store } = makeStore()
    await store.create('alice', 'correct horse', true)
    expect((await store.verify('alice', 'correct horse'))?.username).toBe('alice')
    expect(await store.verify('alice', 'wrong')).toBeUndefined()
    expect(await store.verify('nobody', 'x')).toBeUndefined()
  })

  it('verify is false after setPassword change', async () => {
    const { store } = makeStore()
    await store.create('alice', 'old', true)
    await store.setPassword('alice', 'new')
    expect(await store.verify('alice', 'old')).toBeUndefined()
    expect((await store.verify('alice', 'new'))?.username).toBe('alice')
  })

  it('create rejects duplicates and invalid input', async () => {
    const { store } = makeStore()
    await store.create('alice', 'pw', true)
    await expect(store.create('alice', 'pw2', false)).rejects.toThrow(/exists/i)
    await expect(store.create('Bad Name', 'pw', false)).rejects.toThrow(/username/i)
    await expect(store.create('bob', '', false)).rejects.toThrow(/password/i)
  })

  it('remove deletes the user', async () => {
    const { store } = makeStore()
    await store.create('alice', 'pw', true)
    await store.remove('alice')
    expect(await store.isEmpty()).toBe(true)
  })
})
