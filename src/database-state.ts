import {
  credentialKey,
  type CredentialKey,
  type CredentialProvider,
  type CredentialRecord,
} from '@deepseek-ai/dsh-credentials'

export type LoginStateBucket = 'sessions' | 'ownership' | 'hosts' | 'settings'

export type LoginStateValues = Record<string, unknown>

export type LoginStateSeeds = Record<LoginStateBucket, LoginStateValues>

const BUCKETS: readonly LoginStateBucket[] = ['sessions', 'ownership', 'hosts', 'settings']
const POLL_INTERVAL_MS = 500
const STATE_VERSION = 1

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function copyValues(value: Record<string, unknown>): LoginStateValues {
  return Object.fromEntries(Object.entries(value))
}

function decodeValues(record: CredentialRecord | undefined, bucket: LoginStateBucket): LoginStateValues {
  if (record === undefined || record.kind !== 'grant' || !isObject(record.payload)) {
    throw new Error(`dsh-login: invalid database state record for "${bucket}"`)
  }
  if (record.payload.version !== STATE_VERSION || !isObject(record.payload.values)) {
    throw new Error(`dsh-login: unsupported database state record for "${bucket}"`)
  }
  return copyValues(record.payload.values)
}

function stateKey(bucket: LoginStateBucket): CredentialKey {
  return credentialKey('dsh-login', `shared-state-${bucket}`)
}

function stateRecord(values: LoginStateValues): CredentialRecord {
  return { kind: 'grant', payload: { version: STATE_VERSION, values: copyValues(values) } }
}

/**
 * Shared dsh-login state stored as credential grant records. Each bucket is
 * updated under the provider's cross-process modifyRecord lock.
 */
export class LoginDatabaseState {
  private readonly snapshots = new Map<LoginStateBucket, LoginStateValues>()
  private readonly listeners = new Map<LoginStateBucket, Set<(values: LoginStateValues) => void>>()
  private readonly pending = new Map<LoginStateBucket, Set<Promise<void>>>()
  private readonly lastErrors = new Set<unknown>()
  private pollTimer: ReturnType<typeof setInterval> | undefined
  private closed = false
  private refreshing = false

  private constructor(
    private readonly provider: CredentialProvider,
    private readonly onError: (message: string, error: unknown) => void,
  ) {}

  static async open(
    provider: CredentialProvider,
    seeds: LoginStateSeeds,
    onError: (message: string, error: unknown) => void,
  ): Promise<LoginDatabaseState> {
    const state = new LoginDatabaseState(provider, onError)
    for (const bucket of BUCKETS) {
      const key = stateKey(bucket)
      const record = await provider.modifyRecord(key, async current => {
        if (current === undefined) return stateRecord(seeds[bucket])
        if (bucket !== 'settings') return undefined

        const values = decodeValues(current, bucket)
        const missingSettings = Object.fromEntries(
          Object.entries(seeds.settings).filter(([setting]) => !(setting in values)),
        )
        return Object.keys(missingSettings).length === 0
          ? undefined
          : stateRecord({ ...values, ...missingSettings })
      })
      state.snapshots.set(bucket, decodeValues(record, bucket))
    }
    state.pollTimer = setInterval(() => {
      void state.refresh()
    }, POLL_INTERVAL_MS)
    state.pollTimer.unref?.()
    return state
  }

  read(bucket: LoginStateBucket): LoginStateValues {
    return copyValues(this.snapshots.get(bucket) ?? {})
  }

  subscribe(bucket: LoginStateBucket, listener: (values: LoginStateValues) => void): () => void {
    let listeners = this.listeners.get(bucket)
    if (listeners === undefined) {
      listeners = new Set()
      this.listeners.set(bucket, listeners)
    }
    listeners.add(listener)
    return () => listeners!.delete(listener)
  }

  set(bucket: LoginStateBucket, key: string, value: unknown): void {
    this.mutate(bucket, values => {
      Object.defineProperty(values, key, {
        configurable: true,
        enumerable: true,
        value,
        writable: true,
      })
    })
  }

  delete(bucket: LoginStateBucket, key: string): void {
    this.mutate(bucket, values => {
      delete values[key]
    })
  }

  removeWhere(bucket: LoginStateBucket, predicate: (value: unknown) => boolean): void {
    this.mutate(bucket, values => {
      for (const [key, value] of Object.entries(values)) {
        if (predicate(value)) delete values[key]
      }
    })
  }

  async flush(): Promise<void> {
    const results = await Promise.allSettled([...this.pending.values()].flatMap(operations => [...operations]))
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failures.length > 0) {
      throw new AggregateError(failures.map(result => result.reason), 'dsh-login: database state writes failed')
    }
    if (this.lastErrors.size > 0) {
      const error = this.lastErrors.values().next().value
      this.lastErrors.clear()
      throw new Error('dsh-login: database state persistence failed', { cause: error })
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.pollTimer !== undefined) clearInterval(this.pollTimer)
    try {
      await this.flush()
    } finally {
      this.listeners.clear()
    }
  }

  private mutate(bucket: LoginStateBucket, change: (values: LoginStateValues) => void): void {
    const key = stateKey(bucket)
    const operation = this.provider.modifyRecord(key, async current => {
      const values = current === undefined
        ? this.read(bucket)
        : decodeValues(current, bucket)
      change(values)
      return stateRecord(values)
    }).then(record => {
      this.commit(bucket, decodeValues(record, bucket))
    })
    let operations = this.pending.get(bucket)
    if (operations === undefined) {
      operations = new Set()
      this.pending.set(bucket, operations)
    }
    operations.add(operation)
    void operation.catch(error => {
      this.lastErrors.add(error)
      this.commit(bucket, {})
      this.onError(`dsh-login: failed to persist database state "${bucket}"`, error)
    }).finally(() => {
      operations!.delete(operation)
      if (operations!.size === 0) this.pending.delete(bucket)
    }).catch(() => undefined)
  }

  private async refresh(): Promise<void> {
    if (this.closed || this.refreshing) return
    this.refreshing = true
    try {
      for (const bucket of BUCKETS) {
        if (this.closed) break
        if (this.pending.get(bucket)?.size) continue
        try {
          const record = await this.provider.readRecord(stateKey(bucket))
          if (this.closed) return
          this.commit(bucket, decodeValues(record, bucket))
        } catch (error) {
          if (this.closed) return
          this.commit(bucket, {})
          this.onError(`dsh-login: failed to refresh database state "${bucket}"`, error)
        }
      }
    } finally {
      this.refreshing = false
    }
  }

  private commit(bucket: LoginStateBucket, values: LoginStateValues): void {
    const previous = this.snapshots.get(bucket)
    const next = copyValues(values)
    if (previous !== undefined && JSON.stringify(previous) === JSON.stringify(next)) return
    this.snapshots.set(bucket, next)
    for (const listener of this.listeners.get(bucket) ?? []) listener(copyValues(next))
  }
}
