import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { assert, test } from 'orca/testing'
import { AvatarStore, validPng } from './avatars'
import { currentOrcaResources } from './cli'
import { buildBotsSnapshot } from './data'
import { CACHE_MS, environmentFor, FRESH_MS, layoutProbe, PairedCatalog, parseEnvironments, probeLayout, runtimeTransport,
  supportedVersion, uploadKey, type CatalogReply, type Environment } from './orca-catalog'

const a = { id: 'peer-a', name: 'Mac Studio', pairingRevision: 7, runtimeId: 'device-a' }
const b = { id: 'peer-b', name: 'Mac Mini', pairingRevision: 8, runtimeId: 'device-b' }
const room = { id: 'g', name: '共享群', hostId: 'local', folderWorkspaceId: 'folder-a',
  members: [{ botId: 'first' }, { botId: 'second', hostId: 'local' }] }

test('bounds version and bundle layout and projects the local selectors without pairing details', async () => {
  for (const version of ['1.4.295', '1.4.304', '1.4.324', '1.4.1002', '1.5.0', '2.0.0']) assert.ok(supportedVersion(version))
  for (const version of ['1.4.294', '1.4.99', '1.3.900', '0.9.999', '1.4.321-beta', '1.4.10000', '1.4', '']) assert.ok(!supportedVersion(version))
  const targets = parseEnvironments(JSON.stringify({ result: { environments: [
    { ...a, pairedDeviceId: 'private', endpoints: ['private'] }, b, { id: 'local' }
  ] } }))
  assert.deepEqual(targets, [a, b])
  assert.equal(environmentFor('Mac Studio', targets)?.id, 'peer-a')
  assert.equal(environmentFor('runtime:peer-b', targets)?.id, 'peer-b')
  assert.equal(environmentFor('Mac Studio', [a, { ...b, name: a.name }]), undefined)
  for (const rows of [[a, a], [{ ...a, id: '../path' }], [{ ...a, pairingRevision: null }]]) {
    assert.throws(() => parseEnvironments(JSON.stringify({ environments: rows })))
  }
  assert.equal(await probeLayout('/does/not/exist/Resources'), null)
  assert.deepEqual(await runtimeTransport(Promise.resolve(null)).lists(a), { unsupported: true, local: true })
})

test('a Bun-hosted worker proves its own bundle, and a changed structure is still refused', async () => {
  if (process.platform !== 'darwin') return // plutil
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bcc-bundle-')))
  try {
    const contents = join(root, 'Orca.app/Contents')
    const out = join(contents, 'Resources/app.asar.unpacked/out')
    const store = join(out, 'shared/remote-runtime/host-store/runtime-environment-store-execution.js')
    const client = join(out, 'cli/runtime/client.js')
    const plist = (version: string, id = 'com.stablyai.orca') => writeFile(join(contents, 'Info.plist'),
      `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string>` +
      `<key>CFBundleExecutable</key><string>Orca</string><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`)
    for (const file of [store, client, join(contents, 'MacOS/Orca')]) {
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, '', { mode: 0o700 })
    }
    await plist('1.4.324')
    const execPath = join(contents, 'Resources/runtime/bun-aot/orca-runtime')
    const probe = () => probeLayout(currentOrcaResources({ platform: 'darwin', execPath }))
    assert.deepEqual(await probe(), { out, executable: join(contents, 'MacOS/Orca'), version: '1.4.324', compatible: true })
    // The oldest release tried and a future one: the bundle decides, not a number.
    for (const version of ['1.4.295', '1.5.0']) {
      await plist(version)
      assert.equal((await probe())?.compatible, true)
    }
    await plist('1.4.200')
    assert.equal((await probe())?.compatible, false)
    await plist('1.4.324', 'com.example.other')
    assert.equal(await probe(), null)
    await plist('1.4.324')
    await rm(store)
    assert.equal((await probe())?.compatible, false)
    assert.deepEqual(await runtimeTransport(probe).lists(a), { unsupported: true, local: true })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('a failed probe is retried on the next read, a proven layout is kept', async () => {
  const good = { out: '/x', executable: '/x', version: '1.4.324', compatible: true }
  const replies = [null, { ...good, compatible: false }, good]
  let calls = 0
  const layout = layoutProbe(async () => {
    if (calls === replies.length) throw new Error('probed again')
    return replies[calls++]
  })
  assert.deepEqual(await Promise.all([layout(), layout()]), [null, null])
  assert.equal(calls, 1)
  assert.equal((await layout())?.compatible, false)
  assert.equal(await layout(), good)
  assert.equal(await layout(), good)
  assert.equal(calls, 3)
})

test('isolated reader exposes only named reads, initializes CLI store, strips secrets and times out a stuck list', async () => {
  const out = await mkdtemp(join(tmpdir(), 'bcc-read-'))
  try {
    const store = join(out, 'shared/remote-runtime/host-store')
    const cli = join(out, 'cli/runtime')
    await mkdir(store, { recursive: true })
    await mkdir(cli, { recursive: true })
    await writeFile(join(store, 'runtime-environment-store-execution.js'),
      'exports.useInlineEnvironmentStoreForCli = () => {global.initialized=true}')
    await writeFile(join(cli, 'client.js'), `
      exports.RuntimeClient = class {
        constructor(_, timeout, pairing, env) {
          if (!global.initialized || pairing || timeout > 3000 || env !== 'peer-a' ||
            process.env.ORCA_USER_DATA_PATH !== 'test-profile' || process.env.ORCA_PAIRING_CODE) throw Error()
        }
        async call(method, input) {
          const reply = result => ({ok:true,result,_meta:{runtimeId:'device-a'}})
          if (method === 'bots.groups.list') return new Promise(() => {})
          if (method === 'bots.list') return reply({bots:[{id:'x',avatar:'mascot:B1',config:'private'}]})
          if (method === 'bots.avatar.read' && JSON.stringify(input) === '{"botId":"x"}') return reply({png:'image'})
          throw Error('unexpected method or parameters')
        }
      }`)
    const reader = runtimeTransport(Promise.resolve({ out, compatible: true, version: '1.4.304', executable: process.execPath }), 'test-profile')
    assert.deepEqual(Object.keys(reader).sort(), ['avatar', 'lists'])
    const start = Date.now()
    const value = await reader.lists(a)
    assert.ok(Date.now() - start < 3500)
    assert.deepEqual(value, { bots: [{ id: 'x', avatar: 'mascot:B1' }] })
    assert.equal(await reader.avatar(a, 'x'), 'image')
    await assert.rejects(reader.avatar(a, '../../x'))
    await assert.rejects(reader.avatar({ ...a, runtimeId: 'wrong' }, 'x'))
  } finally { await rm(out, { recursive: true, force: true }) }
})

test('only two targets at once, duplicate requests share work, re-pair and removal revoke the old entries', async () => {
  let calls = 0
  let active = 0
  let peak = 0
  let time = 10
  const catalog = new PairedCatalog({
    lists: async () => {
      calls++
      peak = Math.max(peak, ++active)
      await new Promise(resolve => setTimeout(resolve, 10))
      active--
      return { groups: [room], bots: [{ id: 'first', avatar: 'upload:v1' }] }
    },
    avatar: async () => 'data'
  }, 'profile', () => time)
  const targets = [a, b, { id: 'other', name: 'Other', pairingRevision: 0 }, { ...a, id: 'local' }]
  const [result] = await Promise.all([catalog.sync(targets), catalog.sync(targets)])
  assert.equal(peak, 2)
  assert.equal(calls, 3)
  assert.equal(result.length, 3)
  const key = result[0].bots.get('first')!.avatarKey!
  assert.equal(await catalog.readUpload(a.id, 'first', key), 'data')
  await assert.rejects(catalog.readUpload(b.id, 'first', key))
  await assert.rejects(catalog.readUpload(a.id, 'nonexistent', key))
  catalog.suspend()
  await assert.rejects(catalog.readUpload(a.id, 'first', key))
  time += CACHE_MS - 1
  await catalog.sync(targets)
  assert.equal(calls, 3)
  await catalog.sync([{ ...a, name: 'Renamed', pairingRevision: 10 }])
  assert.equal(calls, 4)
  await assert.rejects(catalog.readUpload(a.id, 'first', key))
  await catalog.sync([])
  await catalog.sync([a])
  assert.equal(calls, 5)
})

test('source-local remapping and cross-host membership require common runtime identity, never a remote selector or display name', async () => {
  const catalog = new PairedCatalog({
    lists: async t => ({ groups: t.id === a.id ? [{ ...room, remoteMembers: [
      { botId: 'genuine', environmentId: 'another-id', runtimeId: 'device-b' },
      { botId: 'forged', environmentId: 'peer-b', computer: 'Mac Mini' }
    ] }] : [], bots: [] }),
    avatar: async () => null
  })
  const [first, second] = await catalog.sync([a, b])
  const g = first.groups[0]
  assert.equal(g.host, a.id)
  assert.equal(g.id, JSON.stringify(['room', a.id, 'g']))
  assert.deepEqual(g.members?.map(m => [m.key, m.host]), [['first', a.id], ['second', a.id], ['genuine', b.id]])
  assert.equal(g.unresolvedMembers, 1)
  assert.equal(second.status, 'empty')
  const [removed] = await catalog.sync([a])
  assert.equal(removed.groups[0].unresolvedMembers, 2)
})

test('partial failure does not erase the last good list, backoff is bounded, successful empty and unsupported stay distinct', async () => {
  let now = 0
  let calls = 0
  let reply: CatalogReply = { groups: [room], bots: [{ id: 'first', avatar: 'mascot:D1' }] }
  const catalog = new PairedCatalog({ lists: async () => { calls++; return reply }, avatar: async () => null },
    'profile', () => now)
  const read = async () => (await catalog.sync([a]))[0]
  assert.equal((await read()).status, 'ready')
  now += FRESH_MS
  reply = { bots: [{ id: 'first', avatar: 'https://example.invalid/a' }], groups: [null] }
  const partial = await read()
  assert.equal(partial.groups.length, 1)
  assert.equal(partial.status, 'syncing')
  assert.equal(partial.freshUntil, undefined)
  assert.equal(partial.bots.get('first')?.avatar, undefined)
  now += 5000
  reply = {}
  await read()
  assert.equal(calls, 2)
  now += 30_000
  assert.equal((await read()).status, 'unreachable')
  now += 60_000
  reply = { unsupported: true }
  assert.equal((await read()).status, 'unsupported')
  now += 120_000
  reply = { groups: [], bots: [] }
  const empty = await read()
  assert.equal(empty.status, 'empty')
  assert.equal(empty.groups.length, 0)
})

test('a cause on this computer is retried in a second, and an owner refresh is never swallowed by a back-off', async () => {
  let now = 0
  let calls = 0
  let reply: CatalogReply = { unsupported: true, local: true }
  const catalog = new PairedCatalog({ lists: async () => { calls++; return reply }, avatar: async () => null }, 'profile', () => now)
  for (let i = 1; i <= 6; i++) {
    assert.equal((await catalog.sync([a]))[0].local, true)
    assert.equal(calls, i)
    now += 1000
  }
  reply = {}
  await catalog.sync([a]) // unreachable: now the peer's own long back-off applies
  now += 2999
  await catalog.sync([a], true)
  assert.equal(calls, 7, 'repeated clicks do not hammer a peer')
  now += 1
  await catalog.sync([a])
  assert.equal(calls, 7)
  reply = { groups: [room], bots: [] }
  assert.equal((await catalog.sync([a], true))[0].status, 'ready')
})

test('the last valid remote groups survive a restart for display only, scoped to the same pairing, and a live read replaces them', async () => {
  let reply: CatalogReply = { groups: [{ ...room, latest: { text: 'private preview' } }], bots: [{ id: 'first', avatar: 'mascot:D1' }] }
  const transport = { lists: async () => reply, avatar: async () => null }
  const before = new PairedCatalog(transport, 'profile')
  assert.equal((await before.sync([a]))[0].status, 'ready')
  before.keepRoster(a, [{ id: 'first', name: '一号', host: a.id } as never], false)
  const saved = JSON.parse(JSON.stringify(before.save()))
  assert.ok(!JSON.stringify(saved).includes('private preview'))

  for (const [next, status] of [[{ unsupported: true }, 'unsupported'], [{}, 'unreachable']] as [CatalogReply, string][]) {
    reply = next
    const after = new PairedCatalog(transport, 'profile')
    after.restore(saved)
    const [slice] = await after.sync([a])
    assert.equal(slice.status, status)
    assert.equal(slice.groups[0].name, '共享群')
    assert.equal(slice.groups[0].members?.length, 2)
    assert.equal(slice.bots.get('first')?.avatar, 'mascot:D1')
    assert.equal(slice.freshUntil, undefined)
    assert.equal(after.keepRoster(a, [], true)[0]?.name, '一号')
  }
  const paired = new PairedCatalog(transport, 'profile')
  paired.restore(saved)
  assert.equal((await paired.sync([{ ...a, pairingRevision: 8 }]))[0].groups.length, 0)
  for (const raw of [null, 'x', { version: 2, entries: saved.entries }, { version: 1, entries: [{ target: { ...a, id: 'local' }, groups: [] }, null] }]) {
    const broken = new PairedCatalog(transport, 'profile')
    broken.restore(raw)
    assert.equal(broken.save()?.entries.length, 0)
  }
  reply = { groups: [], bots: [] }
  const live = new PairedCatalog(transport, 'profile')
  live.restore(saved)
  assert.equal((await live.sync([a]))[0].status, 'empty')
  assert.equal((await live.sync([a]))[0].groups.length, 0)
})

function png(side = 512, filter = 0) {
  const chunk = (type: string, data: Buffer) => {
    const buf = Buffer.alloc(data.length + 12)
    buf.writeUInt32BE(data.length)
    buf.write(type, 4)
    data.copy(buf, 8)
    buf.writeUInt32BE(crc32(buf.subarray(4, -4)), buf.length - 4)
    return buf
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(side)
  header.writeUInt32BE(side, 4)
  header[8] = 8
  header[9] = 6
  const pixels = Buffer.alloc((side * 4 + 1) * side)
  pixels[0] = filter
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))])
}

test('uploaded PNGs are verified, requested only on demand, shared by concurrent clients and separated by version, profile and host', async () => {
  const bytes = png()
  const image = bytes.toString('base64')
  assert.ok(validPng(image))
  assert.equal(validPng(png(256).toString('base64')), null)
  assert.equal(validPng(png(512, 5).toString('base64')), null)
  bytes[55] ^= 1
  for (const raw of [bytes.toString('base64'), '/tmp/file.png', 'https://bad/', image.slice(0, -16), 'A'.repeat(2_796_208)]) {
    assert.equal(validPng(raw), null)
  }
  let calls = 0
  const cache = new AvatarStore(async () => { calls++; return image })
  const key = (host: string, version: string, profile = 'p') => uploadKey(profile, host, 'same', version)
  const snapshot = (version: string) => buildBotsSnapshot({
    rawBots: [a, b].map(t => ({ id: 'same', name: t.name, agent: 'test', paused: false, specialty: '',
      host: t.id, hostLabel: t.name, chatsCount: 0, hasHomeChat: false })),
    localMetaById: new Map(), localMetaByName: new Map(), dbGroups: [], customGroups: [], worktrees: [], liveSignals: [],
    pairedMeta: new Map([a, b].map(t => [t.id, new Map([['same',
      { avatar: 'upload:' + version, avatarKey: key(t.id, version) }]])]))
  })
  const s = snapshot('v1')
  const first = key(a.id, 'v1')
  cache.index(s)
  assert.equal(calls, 0)
  assert.deepEqual(await cache.batch(s, ['file:///tmp/secret', key(a.id, 'v1', 'another')]), { assets: {}, deferred: [] })
  await Promise.all([cache.batch(s, [first, first]), cache.batch(s, [first])])
  assert.equal(calls, 1)
  assert.ok(s.avatarAssets[first].startsWith('data:image/png;base64,'))
  await cache.fillBridge(s)
  assert.equal(calls, 2)
  const next = snapshot('v2')
  cache.index(next)
  assert.deepEqual((await cache.batch(next, [first])).assets, {})
  await cache.batch(next, [key(a.id, 'v2')])
  assert.equal(calls, 3)
})
