import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { startLocalBridge } from './bridge'
import { createHostWindowChannel, parseWindowWrite, resolveHostOrcaPid } from './orca-window'

const root = '/private/var/folders/some/T/AppTranslocation/UUID/d/Orca 5.app'
const host = 16099
const expected = { x: 1080, y: 30, w: 1940, h: 970 }
const target = { x: 1300, y: 30, w: 1700, h: 970 }
const move = { action: 'shift', windowNumber: 80578, expected, target, divider: false } as const

test('hostOrcaPid follows only the worker parent chain through Utility helpers, even under AppTranslocation', async () => {
  const chain = new Map([
    [16473, { ppid: 16472, executable: root + '/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper' }],
    [16472, { ppid: host, executable: '/bin/node' }],
    [host, { ppid: 1, executable: root + '/Contents/MacOS/Orca' }]
  ])
  const read = async (id: number) => chain.get(id) ?? null
  assert.equal(await resolveHostOrcaPid(root, host, read), host)
  assert.equal(await resolveHostOrcaPid(root, 16473, read), host)
  assert.equal(await resolveHostOrcaPid('/Applications/Orca.app', 16473, read), null)
  assert.equal(await resolveHostOrcaPid(root, process.pid, read), null)
  assert.equal(await resolveHostOrcaPid(root, 888, read), null)
  chain.set(16472, { ppid: host, executable: '/Applications/Orca.app/Contents/MacOS/Orca' })
  assert.equal(await resolveHostOrcaPid(root, 16473, read), null)
  chain.set(16472, { ppid: 16473, executable: '/bin/node' })
  assert.equal(await resolveHostOrcaPid(root, 16473, read), null)
  assert.equal(await resolveHostOrcaPid(root, host, async () => { throw Error('gone') }), null)
})

test('host window endpoints require loopback credentials, reject PID/geometry injection and lock helper to one host', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bcc-host-test-'))
  const discoveryFile = join(dir, 'bridge.json')
  let trusted = true
  const calls: string[][] = []
  const channel = createHostWindowChannel(host, async () => '/test/helper', async (bin, args) => {
    assert.equal(bin, '/test/helper')
    assert.equal(args[0], '--ax-helper')
    assert.deepEqual(args.slice(2, 4), ['--pid', String(host)])
    calls.push(args)
    return { ok: true, hostOrcaPid: host, bridgeAxTrusted: trusted, windowNumber: 80578, frame: target }
  })
  const bridge = await startLocalBridge({
    getSnapshot: async () => { throw Error('no snapshot') },
    getActiveWorkspaceId: () => null,
    openChat: async () => ({ ok: false }),
    openGroupChat: async () => ({ ok: false, targetType: 'group' }),
    listChats: async () => ({ ok: true, chats: [] })
  }, { discoveryFile, orcaAppPath: root, hostWindow: channel })
  try {
    const info = JSON.parse(await readFile(discoveryFile, 'utf8'))
    assert.equal(info.hostOrcaPid, host)
    assert.equal(info.bridgeAxTrusted, true)
    const base = 'http://127.0.0.1:' + bridge.port
    const url = base + '/orca-window'
    const headers = { Authorization: 'Bearer ' + bridge.token, 'Content-Type': 'application/json' }
    const post = (op: unknown, h: Record<string, string> = headers, suffix = '') =>
      fetch(url + suffix, { method: 'POST', body: JSON.stringify(op), headers: h })
    assert.equal((await fetch(url)).status, 401)
    assert.equal((await post(move, {})).status, 401)
    assert.equal((await post(move, { Authorization: 'Bearer x' })).status, 401)
    for (const Origin of ['', 'null', 'https://example.org']) {
      assert.equal((await post(move, { ...headers, Origin })).status, 403)
      assert.equal((await fetch(url, { headers: { ...headers, Origin } })).status, 403)
    }
    for (const suffix of ['?pid=76558', '?pid=16099', '?hostOrcaPid=7', '?sidebar=1&pid=2']) {
      assert.equal((await fetch(url + suffix, { headers })).status, 400)
      assert.equal((await post(move, headers, suffix)).status, 400)
    }
    for (const payload of [null, [], { ...move, pid: 76558 }, { ...move, hostOrcaPid: host },
      { ...move, windowNumber: 0 }, { ...move, action: 'toggle' }, { ...move, divider: 'yes' },
      { ...move, action: 'restore', divider: true }, { ...move, expected: { ...expected, pid: host } },
      ...[{ x: -100000 }, { x: 2000 }, { x: '1300' }, { w: 639 }, { w: 1e7 }, { y: 38 }, { h: 200 },
        { pid: host }, { command: '--pid' }].map(fields => ({ ...move, target: { ...target, ...fields } }))]) {
      assert.equal((await post(payload)).status, 400)
    }
    assert.equal(parseWindowWrite({ ...move, target: { ...target, x: NaN } }), null)
    assert.deepEqual(calls.map(args => args[1]), ['check'])
    const current = await (await fetch(url, { headers })).json() as { frame: typeof target }
    assert.equal(current.frame.x, 1300)
    assert.equal((await fetch(url + '?sidebar=1', { headers })).status, 200)
    assert.equal((await (await post(move)).json() as { hostOrcaPid: number }).hostOrcaPid, host)
    const restore = { ...move, action: 'restore', expected: target, target: { ...expected, w: 1920 } }
    assert.equal((await post(restore)).status, 200)
    assert.deepEqual(calls.map(args => args[1]), ['check', 'get-frame', 'get-frame', 'set-frame', 'set-frame'])
    assert.deepEqual(calls.slice(-2).map(a => JSON.parse(a[4])), [move, restore])
    trusted = false
    const health = async () => (await (await fetch(base + '/health', { headers })).json()) as { bridgeAxTrusted: boolean }
    assert.equal((await health()).bridgeAxTrusted, false)
    trusted = true
    assert.equal((await health()).bridgeAxTrusted, true)
  } finally {
    await bridge.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('lost or wrong-host helpers fail closed and a concurrent frame write is never replayed', async () => {
  const gone = createHostWindowChannel(host, async () => null)
  assert.equal((await gone.check()).bridgeAxTrusted, false)
  let release: () => void = () => {}
  const pending = new Promise<void>(resolve => { release = resolve })
  let calls = 0
  const channel = createHostWindowChannel(host, async () => '/test/helper', async () => {
    calls++
    await pending
    return { ok: true, hostOrcaPid: 76558, bridgeAxTrusted: true }
  })
  const first = channel.write(move)
  assert.equal((await channel.write(move)).error, 'in_progress')
  release()
  assert.equal((await first).error, 'wrong_host')
  assert.equal(calls, 1)
  channel.close()
  assert.equal((await channel.read(false)).bridgeAxTrusted, false)
})
