import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, test } from 'orca/testing'
import { isCliUnavailable, resolveOrcaCli } from './cli'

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
      'Helpers/Orca Agents.app/Contents/MacOS/Orca Agents'
    ]) {
      assert.equal(await resolveOrcaCli({ ...noResources, execPath: join(bundle, suffix) }), bundled)
    }
    assert.equal(await resolveOrcaCli({ ...noResources, workerEntry: workerEntry + '.bak' }), other)
    assert.equal(await resolveOrcaCli({ ...noResources, execPath: join(bundle, 'bin/node') }), other)
    assert.equal(await resolveOrcaCli({ ...noResources, execPath: join(bundle, 'MacOS/Other') }), other)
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
    const other = join(path, 'orca.exe')
    const explicit = join(path, 'orca-dev.exe')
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
  }
  assert.equal(await resolveOrcaCli({ platform: 'linux', resourcesPath: '/example/Resources' }), 'orca')
  for (const code of ['ENOENT', 'EACCES', 'ENOTDIR', 'ENOEXEC']) assert.ok(isCliUnavailable({ code }))
  for (const code of [1, 127, 'ETIMEDOUT', 'runtime_unavailable']) assert.equal(isCliUnavailable({ code }), false)
})
