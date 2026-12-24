import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, test } from 'orca/testing'
import { isCliUnavailable, resolveOrcaCli, winCandidates } from './cli'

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

test('preserves Linux behavior and distinguishes launch failures from a running CLI error', async () => {
  assert.equal(await resolveOrcaCli({ platform: 'linux', command: 'custom-orca' }), 'custom-orca')
  assert.equal(await resolveOrcaCli({ platform: 'linux', resourcesPath: '/example/Resources' }), 'orca')
  for (const code of ['ENOENT', 'EACCES', 'ENOTDIR', 'ENOEXEC']) assert.ok(isCliUnavailable({ code }))
  for (const code of [1, 127, 'ETIMEDOUT', 'runtime_unavailable']) assert.equal(isCliUnavailable({ code }), false)
})

test('win32 candidates are absolute paths in priority order with PATHEXT completion', () => {
  assert.deepEqual(winCandidates({
    platform: 'win32',
    command: 'orca',
    resourcesPath: 'D:\\Res\\resources',
    workerEntry: 'E:\\Entry\\resources\\app.asar.unpacked\\out\\main\\plugin-host-entry.js',
    execPath: 'F:\\Exec\\Orca.exe',
    path: 'G:\\PathA;H:\\PathB',
    pathExt: '.EXE;.CMD'
  }), [
    'D:\\Res\\resources\\bin\\orca.exe',
    'E:\\Entry\\resources\\bin\\orca.exe',
    'F:\\Exec\\resources\\bin\\orca.exe',
    'G:\\PathA\\orca.EXE',
    'G:\\PathA\\orca.CMD',
    'H:\\PathB\\orca.EXE',
    'H:\\PathB\\orca.CMD'
  ])

  // PATHEXT defaults to .EXE;.CMD;.BAT;.COM and a missing extension is expanded.
  assert.deepEqual(winCandidates({
    platform: 'win32',
    command: 'C:\\Tools\\orca',
    resourcesPath: 'D:\\Res\\resources'
  }).slice(0, 4), [
    'C:\\Tools\\orca.EXE',
    'C:\\Tools\\orca.CMD',
    'C:\\Tools\\orca.BAT',
    'C:\\Tools\\orca.COM'
  ])

  // A command already carrying .exe is used directly, never doubled.
  assert.equal(winCandidates({ platform: 'win32', command: 'C:\\Tools\\orca.exe' })[0], 'C:\\Tools\\orca.exe')

  // Forward-slash worker entries and resourcesPath both derive resources\bin\orca.exe.
  assert.deepEqual(winCandidates({
    platform: 'win32',
    workerEntry: 'D:/Orca/resources/app.asar/out/main/plugin-host-entry.js'
  }), ['D:\\Orca\\resources\\bin\\orca.exe'])

  // Empty, drive-relative and current-directory PATH entries are skipped.
  assert.deepEqual(winCandidates({
    platform: 'win32',
    command: 'orca',
    path: ';.;relative;\\rooted;\\server\\share;C:\\Bin;',
    pathExt: '.EXE'
  }), [
    'C:\\Bin\\orca.EXE'
  ])
})

test('win32 resolution picks the first executable absolute candidate and never returns a bare name', async () => {
  const ctx = {
    platform: 'win32',
    command: 'orca',
    resourcesPath: 'D:\\Res\\resources',
    workerEntry: 'E:\\Entry\\resources\\app.asar.unpacked\\out\\main\\plugin-host-entry.js',
    execPath: 'F:\\Exec\\Orca.exe',
    path: 'G:\\PathA',
    pathExt: '.EXE;.CMD'
  }
  const pick = (files: string[]) => resolveOrcaCli(ctx, {
    isExecutable: async (file) => files.some((item) => item.toLowerCase() === file.toLowerCase())
  })
  assert.equal(await pick(['d:\\res\\RESOURCES\\BIN\\Orca.exe']), 'D:\\Res\\resources\\bin\\orca.exe')
  assert.equal(await pick(['F:\\Exec\\resources\\bin\\orca.exe', 'G:\\PathA\\orca.CMD']), 'F:\\Exec\\resources\\bin\\orca.exe')
  assert.equal(await pick(['G:\\PathA\\orca.cmd']), 'G:\\PathA\\orca.CMD')
  await assert.rejects(pick(['C:\\Windows\\System32\\orca.EXE']), isCliUnavailable)
  await assert.rejects(pick([]), (err: unknown) => isCliUnavailable(err) && (err as NodeJS.ErrnoException).code === 'ENOENT')

  const override = {
    platform: 'win32',
    command: 'C:\\Tools\\orca-dev',
    resourcesPath: 'D:\\Res\\resources'
  }
  assert.equal(await resolveOrcaCli(override, {
    isExecutable: async (file) => file === 'C:\\Tools\\orca-dev.EXE' || file === 'D:\\Res\\resources\\bin\\orca.exe'
  }), 'C:\\Tools\\orca-dev.EXE')
})

test('win32 resolves real files on Windows', async () => {
  if (process.platform !== 'win32') return
  const root = await mkdtemp(join(tmpdir(), 'bcc-win-'))
  try {
    const bin = join(root, 'resources', 'bin')
    await mkdir(bin, { recursive: true })
    const exe = join(bin, 'orca.exe')
    await writeFile(exe, '')
    assert.equal(await resolveOrcaCli({ platform: 'win32', resourcesPath: join(root, 'resources'), path: '', pathExt: '.EXE' }), exe)
    await rm(exe)
    await assert.rejects(resolveOrcaCli({ platform: 'win32', resourcesPath: join(root, 'resources'), path: '', pathExt: '.EXE' }), isCliUnavailable)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
