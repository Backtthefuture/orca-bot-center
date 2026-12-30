import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { posix } from 'node:path'

interface CliContext {
  platform: string
  command?: string
  resourcesPath?: string
  workerEntry?: string
  execPath?: string
  path?: string
}

function* onPath(command: string, path: string | undefined) {
  // Do not let an empty or relative PATH entry select a file in the working directory.
  for (const dir of (path ?? '/usr/bin:/bin').split(':')) {
    if (posix.isAbsolute(dir)) yield posix.join(dir, command)
  }
}

/** Resolve the current app only. A PATH lookup or CLI override must never select executable modules. */
export function currentOrcaResources(ctx: CliContext = {
  platform: process.platform,
  resourcesPath: (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
  workerEntry: process.argv[1],
  execPath: process.execPath
}): string | null {
  if (ctx.platform !== 'darwin') return null
  const entry = ctx.workerEntry?.match(/^(\/.+\.app\/Contents\/Resources)\/app\.asar(?:\.unpacked)?\/out\/main\/plugin-host-entry\.js$/)
  if (entry) return entry[1]
  // Orca 1.4.324 runs plugin workers in its bundled Bun runtime. That host is
  // not an Electron helper, has no resourcesPath and no script path in argv.
  const bun = ctx.execPath?.match(/^(\/.+\.app\/Contents\/Resources)\/runtime\/bun-aot\/orca-runtime$/)
  if (bun) return bun[1]
  const executable = ctx.execPath?.match(/^(\/.+?\.app\/Contents)\/(?:(?:Frameworks|Helpers)\/[^/]+\.app\/Contents\/)?MacOS\/[^/]+$/)
  if (executable) return posix.join(executable[1], 'Resources')
  return ctx.resourcesPath?.match(/^(\/.+\.app\/Contents\/Resources)\/?$/)?.[1] ?? null
}

function* macCandidates(ctx: CliContext, command: string) {
  if (posix.isAbsolute(command)) yield command
  else if (command && !command.includes('/')) yield* onPath(command, ctx.path)

  // Use the same bundle discovery in the main app and in nested helpers.
  const resources = currentOrcaResources(ctx)
  if (resources) yield posix.join(resources, 'bin', 'orca')
  yield* onPath('orca', ctx.path)
}

export async function resolveOrcaCli(ctx: CliContext = {
  platform: process.platform,
  command: process.env.ORCA_CLI_COMMAND,
  resourcesPath: (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
  workerEntry: process.argv[1],
  execPath: process.execPath,
  path: process.env.PATH
}): Promise<string> {
  const command = ctx.command?.trim() ?? ''
  if (ctx.platform !== 'darwin') return command || 'orca'

  const seen = new Set<string>()
  for (const file of macCandidates(ctx, command)) {
    if (seen.has(file)) continue
    seen.add(file)
    try {
      if (!(await stat(file)).isFile()) continue
      await access(file, constants.X_OK)
      return file
    } catch {
      // A moved app or a stale shortcut must not hide a usable host CLI.
    }
  }
  throw Object.assign(new Error('Orca CLI unavailable'), { code: 'ENOENT' })
}

export function isCliUnavailable(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'ENOEXEC' || code === 'EPERM'
}
