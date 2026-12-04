import { access, lstat, readFile, stat } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

const CONFIG_FILENAME = '.dsh-storage-db.json'

function configPath(): string {
  const configured = process.env.DSH_STORAGE_DB_CONFIG_PATH?.trim()
  if (configured !== undefined && configured !== '') {
    if (!isAbsolute(configured)) {
      throw new Error('dsh-login: DSH_STORAGE_DB_CONFIG_PATH must be an absolute path')
    }
    return resolve(configured)
  }
  const dshHome = process.env.DSH_HOME?.trim()
  return resolve(dshHome || join(homedir(), '.dsh'), CONFIG_FILENAME)
}

/** Read the shared workspace root saved by dsh-storage-db, if configured. */
export async function loadSharedWorkspaceRoot(): Promise<string | undefined> {
  const path = configPath()
  let contents: string
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error(`dsh-login: database storage config is not a regular file: ${path}`)
    }
    if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
      throw new Error(`dsh-login: database storage config permissions are too broad: ${path}`)
    }
    contents = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(contents)
  } catch (error) {
    throw new Error(`dsh-login: database storage config is invalid JSON: ${path}`, { cause: error })
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`dsh-login: database storage config must contain an object: ${path}`)
  }
  const configured = Reflect.get(parsed, 'sharedWorkspaceRoot')
  if (configured === undefined || configured === '') return undefined
  if (typeof configured !== 'string' || configured.trim() === '' || !isAbsolute(configured)) {
    throw new Error('dsh-login: sharedWorkspaceRoot must be an absolute server path')
  }
  const root = resolve(configured.trim())
  const info = await stat(root)
  if (!info.isDirectory()) throw new Error(`dsh-login: shared workspace root is not a directory: ${root}`)
  await access(root, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK)
  return root
}
