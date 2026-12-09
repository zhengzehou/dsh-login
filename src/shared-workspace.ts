import { access, lstat, readFile, stat } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

const CONFIG_FILENAME = '.dsh-storage-db.json'

/** 默认告警出口；调用方可注入优雅降级的日志（如 ctx.logger.warn）。 */
type Warn = (message: string) => void
const consoleWarn: Warn = (message) => console.warn(message)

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

/**
 * Read the shared workspace root saved by dsh-storage-db, if configured.
 *
 * fail-safe（0.3.29）：任何配置或权限异常都只告警并返回 undefined，让调用方
 * 回退到 `<DSH_HOME>/workspaces`。共享根只是"锦上添花"——配置损坏、目录不可写、
 * 权限位过宽都不应该把整个 dsh-login 插件在 apply() 阶段打挂（那会让登录页和
 * /api 全部不可用，正是此前"权限问题"导致控制台报错的根因）。配置读好后，
 * 真正的"能否使用"由 provision.ts 的 ensureWritableDirectory 逐用户兜底。
 */
export async function loadSharedWorkspaceRoot(warn: Warn = consoleWarn): Promise<string | undefined> {
  let path: string
  try {
    path = configPath()
  } catch (error) {
    warn(`dsh-login: cannot resolve database storage config path: ${messageOf(error)}; using the local workspace default`)
    return undefined
  }

  let contents: string
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink()) {
      warn(`dsh-login: database storage config is not a regular file: ${path}; using the local workspace default`)
      return undefined
    }
    if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
      warn(`dsh-login: database storage config permissions are too broad: ${path}; using the local workspace default`)
      return undefined
    }
    contents = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    warn(`dsh-login: cannot read database storage config ${path}: ${messageOf(error)}; using the local workspace default`)
    return undefined
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(contents)
  } catch (error) {
    warn(`dsh-login: database storage config is invalid JSON: ${path}; using the local workspace default`)
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    warn(`dsh-login: database storage config must contain an object: ${path}; using the local workspace default`)
    return undefined
  }
  const configured = Reflect.get(parsed, 'sharedWorkspaceRoot')
  if (configured === undefined || configured === '') return undefined
  if (typeof configured !== 'string' || configured.trim() === '' || !isAbsolute(configured)) {
    warn('dsh-login: sharedWorkspaceRoot must be an absolute server path; using the local workspace default')
    return undefined
  }
  const root = resolve(configured.trim())
  try {
    const info = await stat(root)
    if (!info.isDirectory()) {
      warn(`dsh-login: shared workspace root is not a directory: ${root}; using the local workspace default`)
      return undefined
    }
    await access(root, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK)
  } catch (error) {
    warn(`dsh-login: shared workspace root is not accessible: ${root}: ${messageOf(error)}; using the local workspace default`)
    return undefined
  }
  return root
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
