import { mkdir, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { LoginDatabaseState, LoginStateValues } from './database-state.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    dshLoginOwnership: OwnershipIndex
  }
}

/** Debounce window for coalescing disk writes (ms). */
const SAVE_DEBOUNCE_MS = 200

/**
 * Sidecar sessionId → username index, one JSON object per data file.
 * In-memory map is authoritative for the running process; the file is a
 * restart survival best-effort. Direct index hits only — lineage resolution
 * lives in api-filter (it needs session summaries).
 */
export class OwnershipIndex {
  private readonly map = new Map<string, string>()
  private saveTimer: ReturnType<typeof setTimeout> | undefined
  private saving: Promise<void> = Promise.resolve()
  private sharedState: LoginDatabaseState | undefined
  private unsubscribeState: (() => void) | undefined

  constructor(private readonly filePath: string) {
    // Fail-closed load: unreadable or corrupt file starts empty — sessions
    // become admin-only until re-attributed, never cross-visible.
    try {
      const raw = readFileSync(filePath, 'utf8')
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (parsed !== null && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string') this.map.set(k, v)
        }
      }
    } catch { /* absent or corrupt: start empty */ }
  }

  record(sessionId: string, username: string): void {
    this.map.set(sessionId, username)
    if (this.sharedState !== undefined) this.sharedState.set('ownership', sessionId, username)
    else this.scheduleSave()
  }

  lookup(sessionId: string): string | undefined {
    return this.map.get(sessionId)
  }

  has(sessionId: string): boolean {
    return this.map.has(sessionId)
  }

  knownUsernames(): Set<string> {
    return new Set(this.map.values())
  }

  /** All recorded [sessionId, username] pairs (snapshot). */
  entries(): Array<[string, string]> {
    return [...this.map.entries()]
  }

  /** Snapshot used to seed shared database state during a backend switch. */
  snapshot(): LoginStateValues {
    return Object.fromEntries(this.map)
  }

  /** Make the shared database authoritative, retaining file state as migration input. */
  attachSharedState(state: LoginDatabaseState): void {
    this.unsubscribeState?.()
    this.sharedState = state
    this.replaceFromState(state.read('ownership'))
    this.unsubscribeState = state.subscribe('ownership', values => this.replaceFromState(values))
  }

  /** Force the pending save; resolves when the file write settled. */
  async flush(): Promise<void> {
    if (this.sharedState !== undefined) return this.sharedState.flush()
    if (this.saveTimer !== undefined) {
      clearTimeout(this.saveTimer)
      this.saveTimer = undefined
    }
    await this.saving
    await this.writeNow()
  }

  private replaceFromState(values: LoginStateValues): void {
    this.map.clear()
    for (const [key, value] of Object.entries(values)) {
      if (typeof value === 'string') this.map.set(key, value)
    }
  }

  private scheduleSave(): void {
    if (this.sharedState !== undefined || this.saveTimer !== undefined) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined
      this.saving = this.writeNow()
    }, SAVE_DEBOUNCE_MS)
  }

  private async writeNow(): Promise<void> {
    try {
      await mkdir(dirname(this.filePath), { recursive: true })
      await writeFile(this.filePath, `${JSON.stringify(Object.fromEntries(this.map))}\n`, 'utf8')
    } catch { /* persistence is best-effort; memory stays authoritative */ }
  }
}
