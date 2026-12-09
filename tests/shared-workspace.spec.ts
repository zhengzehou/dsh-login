import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { loadSharedWorkspaceRoot } from '../src/shared-workspace.ts'

const previousConfigPath = process.env.DSH_STORAGE_DB_CONFIG_PATH
const directories: string[] = []

afterEach(async () => {
  if (previousConfigPath === undefined) delete process.env.DSH_STORAGE_DB_CONFIG_PATH
  else process.env.DSH_STORAGE_DB_CONFIG_PATH = previousConfigPath
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

describe('shared workspace configuration', () => {
  it('uses the configured shared root from dsh-storage-db', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-login-shared-workspace-'))
    directories.push(directory)
    const root = join(directory, 'shared-workspaces')
    await mkdir(root)
    const configPath = join(directory, '.dsh-storage-db.json')
    await writeFile(configPath, JSON.stringify({
      type: 'sqlite',
      sharedWorkspaceRoot: root,
    }), { mode: 0o600 })
    process.env.DSH_STORAGE_DB_CONFIG_PATH = configPath

    await expect(loadSharedWorkspaceRoot()).resolves.toBe(resolve(root))
  })

  it('leaves the existing DSH_HOME workspace default in control when unset', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-login-shared-workspace-'))
    directories.push(directory)
    process.env.DSH_STORAGE_DB_CONFIG_PATH = join(directory, 'missing-config.json')

    await expect(loadSharedWorkspaceRoot()).resolves.toBeUndefined()
  })

  it('fails safe with a warning for a configured relative shared root (0.3.29)', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-login-shared-workspace-'))
    directories.push(directory)
    const configPath = join(directory, '.dsh-storage-db.json')
    await writeFile(configPath, JSON.stringify({
      type: 'sqlite',
      sharedWorkspaceRoot: 'relative/workspaces',
    }), { mode: 0o600 })
    process.env.DSH_STORAGE_DB_CONFIG_PATH = configPath
    const warnings: string[] = []

    // Permission/config problems must NOT throw — throwing in apply() would
    // take down the whole login plugin (login page + /api), which is exactly
    // the "permission problem" this fail-safe removes.
    await expect(loadSharedWorkspaceRoot(m => warnings.push(m))).resolves.toBeUndefined()
    expect(warnings.join(' ')).toMatch(/absolute server path/)
  })

  it('fails safe with a warning when the shared root is not accessible', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-login-shared-workspace-'))
    directories.push(directory)
    // Point at a path that does not exist → stat() throws ENOENT.
    const missingRoot = join(directory, 'missing-root')
    const configPath = join(directory, '.dsh-storage-db.json')
    await writeFile(configPath, JSON.stringify({
      type: 'sqlite',
      sharedWorkspaceRoot: missingRoot,
    }), { mode: 0o600 })
    process.env.DSH_STORAGE_DB_CONFIG_PATH = configPath
    const warnings: string[] = []

    await expect(loadSharedWorkspaceRoot(m => warnings.push(m))).resolves.toBeUndefined()
    expect(warnings.join(' ')).toMatch(/not accessible/)
  })

  it('fails safe with a warning for invalid JSON config', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-login-shared-workspace-'))
    directories.push(directory)
    const configPath = join(directory, '.dsh-storage-db.json')
    await writeFile(configPath, '{not json', { mode: 0o600 })
    process.env.DSH_STORAGE_DB_CONFIG_PATH = configPath
    const warnings: string[] = []

    await expect(loadSharedWorkspaceRoot(m => warnings.push(m))).resolves.toBeUndefined()
    expect(warnings.join(' ')).toMatch(/invalid JSON/)
  })
})
