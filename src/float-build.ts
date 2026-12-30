// Build only after an explicit click. Treat the installed plugin as immutable:
// take a bounded allowlist snapshot, then build and publish on the cache volume.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { homedir, release } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

export const FLOAT_APP = 'Bot指挥台小窗.app'
export const EXECUTABLE = 'BotCommandCenterFloat'
const WEB = ['index.html', 'styles.css', 'core.mjs', 'membership.mjs', 'desk.mjs', 'desk.css', 'wall.mjs', 'wall.css', 'app.js']
export const FLOAT_SOURCES = ['build.sh', 'swift/Info.plist', 'swift/main.swift', 'swift/WingBridge.swift',
  'swift/DockPresentation.swift', ...WEB.map(f => 'web/' + f)]
// One fixed, user-owned location. A plugin update replaces the bundle in place.
export const FLOAT_HOME = join(homedir(), 'Library/Application Support/OrcaBotCommandCenter')
const LEGACY_CACHE = join(homedir(), 'Library/Caches/backtthefuture.bot-command-center')
const MANIFEST = 'source-hash.json'
export const INSTALL_TOOLS = 'xcode-select --install'
const TOOLCHAIN = `本机缺少 Swift 编译工具，暂时无法构建小窗。请在「终端」运行 ${INSTALL_TOOLS}，装好后点「重试」。右侧栏指挥台可照常使用。`
const SOURCE = '小窗源码缺失或包含不安全的链接，请重新安装完整插件后重试。'
const CACHE = '小窗存放目录不可用，请检查「资源库/Application Support/OrcaBotCommandCenter」的权限后重试。'
const SIGNATURE = '小窗应用、网页资源或签名校验失败，已停止打开。请检查开发工具后重试。'
const COMPILE = `小窗编译失败或超时，请检查磁盘空间，或在「终端」运行 ${INSTALL_TOOLS} 更新工具后重试。右侧栏指挥台可照常使用。`
const BUILD_MS = 180_000
export const FIRST_BUILD = '正在为本机首次构建小窗…'
export const UPDATE_BUILD = '小窗有新版本，正在本机更新…'
const builds = new Map<string, Promise<string>>()

export class FloatBuildError extends Error {
  readonly command?: string
  constructor(message: string, command?: string) {
    super(message)
    this.command = command
  }
}
type Run = (exe: string, args: string[], cwd: string, timeout: number, signal?: AbortSignal) => Promise<string>

export interface FloatBuildOptions {
  pluginRoot?: string
  cacheRoot?: string
  legacyCache?: string
  signal?: AbortSignal
  progress?: (message: string) => void
  run?: Run
  platform?: string
  darwinMajor?: number
}

// Single process group, bounded time and output. No shell command interpolation,
// inherited compiler flags, signing identity or secret-bearing environment.
const runTool: Run = (exe, args, cwd, timeout, signal) => new Promise((resolveRun, reject) => {
  if (signal?.aborted) return reject(new Error('aborted'))
  const child = spawn(exe, args, {
    cwd, detached: true, stdio: ['ignore', 'pipe', 'ignore'],
    env: { HOME: homedir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', TMPDIR: cwd }
  })
  let stdout = ''
  child.stdout?.on('data', chunk => { if (stdout.length < 8192) stdout += chunk.toString().slice(0, 8192) })
  const stop = () => {
    if (!child.pid) return
    try { process.kill(-child.pid, 'SIGKILL') } catch { /* already finished */ }
  }
  const timer = setTimeout(stop, timeout)
  signal?.addEventListener('abort', stop, { once: true })
  child.once('error', reject)
  child.once('close', code => {
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
    if (code === 0 && !signal?.aborted) resolveRun(stdout.trim())
    else reject(new Error('tool unavailable'))
  })
})

async function directory(path: string, create = false) {
  if (create) await mkdir(path, { mode: 0o700 }).catch(e => { if (e.code !== 'EEXIST') throw e })
  const stat = await lstat(path)
  if (!stat.isDirectory() || (create && (stat.uid !== process.getuid?.() || (stat.mode & 0o077)))) throw new FloatBuildError(CACHE)
}

export async function sourceSnapshot(root: string) {
  try {
    const dir = join(root, 'float')
    await Promise.all([dir, join(dir, 'swift'), join(dir, 'web')].map(p => directory(p)))
    const files = new Map<string, Buffer>()
    const hash = createHash('sha256')
    for (const relative of FLOAT_SOURCES) {
      const file = join(dir, relative)
      if (await realpath(file) !== file || !(await lstat(file)).isFile()) throw new Error()
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const stat = await handle.stat()
        if (!stat.isFile() || !stat.size || stat.size > 2 * 1024 * 1024) throw new Error()
        const data = await handle.readFile()
        if (stat.size !== data.length) throw new Error()
        hash.update(relative).update('\0').update(String(data.length)).update('\0').update(data)
        files.set(relative, data)
      } finally { await handle.close() }
    }
    return { files, digest: hash.digest('hex') }
  } catch { throw new FloatBuildError(SOURCE) }
}

// Both the GUI launcher and the private helper use this exact source revision.
// In particular an old ad-hoc copy must not receive --ax-helper as GUI arguments.
export async function verifyCurrentFloatApp(app: string, snapshot: Awaited<ReturnType<typeof sourceSnapshot>>,
  run = runTool, signal?: AbortSignal): Promise<boolean> {
  try {
    const marker = join(app, 'Contents/Resources/FloatSource.sha256')
    const stat = await lstat(marker)
    if (!stat.isFile() || stat.size !== 65 || (await readFile(marker, 'utf8')).trim() !== snapshot.digest) return false
    return verifyFloatApp(app, run, snapshot.files, signal)
  } catch { return false }
}

export function floatInstallTarget(cacheRoot = FLOAT_HOME) {
  const base = resolve(cacheRoot)
  return { base, app: join(base, FLOAT_APP), manifest: join(base, MANIFEST) }
}

// The manifest is a cheap, readable index for people and support. The digest
// signed into the bundle remains the authority, so a stale or edited manifest
// can only cause another build, never the launch of a mismatched app.
export async function installedFloatApp(snapshot: Awaited<ReturnType<typeof sourceSnapshot>>,
  cacheRoot?: string, run = runTool, signal?: AbortSignal): Promise<string | null> {
  const { app, manifest } = floatInstallTarget(cacheRoot)
  try {
    const info = JSON.parse(await readFile(manifest, 'utf8'))
    if (info?.sourceHash !== snapshot.digest || info.arch !== process.arch) return null
  } catch { return null }
  return await verifyCurrentFloatApp(app, snapshot, run, signal) ? app : null
}

export async function currentFloatDigest(pluginRoot = fileURLToPath(new URL('../', import.meta.url))) {
  return sourceSnapshot(await realpath(pluginRoot)).then(s => s.digest, () => null)
}

export async function verifyFloatApp(app: string, run = runTool, files?: Map<string, Buffer>, signal?: AbortSignal) {
  try {
    const cwd = dirname(app)
    const contents = join(app, 'Contents')
    const plist = join(contents, 'Info.plist')
    const binary = join(contents, 'MacOS', EXECUTABLE)
    const root = await realpath(cwd)
    if (!(await lstat(app)).isDirectory()) return false
    for (const file of [binary, plist, ...WEB.map(name => join(contents, 'Resources/web', name))]) {
      const stat = await lstat(file)
      if (!stat.isFile() || !stat.size || await realpath(file) !== root + file.slice(cwd.length)) return false
      if (file !== binary && files) {
        const relative = file === plist ? 'swift/Info.plist' : file.slice(join(contents, 'Resources').length + 1)
        if (!files.get(relative)?.equals(await readFile(file))) return false
      }
    }
    await access(binary, constants.X_OK)
    const info = JSON.parse(await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist], cwd, 4000, signal))
    if (info.CFBundleExecutable !== EXECUTABLE || info.CFBundleIdentifier !== 'com.backtthefuture.bot-command-center-float' ||
      info.CFBundlePackageType !== 'APPL') return false
    await run('/usr/bin/codesign', ['--verify', '--strict', app], cwd, 8000, signal)
    return true
  } catch { return false }
}

async function preflight(run: Run, dir: string, signal?: AbortSignal) {
  try {
    // Unlike the xcrun shim, this never opens Apple's installer by itself.
    await run('/usr/bin/xcode-select', ['-p'], dir, 4000, signal)
    const [swiftc, sdk] = await Promise.all([['--find', 'swiftc'], ['--sdk', 'macosx', '--show-sdk-path']]
      .map(args => run('/usr/bin/xcrun', args, dir, 6000, signal)))
    if (!isAbsolute(swiftc) || !isAbsolute(sdk)) throw new Error()
    await access(swiftc, constants.X_OK)
    await access(join(sdk, 'System/Library/Frameworks/AppKit.framework'), constants.R_OK)
  } catch { throw new FloatBuildError(TOOLCHAIN, INSTALL_TOOLS) }
}

async function withLock(path: string, signal: AbortSignal | undefined, body: () => Promise<string>) {
  const end = Date.now() + BUILD_MS + 50_000
  for (;;) {
    signal?.throwIfAborted()
    try { await mkdir(path, { mode: 0o700 }); break }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || Date.now() >= end) throw new FloatBuildError(CACHE)
      const lock = await lstat(path).catch(() => null)
      if (lock && !lock.isDirectory()) throw new FloatBuildError(CACHE)
      if (lock && Date.now() - lock.mtimeMs > BUILD_MS + 50_000) {
        // Never remove another process's files. The lock directory is always empty.
        await rmdir(path).catch(() => {})
      } else await delay(250, undefined, { signal })
    }
  }
  try { return await body() }
  finally {
    await rmdir(path).catch(() => {})
  }
}

export async function buildFloatApp(options: FloatBuildOptions = {}): Promise<string> {
  const { signal, progress, run = runTool } = options
  if ((options.platform ?? process.platform) !== 'darwin' || (options.darwinMajor ?? Number(release().split('.')[0])) < 22) {
    throw new FloatBuildError('独立小窗需要 macOS 13 或更高版本。')
  }
  signal?.throwIfAborted()
  const root = await realpath(options.pluginRoot ?? fileURLToPath(new URL('../', import.meta.url)))
  const { files, digest } = await sourceSnapshot(root)
  const { base, app, manifest } = floatInstallTarget(options.cacheRoot)
  const id = base + '\0' + digest
  const pending = builds.get(id)
  if (pending) return pending
  const build = (async () => {
    try {
      if (base === root || base.startsWith(root + sep)) throw new FloatBuildError(CACHE)
      const parent = await realpath(dirname(base))
      if (parent === root || parent.startsWith(root + sep)) throw new FloatBuildError(CACHE)
      await directory(base, true)
    } catch { throw new FloatBuildError(CACHE) }
    return withLock(join(base, '.build.lock'), signal, async () => {
      signal?.throwIfAborted()
      const previous = await lstat(app).catch(() => null)
      if (previous && !previous.isDirectory()) throw new FloatBuildError(CACHE)
      // Another Orca window may have finished this exact build while we waited.
      if (previous && await installedFloatApp({ files, digest }, base, run, signal)) return app
      const headline = previous ? UPDATE_BUILD : FIRST_BUILD
      progress?.(headline)
      const stage = await mkdtemp(join(base, '.build-'))
      try {
        await preflight(run, stage, signal)
        const copy = join(stage, 'float')
        await mkdir(copy, { mode: 0o700 })
        for (const name of ['web', 'swift']) await mkdir(join(copy, name), { mode: 0o700 })
        for (const [relative, content] of files) {
          await writeFile(join(copy, relative), content, { mode: 0o600, flag: 'wx' })
        }
        progress?.(headline + ' 编译约需 1–3 分钟，完成后自动打开。')
        await run('/bin/bash', [join(copy, 'build.sh')], stage, BUILD_MS, signal)
          .catch(() => { throw new FloatBuildError(COMPILE, INSTALL_TOOLS) })
        signal?.throwIfAborted()
        progress?.(headline + ' 正在校验签名。')
        const built = join(copy, 'dist', FLOAT_APP)
        await directory(join(copy, 'dist'))
        if (!await verifyCurrentFloatApp(built, { files, digest }, run, signal)) throw new FloatBuildError(SIGNATURE)
        signal?.throwIfAborted()
        // Keep the old bundle until its replacement passes validation, then
        // publish by same-volume rename. A running copy keeps its open files.
        const record = join(stage, MANIFEST)
        await writeFile(record, JSON.stringify({ sourceHash: digest, arch: process.arch,
          files: FLOAT_SOURCES, builtAt: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600 })
        const backup = join(stage, 'previous')
        if (previous) await rename(app, backup)
        try { await rename(built, app) }
        catch {
          if (previous) await rename(backup, app)
          throw new FloatBuildError(CACHE)
        }
        await rename(record, manifest).catch(() => { throw new FloatBuildError(CACHE) })
        // Builds from 1.3.x lived per profile and source hash in Caches. Only
        // our own directory there, and only once its successor is in place.
        const legacy = options.legacyCache ?? (options.cacheRoot ? undefined : LEGACY_CACHE)
        if (legacy) await rm(legacy, { recursive: true, force: true }).catch(() => {})
        return app
      } finally { await rm(stage, { recursive: true, force: true }) }
    })
  })().finally(() => builds.delete(id))
  builds.set(id, build)
  return build
}
