import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, test } from 'orca/testing'
import { resolveOrcaAppPath } from './bridge'
import { currentOrcaResources, isCliUnavailable, resolveOrcaCli } from './cli'

test('selects an executable override, the running Mac bundle, then PATH without guessing the app name', async () => {
  if (process.platform === 'win32') return // POSIX permissions and paths
  const root = await mkdtemp(join(tmpdir(), 'bcc test '))
  try {
    const bundle = join(root, 'AppTranslocation', 'example', 'd', 'Renamed 2.app', 'Contents')
    const resourcesPath = join(bundle, 'Resources')
    const bundled = join(resourcesPath, 'bin', 'orca')
    const path = join(root, 'other version', 'bin')
    const other = join(path, 'orca')
    const explicit = join(path, 'orca-dev')
    for (const file of [bundled, other, explicit]) {
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, '', { mode: 0o700 })
    }
    const ctx = { platform: 'darwin', resourcesPath, path }
    assert.equal(await resolveOrcaCli({ ...ctx, command: explicit }), explicit)
    assert.equal(await resolveOrcaCli({ ...ctx, command: 'orca-dev' }), explicit)
    assert.equal(await resolveOrcaCli(ctx), bundled)
    assert.equal(await resolveOrcaCli({ ...ctx, command: path }), bundled) // directory
    await chmod(explicit, 0o600)
    assert.equal(await resolveOrcaCli({ ...ctx, command: explicit }), bundled)
    assert.equal(await resolveOrcaCli({ ...ctx, command: join(root, 'missing') }), bundled)

    const noResources = { platform: 'darwin', path }
    const workerEntry = join(resourcesPath, 'app.asar.unpacked/out/main/plugin-host-entry.js')
    assert.equal(await resolveOrcaCli({ ...noResources, workerEntry }), bundled)
    for (const suffix of [
      'MacOS/Orca',
      'Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper',
      'Helpers/Orca Agents.app/Contents/MacOS/Orca Agents',
      'Resources/runtime/bun-aot/orca-runtime'
    ]) {
      assert.equal(await resolveOrcaCli({ ...noResources, execPath: join(bundle, suffix) }), bundled)
    }
    assert.equal(await resolveOrcaCli({ ...noResources, workerEntry: workerEntry + '.bak' }), other)
    assert.equal(await resolveOrcaCli({ ...noResources, execPath: join(bundle, 'bin/node') }), other)
    assert.equal(await resolveOrcaCli({ ...noResources, execPath: join(bundle, 'MacOS/Renamed') }), bundled)
    assert.equal(await resolveOrcaCli({ ...noResources, execPath: join(bundle, 'unsupported/Other') }), other)
    await chmod(bundled, 0o600)
    assert.equal(await resolveOrcaCli(ctx), other)
    await assert.rejects(resolveOrcaCli({ ...ctx, path: ':.:relative' }), isCliUnavailable)
    await chmod(bundled, 0o700)
    assert.equal(await resolveOrcaCli({ ...ctx, path: '' }), bundled)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('resolves the bundled CLI on Windows instead of letting the GUI binary shadow it', async () => {
  if (process.platform !== 'win32') return // Windows paths and PATHEXT semantics
  const root = await mkdtemp(join(tmpdir(), 'bcc test '))
  try {
    const resourcesPath = join(root, 'app', 'resources')
    const bundled = join(resourcesPath, 'bin', 'orca.exe')
    const path = join(root, 'other version', 'bin')
    // Bare-name PATH candidates are joined literally (no PATHEXT completion), so
    // the fixtures for them carry no extension, as in the darwin test above.
    const other = join(path, 'orca')
    const explicit = join(path, 'orca-dev')
    for (const file of [bundled, other, explicit]) {
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, '')
    }
    const ctx = { platform: 'win32', resourcesPath, path }
    assert.equal(await resolveOrcaCli({ ...ctx, command: explicit }), explicit)
    assert.equal(await resolveOrcaCli({ ...ctx, command: 'orca-dev' }), explicit)
    assert.equal(await resolveOrcaCli(ctx), bundled)
    assert.equal(await resolveOrcaCli({ ...ctx, command: path }), bundled) // directory

    const noResources = { platform: 'win32', path }
    const execPath = join(root, 'app', 'Orca.exe')
    // <exec dir>\resources\bin\orca.exe mirrors the packaged layout.
    assert.equal(await resolveOrcaCli({ ...noResources, execPath }), bundled)
    // workerEntry under app.asar.unpacked also resolves.
    const workerEntry = join(resourcesPath, 'app.asar.unpacked', 'out', 'main', 'plugin-host-entry.js')
    assert.equal(await resolveOrcaCli({ ...noResources, workerEntry }), bundled)
    // PATH fallback for an explicit command that is a bare name.
    assert.equal(await resolveOrcaCli({ ...noResources, command: 'orca' }), other)
    // Nothing verifiable: keep the historical bare-name behavior.
    assert.equal(await resolveOrcaCli({ platform: 'win32', path: '' }), 'orca')
    await rm(other, { force: true })
    assert.equal(await resolveOrcaCli({ ...noResources, command: 'orca' }), 'orca')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('preserves other platforms and distinguishes launch failures from a running CLI error', async () => {
  for (const platform of ['linux', 'win32']) {
    assert.equal(await resolveOrcaCli({ platform, command: 'custom-orca' }), 'custom-orca')
    assert.equal(await resolveOrcaCli({ platform, resourcesPath: '/example/Resources' }), 'orca')
  }
  for (const code of ['ENOENT', 'EACCES', 'ENOTDIR', 'ENOEXEC']) assert.ok(isCliUnavailable({ code }))
  for (const code of [1, 127, 'ETIMEDOUT', 'runtime_unavailable']) assert.equal(isCliUnavailable({ code }), false)
})

test('resource detection stays in the current app even with a renamed Helper, ignores PATH and command overrides', () => {
  const ctx = { platform: 'darwin', path: '/untrusted/bin', command: '/untrusted/orca' }
  const contents = '/tmp/AppTranslocation/Name 123.app/Contents'
  assert.equal(currentOrcaResources(ctx), null)
  assert.equal(currentOrcaResources({ ...ctx, execPath: contents + '/Frameworks/Another Helper.app/Contents/MacOS/Helper' }), contents + '/Resources')
  assert.equal(currentOrcaResources({ ...ctx, workerEntry: contents + '/Resources/app.asar.unpacked/out/main/plugin-host-entry.js' }), contents + '/Resources')
  assert.equal(currentOrcaResources({ ...ctx, workerEntry: contents + '/Resources/app.asar.unpacked/out/main/plugin-host-entry.js.bak' }), null)
})

test('finds the app from the bundled Bun plugin host of Orca 1.4.324, including under AppTranslocation', () => {
  // As measured: argv carries no script path and process.resourcesPath is absent.
  const ctx = { platform: 'darwin', path: '/untrusted/bin', command: '/untrusted/orca', workerEntry: 'plugin-host-entry' }
  for (const app of ['/Applications/Orca.app',
    '/private/var/folders/t1/x/T/AppTranslocation/C6235438-FFD6-4078-87BA-165D9F0495C7/d/Orca.app']) {
    const runtime = app + '/Contents/Resources/runtime/bun-aot/orca-runtime'
    assert.equal(currentOrcaResources({ ...ctx, execPath: runtime }), app + '/Contents/Resources')
    assert.equal(resolveOrcaAppPath({ platform: 'darwin', execPath: runtime }), app)
    for (const execPath of [runtime + '.bak', runtime + '/x', app + '/Contents/Resources/runtime/other/orca-runtime',
      app + '/Contents/Resources/runtime/bun-aot/bun']) {
      assert.equal(currentOrcaResources({ ...ctx, execPath }), null)
    }
  }
  assert.equal(currentOrcaResources({ ...ctx, execPath: '/opt/runtime/bun-aot/orca-runtime' }), null)
})
