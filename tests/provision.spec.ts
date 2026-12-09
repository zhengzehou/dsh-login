import { describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { chmod, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DefaultWorkspaceProvisioner, sandboxSegment, type ProvisionSessionCreateApi, type WorkspaceRegistryLike } from '../src/provision.ts'
import { OwnershipIndex } from '../src/ownership.ts'

function testRoot(): string {
  return join(mkdtempSync(join(tmpdir(), 'dsh-login-provision-')), 'ws')
}

function fakeRegistry(): {
  registry: WorkspaceRegistryLike
  created: Array<{ id: string; path: string }>
  byId: Map<string, { id: string; path: string }>
} {
  const created: Array<{ id: string; path: string }> = []
  const byId = new Map<string, { id: string; path: string }>()
  return {
    created,
    byId,
    registry: {
      create: async (path: string) => {
        // 与真实 registry 一致：同一规范路径复用已有注册。
        const existing = [...byId.values()].find(row => row.path === path)
        if (existing !== undefined) return existing
        const w = { id: `ws-${created.length + 1}`, path }
        created.push(w)
        byId.set(w.id, w)
        return w
      },
      get: (id: string) => byId.get(id),
      list: () => [...byId.values()],
    },
  }
}

function fakeApi(): { api: ProvisionSessionCreateApi; attachRequests: Array<Record<string, unknown>> } {
  const attachRequests: Array<Record<string, unknown>> = []
  return {
    attachRequests,
    // The minimal session.create adapter the host-session-access shim builds.
    api: {
      sessions: {
        create: async (r: { payload?: Record<string, unknown> }) => {
          attachRequests.push(r?.payload ?? {})
          return { rpcId: r?.rpcId, result: { ok: true, value: { sessionId: 'prov-s1' } } }
        },
      },
    },
  }
}

const alice = { username: 'alice', isAdmin: false }
const admin = { username: 'root', isAdmin: true }

describe('sandboxSegment', () => {
  it('flattens separators, dot-dot and leading dots to safe segments', () => {
    expect(sandboxSegment('alice')).toBe('alice')
    expect(sandboxSegment('a/b')).toBe('a_b')
    expect(sandboxSegment('..')).toBe('user')
    expect(sandboxSegment('../../etc')).toBe('etc')
    expect(sandboxSegment('.hidden')).toBe('hidden')
    expect(sandboxSegment('a b@c!')).toBe('a_b_c')
  })
})

describe('DefaultWorkspaceProvisioner', () => {
  it('creates the sandbox dir + workspace and attaches+owns an on-workspace session', async () => {
    const root = testRoot()
    const { registry, created } = fakeRegistry()
    const { api, attachRequests } = fakeApi()
    const ownership = new OwnershipIndex(join(root, 'ownership.json'))
    const p = new DefaultWorkspaceProvisioner({ workspaceRoot: root, getApi: () => api, ownership, workspaceRegistry: registry })

    await p.ensure(alice)

    expect(created).toHaveLength(1)
    const dir = join(root, 'alice')
    expect(created[0]!.path).toBe(dir)
    // The seeded session attaches via workspaceId (the grouping path), not cwd.
    expect(attachRequests).toEqual([{ workspaceId: 'ws-1' }])
    // Ownership attributed to the returned session.
    expect(ownership.lookup('prov-s1')).toBe('alice')
  })

  it('is idempotent: a second ensure does not double-provision', async () => {
    const root = testRoot()
    const { registry, created } = fakeRegistry()
    const { api, attachRequests } = fakeApi()
    const ownership = new OwnershipIndex(join(root, 'ownership.json'))
    const p = new DefaultWorkspaceProvisioner({ workspaceRoot: root, getApi: () => api, ownership, workspaceRegistry: registry })

    await p.ensure(alice)
    await p.ensure(alice)

    expect(created).toHaveLength(1)
    expect(attachRequests).toHaveLength(1)
  })

  it('skips admin users entirely', async () => {
    const root = testRoot()
    const { registry, created } = fakeRegistry()
    const { api, attachRequests } = fakeApi()
    const ownership = new OwnershipIndex(join(root, 'ownership.json'))
    const p = new DefaultWorkspaceProvisioner({ workspaceRoot: root, getApi: () => api, ownership, workspaceRegistry: registry })

    await p.ensure(admin)
    await p.ensure(alice)

    expect(created).toHaveLength(1)
    expect(attachRequests).toHaveLength(1)
  })

  it('is a no-op when neither workspaceRegistry nor getRegistry yields a registry', async () => {
    const root = testRoot()
    const { api, attachRequests } = fakeApi()
    const ownership = new OwnershipIndex(join(root, 'ownership.json'))
    const p = new DefaultWorkspaceProvisioner({ workspaceRoot: root, getApi: () => api, ownership })

    await p.ensure(alice)
    expect(attachRequests).toHaveLength(0)
  })

  it('resolves the registry lazily via getRegistry and defers while it is unavailable', async () => {
    const root = testRoot()
    const { registry, created } = fakeRegistry()
    const { api, attachRequests } = fakeApi()
    const ownership = new OwnershipIndex(join(root, 'ownership.json'))
    let lazy: WorkspaceRegistryLike | undefined
    const p = new DefaultWorkspaceProvisioner({ workspaceRoot: root, getApi: () => api, ownership, getRegistry: () => lazy })

    // Host rows settle lazily: the first request defers without arming done.
    await p.ensure(alice)
    expect(created).toHaveLength(0)
    expect(attachRequests).toHaveLength(0)

    // Registry appears; the same user is provisioned on the next request.
    lazy = registry
    await p.ensure(alice)
    expect(created).toHaveLength(1)
    expect(attachRequests).toHaveLength(1)
  })

  it('swallows provisioning errors so the triggering request survives, and retries', async () => {
    const root = testRoot()
    const { api } = fakeApi()
    const ownership = new OwnershipIndex(join(root, 'ownership.json'))
    const fail = vi.fn().mockRejectedValueOnce(new Error('boom'))
    const registry = { create: fail as unknown as WorkspaceRegistryLike['create'] }
    const p = new DefaultWorkspaceProvisioner({ workspaceRoot: root, getApi: () => api, ownership, workspaceRegistry: registry })

    await p.ensure(alice)
    expect(fail).toHaveBeenCalledTimes(1)
    // On failure the user is re-armed: a retry attempts again.
    await p.ensure(alice)
    expect(fail).toHaveBeenCalledTimes(2)
  })

  it('retries only the failed session-seed half without re-registering the workspace', async () => {
    const root = testRoot()
    const { registry, created } = fakeRegistry()
    const ownership = new OwnershipIndex(join(root, 'ownership.json'))
    const attachRequests: Array<Record<string, unknown>> = []
    let failFirst = true
    const api: ProvisionSessionCreateApi = {
      sessions: {
        create: async (r: { payload?: Record<string, unknown> }) => {
          attachRequests.push(r?.payload ?? {})
          if (failFirst) {
            failFirst = false
            throw new Error('session seed failed')
          }
          return { result: { ok: true, value: { sessionId: 'prov-s1' } } }
        },
      },
    }
    const p = new DefaultWorkspaceProvisioner({ workspaceRoot: root, getApi: () => api, ownership, workspaceRegistry: registry })

    await p.ensure(alice)
    // The workspace half succeeded; the session seed threw (getApi re-resolved
    // and its adapter threw) — the user stays un-provisioned.
    expect(created).toHaveLength(1)
    expect(ownership.lookup('prov-s1')).toBeUndefined()

    await p.ensure(alice)
    // Retry: the remembered workspace id is reused (no second registry.create),
    // only the session is seeded again, and ownership lands.
    expect(created).toHaveLength(1)
    expect(attachRequests).toEqual([{ workspaceId: 'ws-1' }, { workspaceId: 'ws-1' }])
    expect(ownership.lookup('prov-s1')).toBe('alice')
  })

  it('keeps retrying when session.create returns an unusable shape', async () => {
    const root = testRoot()
    const { registry, created } = fakeRegistry()
    const ownership = new OwnershipIndex(join(root, 'ownership.json'))
    const attachRequests: Array<Record<string, unknown>> = []
    let ok = false
    const api: ProvisionSessionCreateApi = {
      sessions: {
        create: async (r: { payload?: Record<string, unknown> }) => {
          attachRequests.push(r?.payload ?? {})
          return ok ? { result: { ok: true, value: { sessionId: 'prov-s1' } } } : { result: { ok: true, value: {} } }
        },
      },
    }
    const p = new DefaultWorkspaceProvisioner({ workspaceRoot: root, getApi: () => api, ownership, workspaceRegistry: registry })

    await p.ensure(alice)
    expect(created).toHaveLength(1)
    expect(ownership.lookup('prov-s1')).toBeUndefined()

    ok = true
    await p.ensure(alice)
    expect(ownership.lookup('prov-s1')).toBe('alice')
    // Both attempts attached to the SAME workspace id — no duplicate workspace.
    expect(attachRequests.every((r) => r.workspaceId === 'ws-1')).toBe(true)
    expect(created).toHaveLength(1)
  })

  it('skips provisioning while the live toggle is off, then provisions after re-enabling', async () => {
    const root = testRoot()
    const { registry, created } = fakeRegistry()
    const { api, attachRequests } = fakeApi()
    const ownership = new OwnershipIndex(join(root, 'ownership.json'))
    let enabled = false
    const p = new DefaultWorkspaceProvisioner({ workspaceRoot: root, getApi: () => api, ownership, workspaceRegistry: registry, enabled: () => enabled })

    await p.ensure(alice)
    expect(created).toHaveLength(0)
    expect(attachRequests).toHaveLength(0)

    // Re-enable: the same user is now provisioned (once).
    enabled = true
    await p.ensure(alice)
    expect(created).toHaveLength(1)
    expect(attachRequests).toHaveLength(1)

    // Stayed on: not double-provisioned.
    await p.ensure(alice)
    expect(created).toHaveLength(1)
  })

  it('recreates the sandbox and reseeds the session when the workspace directory was removed', async () => {
    const root = testRoot()
    const { registry, created, byId } = fakeRegistry()
    const { api, attachRequests } = fakeApi()
    const ownership = new OwnershipIndex(join(root, 'ownership.json'))
    const p = new DefaultWorkspaceProvisioner({ workspaceRoot: root, getApi: () => api, ownership, workspaceRegistry: registry })

    await p.ensureOnRefresh(alice)
    expect(created).toHaveLength(1)

    // 模拟用户/管理员把该用户的工作区目录删掉，但进程内的 done 缓存仍在。
    rmSync(join(root, 'alice'), { recursive: true, force: true })
    await p.ensureOnRefresh(alice)

    // 目录被重建；registry 按规范路径复用原注册，不会留下重复工作区。
    expect(existsSync(join(root, 'alice'))).toBe(true)
    expect(created).toHaveLength(1)
    expect(byId.size).toBe(1)
    expect(attachRequests).toHaveLength(2)
    expect(ownership.lookup('prov-s1')).toBe('alice')
  })

  it('re-registers the workspace on refresh when its registry entry was deleted but the directory remains', async () => {
    const root = testRoot()
    const { registry, created, byId } = fakeRegistry()
    const { api, attachRequests } = fakeApi()
    const ownership = new OwnershipIndex(join(root, 'ownership.json'))
    const p = new DefaultWorkspaceProvisioner({ workspaceRoot: root, getApi: () => api, ownership, workspaceRegistry: registry })

    await p.ensureOnRefresh(alice)
    expect(byId.size).toBe(1)
    expect(byId.has('ws-1')).toBe(true)

    // DSH 的 workspace.delete 只删注册、保留目录；刷新时也应复位。
    byId.clear()
    await p.ensureOnRefresh(alice)

    expect(created).toHaveLength(2)
    expect(byId.size).toBe(1)
    expect(byId.has('ws-2')).toBe(true)
    expect(attachRequests).toHaveLength(2)
  })

  it('creates the per-user sandbox as a private (0700) directory on POSIX', async () => {
    if (process.platform === 'win32') return // Windows has no POSIX mode bits.
    const root = testRoot()
    const { registry } = fakeRegistry()
    const { api } = fakeApi()
    const ownership = new OwnershipIndex(join(root, 'ownership.json'))
    const p = new DefaultWorkspaceProvisioner({ workspaceRoot: root, getApi: () => api, ownership, workspaceRegistry: registry })

    await p.ensure(alice)

    const mode = statSync(join(root, 'alice')).mode & 0o777
    expect(mode).toBe(0o700)
  })

  it('repairs a pre-existing unwritable sandbox directory on POSIX', async () => {
    if (process.platform === 'win32') return // chmod(W_OK) semantics differ on Windows.
    const root = testRoot()
    const dir = join(root, 'alice')
    await mkdir(dir, { recursive: true })
    await chmod(dir, 0o500) // read+execute, no write.
    const { registry, created } = fakeRegistry()
    const { api } = fakeApi()
    const ownership = new OwnershipIndex(join(root, 'ownership.json'))
    const p = new DefaultWorkspaceProvisioner({ workspaceRoot: root, getApi: () => api, ownership, workspaceRegistry: registry })

    await p.ensure(alice)

    // 权限被修正，工作区照常注册——不会被 chmod 卡住而永久跳过该用户。
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(created).toHaveLength(1)
  })

  it('does not re-provision admins on refresh', async () => {
    const root = testRoot()
    const { registry, created } = fakeRegistry()
    const { api, attachRequests } = fakeApi()
    const ownership = new OwnershipIndex(join(root, 'ownership.json'))
    const p = new DefaultWorkspaceProvisioner({ workspaceRoot: root, getApi: () => api, ownership, workspaceRegistry: registry })

    await p.ensureOnRefresh(admin)
    expect(created).toHaveLength(0)
    expect(attachRequests).toHaveLength(0)
  })
})
