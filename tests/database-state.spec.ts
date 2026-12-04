import { Context } from '@deepseek-ai/cordis'
import {
  CredentialProvider,
  type CredentialInfo,
  type CredentialKey,
  type CredentialRecord,
  type CredentialRecordEntry,
  type CredentialRecordInfo,
  type CredentialRef,
  type ResolvedCredential,
} from '@deepseek-ai/dsh-credentials'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { BooleanSetting } from '../src/boolean-setting.ts'
import { LoginDatabaseState, type LoginStateSeeds } from '../src/database-state.ts'
import { TrustedHosts } from '../src/hosts.ts'
import { OwnershipIndex } from '../src/ownership.ts'
import { SessionStore } from '../src/session.ts'

class MemoryDatabaseCredentials extends CredentialProvider {
  override readonly name = 'credentials-runtime'
  private readonly records = new Map<CredentialKey, CredentialRecord>()
  private readonly locks = new Map<CredentialKey, Promise<void>>()

  constructor() {
    super(new Context())
  }

  override resolve(_ref: CredentialRef): Promise<ResolvedCredential | undefined> {
    return Promise.resolve(undefined)
  }

  override describe(_ref: CredentialRef): Promise<CredentialInfo> {
    return Promise.resolve({ configured: false, writable: true })
  }

  override set(_ref: CredentialRef, _value: string): Promise<void> {
    return Promise.resolve()
  }

  override unset(_ref: CredentialRef): Promise<void> {
    return Promise.resolve()
  }

  override readRecord(key: CredentialKey): Promise<CredentialRecord | undefined> {
    return Promise.resolve(this.records.get(key))
  }

  override describeRecord(key: CredentialKey): Promise<CredentialRecordInfo> {
    const record = this.records.get(key)
    return Promise.resolve(record === undefined
      ? { configured: false, writable: true }
      : { configured: true, kind: record.kind, writable: true })
  }

  override listRecords(): Promise<readonly CredentialRecordEntry[]> {
    return Promise.resolve([...this.records].map(([key, record]) => ({ key, kind: record.kind })))
  }

  override async modifyRecord(
    key: CredentialKey,
    mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>,
  ): Promise<CredentialRecord | undefined> {
    const previous = this.locks.get(key) ?? Promise.resolve()
    let release!: () => void
    const currentLock = new Promise<void>(resolve => { release = resolve })
    this.locks.set(key, currentLock)
    await previous
    try {
      const current = this.records.get(key)
      const next = await mutate(current)
      if (next !== undefined) this.records.set(key, next)
      return next ?? current
    } finally {
      release()
      if (this.locks.get(key) === currentLock) this.locks.delete(key)
    }
  }

  override deleteRecord(key: CredentialKey): Promise<void> {
    this.records.delete(key)
    return Promise.resolve()
  }
}

const EMPTY_SEEDS: LoginStateSeeds = {
  sessions: {},
  ownership: {},
  hosts: {},
  settings: {},
}

describe('LoginDatabaseState', () => {
  it('migrates seeded state, persists changes, and reloads the shared records', async () => {
    const provider = new MemoryDatabaseCredentials()
    const seeds: LoginStateSeeds = {
      sessions: { legacyToken: { token: 'legacyToken', user: 'alice' } },
      ownership: { legacySession: 'alice' },
      hosts: { 'example.test': true },
      settings: { 'default-workspace': true },
    }
    const state = await LoginDatabaseState.open(provider, seeds, () => undefined)
    state.set('ownership', 'newSession', 'bob')
    state.delete('hosts', 'example.test')
    state.set('settings', 'sidebar', false)
    await state.flush()

    const reloaded = await LoginDatabaseState.open(provider, EMPTY_SEEDS, () => undefined)
    expect(reloaded.read('sessions')).toEqual(seeds.sessions)
    expect(reloaded.read('ownership')).toEqual({
      legacySession: 'alice',
      newSession: 'bob',
    })
    expect(reloaded.read('hosts')).toEqual({})
    expect(reloaded.read('settings')).toEqual({
      'default-workspace': true,
      sidebar: false,
    })
    await state.close()
    await reloaded.close()
  })

  it('refreshes another node from committed database changes', async () => {
    const provider = new MemoryDatabaseCredentials()
    const first = await LoginDatabaseState.open(provider, EMPTY_SEEDS, () => undefined)
    const second = await LoginDatabaseState.open(provider, EMPTY_SEEDS, () => undefined)
    const dataDir = join(tmpdir(), 'dsh-login-shared-state-test')
    const sessions1 = new SessionStore(3600, join(dataDir, 'sessions.json'))
    const ownership1 = new OwnershipIndex(join(dataDir, 'ownership.json'))
    const hosts1 = new TrustedHosts(join(dataDir, 'hosts.json'))
    const setting1 = new BooleanSetting(join(dataDir, 'setting.json'), true, 'sidebar')
    const sessions2 = new SessionStore(3600)
    const ownership2 = new OwnershipIndex(join(dataDir, 'ownership-node-2.json'))
    const hosts2 = new TrustedHosts(join(dataDir, 'hosts-node-2.json'))
    const setting2 = new BooleanSetting(join(dataDir, 'setting-node-2.json'), true, 'sidebar')
    sessions1.attachSharedState(first)
    ownership1.attachSharedState(first)
    hosts1.attachSharedState(first)
    setting1.attachSharedState(first)
    sessions2.attachSharedState(second)
    ownership2.attachSharedState(second)
    hosts2.attachSharedState(second)
    setting2.attachSharedState(second)

    const session = sessions1.create('alice', false)
    ownership1.record('session-1', 'alice')
    hosts1.add('example.test')
    setting1.set(false)
    await first.flush()
    await new Promise(resolve => setTimeout(resolve, 600))

    expect(sessions2.verify(session.token)).toMatchObject({ user: 'alice' })
    expect(ownership2.lookup('session-1')).toBe('alice')
    expect(hosts2.has('example.test')).toBe(true)
    expect(setting2.get()).toBe(false)
    await first.close()
    await second.close()
  })
})
