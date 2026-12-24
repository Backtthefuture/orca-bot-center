import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { posix, win32 as winPath } from 'node:path'

export interface CliContext {
  platform: string
  command?: string
  resourcesPath?: string
  workerEntry?: string
  execPath?: string
  path?: string
  pathExt?: string
}

export interface CliResolveDeps {
  /** Override executable probing (tests run win32 candidate logic on POSIX hosts). */
  isExecutable?: (file: string) => Promise<boolean>
}

function* onPath(command: string, path: string | undefined) {
  // Do not let an empty or relative PATH entry select a file in the working directory.
  for (const dir of (path ?? '/usr/bin:/bin').split(':')) {
    if (posix.isAbsolute(dir)) yield posix.join(dir, command)
  }
}

function* macCandidates(ctx: CliContext, command: string) {
  if (posix.isAbsolute(command)) yield command
  else if (command && !command.includes('/')) yield* onPath(command, ctx.path)

  // The trusted worker is forked separately from agent shells. Normally Electron
  // exposes the outer app's Resources directory even in a nested Helper process.
  if (ctx.resourcesPath && posix.isAbsolute(ctx.resourcesPath)) {
    yield posix.join(ctx.resourcesPath, 'bin', 'orca')
  }
  const entry = ctx.workerEntry?.match(/^(\/.+\.app\/Contents\/Resources)\/app\.asar(?:\.unpacked)?\/out\/main\/plugin-host-entry\.js$/)
  if (entry) yield posix.join(entry[1], 'bin', 'orca')

  // Only accept the host executable's known bundle layouts. Never search parent
  // directories, guess the app name or pick another copy from Downloads.
  const exec = ctx.execPath
  if (exec && posix.isAbsolute(exec)) {
    for (const suffix of [
      '/Contents/MacOS/Orca',
      '/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper',
      '/Contents/Helpers/Orca Agents.app/Contents/MacOS/Orca Agents'
    ]) {
      if (exec.endsWith('.app' + suffix)) {
        yield posix.join(exec.slice(0, -suffix.length), 'Contents', 'Resources', 'bin', 'orca')
        break
      }
    }
  }
  yield* onPath('orca', ctx.path)
}

const DEFAULT_WIN_PATH_EXT = '.EXE;.CMD;.BAT;.COM'

function isWinAbsolute(path: string): boolean {
  // Require a drive-qualified path or a UNC share; reject empty, relative and
  // drive-relative paths (e.g. `orca`, `.\\orca.exe`, `\\orca.exe`).
  return /^[A-Za-z]:[\\/]/.test(path) || /^\\\\[^\\/]+[\\/][^\\/]+/.test(path)
}

function winPathExtensions(pathExt: string | undefined): string[] {
  const configured = (pathExt ?? '').trim()
  const raw = configured || DEFAULT_WIN_PATH_EXT
  const exts = raw.split(';').map((ext) => ext.trim()).filter(Boolean)
  return exts.length > 0 ? exts : DEFAULT_WIN_PATH_EXT.split(';')
}

/**
 * Expand a Windows command token to executable file-name variants.
 * A token that already ends with a known executable extension is kept as-is;
 * otherwise each PATHEXT extension (default `.EXE;.CMD;.BAT;.COM`) is appended.
 */
function winCommandVariants(command: string, pathExt: string | undefined): string[] {
  const cmd = command.trim()
  if (!cmd) return []
  const exts = winPathExtensions(pathExt)
  const lower = cmd.toLowerCase()
  if (exts.some((ext) => lower.endsWith(ext.toLowerCase()))) return [cmd]
  return exts.map((ext) => cmd + ext)
}

/**
 * Pure Windows candidate generator: every candidate is an absolute path, in
 * priority order. No bare command name and no working-directory lookup.
 */
export function winCandidates(ctx: CliContext): string[] {
  const command = ctx.command?.trim() ?? ''
  const out: string[] = []
  const seen = new Set<string>()
  const add = (file: string | undefined | null) => {
    if (!file || !isWinAbsolute(file)) return
    const key = file.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    out.push(file)
  }

  // a) An absolute ORCA_CLI_COMMAND override (PATHEXT-expanded when needed).
  if (command && isWinAbsolute(command)) {
    for (const variant of winCommandVariants(command, ctx.pathExt)) add(variant)
  }

  // b) The running Electron app's resources/bin.
  if (ctx.resourcesPath && isWinAbsolute(ctx.resourcesPath)) {
    add(winPath.join(ctx.resourcesPath, 'bin', 'orca.exe'))
  }

  // c) Derive resources/bin from ...\resources\app.asar(.unpacked)\out\main\plugin-host-entry.js.
  if (ctx.workerEntry) {
    const normalized = ctx.workerEntry.replace(/^"|"$/g, '').replace(/\//g, '\\')
    const entry = normalized.match(/^(.+\\resources)\\app\.asar(?:\.unpacked)?\\out\\main\\plugin-host-entry\.js$/i)
    if (entry && isWinAbsolute(entry[1])) add(winPath.join(entry[1], 'bin', 'orca.exe'))
  }

  // d) dirname(execPath)\resources\bin\orca.exe (Electron host executable layout).
  if (ctx.execPath && isWinAbsolute(ctx.execPath)) {
    add(winPath.join(winPath.dirname(ctx.execPath), 'resources', 'bin', 'orca.exe'))
  }

  // e) Absolute directories in PATH only. Empty, relative and current-directory
  // entries are skipped so a Renamed/GUI executable in the working directory can
  // never shadow the CLI.
  const searchName = command && isWinAbsolute(command) ? 'orca' : command || 'orca'
  const simpleCommand = searchName && !searchName.includes('\\') && !searchName.includes('/')
  if (simpleCommand) {
    const variants = winCommandVariants(searchName, ctx.pathExt)
    for (const rawDir of (ctx.path ?? '').split(winPath.delimiter)) {
      const dir = rawDir.trim().replace(/^"(.*)"$/, '$1')
      if (!dir || !isWinAbsolute(dir)) continue
      for (const variant of variants) add(winPath.join(dir, variant))
    }
  }

  return out
}

async function defaultIsExecutable(file: string): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) return false
    await access(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export async function resolveOrcaCli(
  ctx: CliContext = {
    platform: process.platform,
    command: process.env.ORCA_CLI_COMMAND,
    resourcesPath: (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
    workerEntry: process.argv[1],
    execPath: process.execPath,
    path: process.env.PATH,
    pathExt: process.env.PATHEXT
  },
  deps: CliResolveDeps = {}
): Promise<string> {
  const command = ctx.command?.trim() ?? ''
  const isExecutable = deps.isExecutable ?? defaultIsExecutable

  if (ctx.platform === 'win32') {
    for (const file of winCandidates(ctx)) {
      if (await isExecutable(file)) return file
    }
    throw Object.assign(new Error('Orca CLI unavailable'), { code: 'ENOENT' })
  }

  if (ctx.platform !== 'darwin') return command || 'orca'

  const seen = new Set<string>()
  for (const file of macCandidates(ctx, command)) {
    if (seen.has(file)) continue
    seen.add(file)
    if (await isExecutable(file)) return file
  }
  throw Object.assign(new Error('Orca CLI unavailable'), { code: 'ENOENT' })
}

export function isCliUnavailable(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'ENOEXEC' || code === 'EPERM'
}
