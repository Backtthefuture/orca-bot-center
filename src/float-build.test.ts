import { createHash } from 'node:crypto'
import { access, chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import { buildFloatApp, FIRST_BUILD, FLOAT_APP, FLOAT_HOME, FLOAT_SOURCES, FloatBuildError, type FloatBuildOptions, installedFloatApp,
  INSTALL_TOOLS, sourceSnapshot, UPDATE_BUILD, verifyFloatApp, verifyCurrentFloatApp } from './float-build'

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'bcc hash 安装 '))
  const pluginRoot = join(dir, 'plugins', 'publisher.id', '0123456789abcdef')
  const cacheRoot = join(dir, 'OrcaBotCommandCenter')
  const legacyCache = join(dir, 'legacy')
  await mkdir(join(legacyCache, 'old-profile'), { recursive: true })
  const sourceRoot = fileURLToPath(new URL('../float/', import.meta.url))
  const sdk = join(dir, 'Fake SDK')
  await mkdir(join(sdk, 'System/Library/Frameworks/AppKit.framework'), { recursive: true })
  for (const file of FLOAT_SOURCES) {
    const dest = join(pluginRoot, 'float', file)
    await mkdir(dirname(dest), { recursive: true })
    await copyFile(join(sourceRoot, file), dest)
  }
  await writeFile(join(pluginRoot, 'float/ignored'), 'never copy')
  await chmod(join(pluginRoot, 'float/build.sh'), 0o600)
  const calls: string[] = []
  const run: NonNullable<FloatBuildOptions['run']> = async (exe, args, cwd) => {
    calls.push(exe)
    assert.ok(!cwd.startsWith(pluginRoot))
    if (exe === '/usr/bin/xcode-select') return '/Fake/Developer'
    if (exe === '/usr/bin/xcrun') return args.includes('swiftc') ? '/bin/sh' : sdk
    if (exe === '/usr/bin/plutil') return JSON.stringify({
      CFBundleExecutable: 'BotCommandCenterFloat', CFBundlePackageType: 'APPL',
      CFBundleIdentifier: 'com.backtthefuture.bot-command-center-float'
    })
    if (exe === '/usr/bin/codesign') {
      assert.deepEqual(args.slice(0, 2), ['--verify', '--strict'])
      return ''
    }
    assert.equal(exe, '/bin/bash')
    assert.equal(args[0], join(cwd, 'float/build.sh'))
    assert.deepEqual((await readdir(join(cwd, 'float'))).sort(), ['build.sh', 'swift', 'web'])
    const contents = join(cwd, 'float/dist', FLOAT_APP, 'Contents')
    await mkdir(join(contents, 'MacOS'), { recursive: true })
    await writeFile(join(contents, 'MacOS/BotCommandCenterFloat'), 'compiled', { mode: 0o700 })
    await mkdir(join(contents, 'Resources/web'), { recursive: true })
    const hash = createHash('sha256')
    for (const source of FLOAT_SOURCES) {
      const data = await readFile(join(cwd, 'float', source))
      hash.update(source).update('\0').update(String(data.length)).update('\0').update(data)
      if (source.startsWith('web/')) await copyFile(join(cwd, 'float', source), join(contents, 'Resources', source))
    }
    await writeFile(join(contents, 'Resources/FloatSource.sha256'), hash.digest('hex') + '\n')
    await copyFile(join(cwd, 'float/swift/Info.plist'), join(contents, 'Info.plist'))
    return ''
  }
  const options = { pluginRoot, cacheRoot, legacyCache, run, platform: 'darwin', darwinMajor: 22 }
  const hashTree = async () => {
    const hash = createHash('sha256')
    for (const relative of (await readdir(pluginRoot, { recursive: true })).sort()) {
      hash.update(relative)
      const path = join(pluginRoot, relative)
      if ((await stat(path)).isFile()) hash.update(await readFile(path))
    }
    return hash.digest('hex')
  }
  return { dir, calls, options, hashTree, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

test('first click builds only the whitelist outside the hash tree, coalesces, reuses, repairs, upgrades in place and clears the old cache', async () => {
  const { calls, options, hashTree, cleanup } = await fixture()
  try {
    const before = await hashTree()
    const messages: string[] = []
    const progress = (message: string) => { messages.push(message) }
    const apps = await Promise.all([buildFloatApp({ ...options, progress }), buildFloatApp({ ...options, progress })])
    assert.equal(apps[0], apps[1])
    assert.equal(apps[0], join(options.cacheRoot, 'Bot指挥台小窗.app'))
    assert.ok(messages.length >= 3 && messages.every(m => m.startsWith(FIRST_BUILD)))
    await assert.rejects(access(options.legacyCache))
    assert.equal((await stat(options.cacheRoot)).mode & 0o777, 0o700)
    assert.equal(await buildFloatApp(options), apps[0])
    const count = () => calls.filter(c => c === '/bin/bash').length
    assert.equal(count(), 1)
    const original = await sourceSnapshot(await realpath(options.pluginRoot))
    const manifest = join(options.cacheRoot, 'source-hash.json')
    const record = JSON.parse(await readFile(manifest, 'utf8'))
    assert.equal(record.sourceHash, original.digest)
    assert.deepEqual(record.files, FLOAT_SOURCES)
    assert.ok(await verifyCurrentFloatApp(apps[0], original, options.run))
    assert.equal(await installedFloatApp(original, options.cacheRoot, options.run), apps[0])
    assert.ok(!await verifyCurrentFloatApp(apps[0], { ...original, digest: 'a'.repeat(64) }, options.run))
    const damaged = join(apps[0], 'Contents/Resources/web/app.js')
    await writeFile(damaged, 'damaged')
    const rejectSign: typeof options.run = async (...args) => {
      if (args[0] === '/usr/bin/codesign') throw Error('signing error')
      return options.run(...args)
    }
    await assert.rejects(buildFloatApp({ ...options, run: rejectSign }), /签名/)
    assert.equal(await readFile(damaged, 'utf8'), 'damaged')
    assert.equal(await buildFloatApp(options), apps[0])
    assert.equal(count(), 3)
    assert.equal(await hashTree(), before)
    // A lost or foreign manifest costs one build and never launches a mismatch.
    await writeFile(manifest, JSON.stringify({ sourceHash: 'b'.repeat(64) }))
    assert.equal(await installedFloatApp(original, options.cacheRoot, options.run), null)
    assert.equal(await buildFloatApp(options), apps[0])
    assert.equal(count(), 4)
    // An upgrade replaces the one app and its record.
    await writeFile(join(options.pluginRoot, 'float/web/styles.css'), '/* upgrade */')
    const upgraded = await sourceSnapshot(await realpath(options.pluginRoot))
    assert.equal(await installedFloatApp(upgraded, options.cacheRoot, options.run), null)
    messages.length = 0
    assert.equal(await buildFloatApp({ ...options, progress }), apps[0])
    assert.equal(count(), 5)
    assert.ok(messages.every(m => m.startsWith(UPDATE_BUILD)))
    assert.ok(await verifyCurrentFloatApp(apps[0], upgraded, options.run))
    assert.equal(JSON.parse(await readFile(manifest, 'utf8')).sourceHash, upgraded.digest)
    assert.deepEqual((await readdir(options.cacheRoot)).sort(), ['Bot指挥台小窗.app', 'source-hash.json'].sort())
    assert.ok(FLOAT_HOME.endsWith('/Library/Application Support/OrcaBotCommandCenter'))
    const files = await readdir(options.cacheRoot, { recursive: true })
    assert.ok(!files.some(f => f.endsWith('.lock') || f.includes('.build-')))
  } finally { await cleanup() }
})

test('rejects stale platform, missing sources and symlink escapes before invoking the compiler', async () => {
  const { calls, options, cleanup, dir } = await fixture()
  try {
    await assert.rejects(buildFloatApp({ ...options, darwinMajor: 21 }), /macOS 13/)
    await assert.rejects(buildFloatApp({ ...options, platform: 'linux' }), /macOS 13/)
    await assert.rejects(buildFloatApp({ ...options, cacheRoot: join(options.pluginRoot, 'cache') }), /存放目录/)
    const script = join(options.pluginRoot, 'float/build.sh')
    const target = join(dir, 'outside')
    await rename(script, target)
    await assert.rejects(buildFloatApp(options), /源码/)
    await symlink(target, script)
    await assert.rejects(buildFloatApp(options), /源码/)
    await rm(script)
    await rename(target, script)
    const web = join(options.pluginRoot, 'float/web')
    await rename(web, target)
    await symlink(target, web)
    await assert.rejects(buildFloatApp(options), /源码/)
    assert.deepEqual(calls, [])
  } finally { await cleanup() }
})

test('compiler, SDK, build, signature and aborted launches fail safely and allow a clean retry', async () => {
  const { options, hashTree, cleanup } = await fixture()
  try {
    const before = await hashTree()
    const cancelled = new AbortController()
    cancelled.abort()
    await assert.rejects(buildFloatApp({ ...options, signal: cancelled.signal }))
    for (const [failed, expected] of [
      ['/usr/bin/xcode-select', /xcode-select --install/], ['/usr/bin/xcrun', /xcode-select --install/], ['/bin/bash', /编译失败/],
      ['/usr/bin/codesign', /签名/], ['/usr/bin/plutil', /签名/]
    ] as const) {
      await assert.rejects(buildFloatApp({ ...options, run: async (...args) => {
        if (args[0] === failed) throw Error('private command diagnostics')
        return options.run(...args)
      } }), (error: unknown) => error instanceof FloatBuildError && expected.test(error.message) &&
        !error.message.includes('private') &&
        (['/usr/bin/xcode-select', '/usr/bin/xcrun', '/bin/bash'].includes(failed) ? error.command === INSTALL_TOOLS : !error.command))
    }
    const app = await buildFloatApp(options)
    assert.ok(await verifyFloatApp(app, options.run))
    await rm(join(app, 'Contents/Resources/web/membership.mjs'))
    assert.ok(!await verifyFloatApp(app, options.run))
    assert.equal(await hashTree(), before)
  } finally { await cleanup() }
})
