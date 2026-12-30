// Automated tests for the authenticated localhost bridge & float launcher.
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { resolveFloatAppPath, resolveOrcaAppPath, startLocalBridge, type BridgeDiscoveryInfo } from './bridge'
import { activateWithDeps, deactivate } from './main'
import type { BotsSnapshot } from './protocol'

test('resolveOrcaAppPath extracts Mac .app bundle without scanning directories', () => {
  assert.equal(
    resolveOrcaAppPath({
      platform: 'darwin',
      resourcesPath: '/Applications/Orca 2.app/Contents/Resources'
    }),
    '/Applications/Orca 2.app'
  )
  assert.equal(
    resolveOrcaAppPath({
      platform: 'darwin',
      workerEntry: '/private/var/folders/x/Orca 2.app/Contents/Resources/app.asar/out/main/plugin-host-entry.js'
    }),
    '/private/var/folders/x/Orca 2.app'
  )
  assert.equal(
    resolveOrcaAppPath({
      platform: 'darwin',
      execPath: '/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper'
    }),
    '/Applications/Orca.app'
  )
  assert.equal(resolveOrcaAppPath({ platform: 'linux', resourcesPath: '/opt/orca/resources' }), null)
})

test('finds the in-repo float app, preferring an intact sibling build or an explicit override', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bcc float '))
  try {
    const root = join(dir, '插件 #1')
    const moduleUrl = pathToFileURL(join(root, 'src', 'bridge.ts')).href
    const app = 'Bot指挥台小窗.app'
    const bundled = join(root, 'float', 'dist', app)
    const sibling = join(dir, 'bot-command-center-float', 'dist', app)
    const override = join(dir, 'custom', app)
    const binary = (path: string) => join(path, 'Contents', 'MacOS', 'BotCommandCenterFloat')
    for (const path of [bundled, sibling, override]) {
      await mkdir(join(path, 'Contents', 'MacOS'), { recursive: true })
      await writeFile(join(path, 'Contents', 'Info.plist'), '')
    }
    await writeFile(binary(bundled), '', { mode: 0o700 })
    assert.equal(await resolveFloatAppPath('', moduleUrl), bundled)
    await writeFile(binary(sibling), '', { mode: 0o700 })
    assert.equal(await resolveFloatAppPath('', moduleUrl), sibling)
    await writeFile(binary(override), '', { mode: 0o700 })
    assert.equal(await resolveFloatAppPath(override, moduleUrl), override)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('local bridge enforces loopback auth, rejects Origin header, serves snapshot/open endpoints, and cleans up safely', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bcc-bridge-test-'))
  const discoveryFile = join(dir, 'bridge.json')
  let activeWorkspaceId: string | null = 'folder:group-1'

  const openedGroups: unknown[] = []
  const openedChats: unknown[] = []

  const bridge = await startLocalBridge(
    {
      getSnapshot: async () => ({
        groups: [],
        soloBots: [],
        customGroups: [],
        avatarAssets: {},
        hosts: [{ id: 'local', label: '本机', count: 0, isRemote: false }],
        counts: { all: 0, waiting: 0, working: 0, idle: 0, paused: 0 },
        updatedAt: 123456,
        warnings: []
      }),
      openChat: async (input) => {
        openedChats.push(input)
        return { ok: true, targetType: 'bot', workspaceId: 'folder:bot-1' }
      },
      openGroupChat: async (input) => {
        openedGroups.push(input)
        return { ok: true, targetType: 'group', groupId: input.groupId, workspaceId: 'folder:group-1' }
      },
      listChats: async () => ({ ok: true, chats: [] }),
      getActiveWorkspaceId: () => activeWorkspaceId
    },
    { discoveryFile, orcaAppPath: '/Applications/Orca.app' }
  )

  try {
    // 1. Discovery file exists with strict 0600 permissions
    const fileStat = await stat(discoveryFile)
    if (process.platform !== 'win32') {
      assert.equal(fileStat.mode & 0o777, 0o600)
    }
    const info = JSON.parse(await readFile(discoveryFile, 'utf8')) as BridgeDiscoveryInfo
    assert.equal(info.port, bridge.port)
    assert.equal(info.token, bridge.token)
    assert.equal(info.orcaAppPath, '/Applications/Orca.app')

    const baseUrl = `http://127.0.0.1:${bridge.port}`

    // 2. Rejects unauthenticated and wrong-token requests
    const unauth = await fetch(`${baseUrl}/health`)
    assert.equal(unauth.status, 401)

    const badToken = await fetch(`${baseUrl}/health`, {
      headers: { Authorization: 'Bearer wrong-token' }
    })
    assert.equal(badToken.status, 401)

    // 3. Rejects cross-origin browser requests even with valid token
    const withOrigin = await fetch(`${baseUrl}/health`, {
      headers: {
        Authorization: `Bearer ${bridge.token}`,
        Origin: 'https://evil.example'
      }
    })
    assert.equal(withOrigin.status, 403)

    // 4. Authenticated GET /health & /snapshot
    const health = await fetch(`${baseUrl}/health`, {
      headers: { Authorization: `Bearer ${bridge.token}` }
    })
    assert.equal(health.status, 200)
    const healthJson = await health.json() as { ok: boolean; activeWorkspaceId: string; orcaAppPath: string }
    assert.equal(healthJson.ok, true)
    assert.equal(healthJson.activeWorkspaceId, 'folder:group-1')
    assert.equal(healthJson.orcaAppPath, '/Applications/Orca.app')

    const snap = await fetch(`${baseUrl}/snapshot?force=1`, {
      headers: { Authorization: `Bearer ${bridge.token}` }
    })
    assert.equal(snap.status, 200)
    const snapJson = await snap.json() as { ok: boolean; snapshot: { updatedAt: number } }
    assert.equal(snapJson.ok, true)
    assert.equal(snapJson.snapshot.updatedAt, 123456)

    // 5. Authenticated POST /open-group and /open-chat
    const openGroup = await fetch(`${baseUrl}/open-group`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bridge.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ targetType: 'group', groupId: 'db:g1', folderWorkspaceId: 'group-1' })
    })
    assert.equal(openGroup.status, 200)
    const openGroupJson = await openGroup.json() as { ok: boolean; workspaceId: string }
    assert.equal(openGroupJson.ok, true)
    assert.equal(openGroupJson.workspaceId, 'folder:group-1')
    assert.equal(openedGroups.length, 1)

    const openChat = await fetch(`${baseUrl}/open-chat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bridge.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ targetType: 'bot', botName: '示例Bot', host: 'local' })
    })
    assert.equal(openChat.status, 200)
    assert.equal(openedChats.length, 1)

    // 6. SSE /events receives pushed updates
    const ac = new AbortController()
    const sseRes = await fetch(`${baseUrl}/events`, {
      headers: { Authorization: `Bearer ${bridge.token}` },
      signal: ac.signal
    })
    assert.equal(sseRes.status, 200)
    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()
    const firstChunk = await reader.read()
    assert.ok(decoder.decode(firstChunk.value).includes(': connected'))
    activeWorkspaceId = 'folder:bot-1'
    bridge.broadcast('workspace', { activeWorkspaceId })
    const secondChunk = await reader.read()
    const payloadText = decoder.decode(secondChunk.value)
    assert.ok(payloadText.includes('event: workspace'))
    assert.ok(payloadText.includes('folder:bot-1'))
    ac.abort()
  } finally {
    await bridge.close()
  }

  // 7. Discovery file removed cleanly after close
  let exists = true
  try {
    await stat(discoveryFile)
  } catch {
    exists = false
  }
  assert.equal(exists, false)

  // 8. Token-safe cleanup: if overwritten by a newer worker, closing old bridge does not delete new file
  const bridge2 = await startLocalBridge(
    {
      getSnapshot: async () => ({
        groups: [],
        soloBots: [],
        customGroups: [],
        avatarAssets: {},
        hosts: [],
        counts: { all: 0, waiting: 0, working: 0, idle: 0, paused: 0 },
        updatedAt: 1,
        warnings: []
      }),
      openChat: async () => ({ ok: true }),
      openGroupChat: async () => ({ ok: true, targetType: 'group' }),
      listChats: async () => ({ ok: true, chats: [] }),
      getActiveWorkspaceId: () => null
    },
    { discoveryFile }
  )
  await writeFile(discoveryFile, JSON.stringify({ token: 'newer-worker-token', port: 9999 }), 'utf8')
  await bridge2.close()
  const surviving = JSON.parse(await readFile(discoveryFile, 'utf8')) as { token: string }
  assert.equal(surviving.token, 'newer-worker-token')

  await rm(dir, { recursive: true, force: true })
})

test('POST /orca-command requires a local bearer, no Origin and exactly one supported action', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bcc-commands-'))
  const actions: string[] = []
  const bridge = await startLocalBridge({
    getSnapshot: async () => { throw new Error('Unexpected read') },
    openChat: async () => ({ ok: false }),
    openGroupChat: async () => ({ ok: false, targetType: 'group' }),
    listChats: async () => ({ ok: true, chats: [] }),
    getActiveWorkspaceId: () => null,
    runOrcaCommand: async action => {
      actions.push(action)
      return { ok: true, action }
    }
  }, { discoveryFile: join(dir, 'bridge.json') })
  try {
    const url = 'http://127.0.0.1:' + bridge.port + '/orca-command'
    const headers = { Authorization: 'Bearer ' + bridge.token, 'Content-Type': 'application/json' }
    const post = (body: unknown, h: Record<string, string> = headers) =>
      fetch(url, { method: 'POST', headers: h, body: JSON.stringify(body) })
    const valid = { action: 'sidebar.left.toggle' }
    assert.equal((await post(valid, {})).status, 401)
    assert.equal((await post(valid, { Authorization: 'Bearer invalid' })).status, 401)
    for (const Origin of ['null', 'https://example.org', '']) {
      assert.equal((await post(valid, { ...headers, Origin })).status, 403)
    }
    assert.equal((await fetch(url, { headers })).status, 404)
    for (const body of [null, 12, [], {}, { action: ['view.tasks'] }, { action: 'workspace.rename' },
      { action: 'sidebar.right.toggle' }, { action: 'view.tasks ' }, { ...valid, payload: 1 }]) {
      const response = await post(body)
      assert.equal(response.status, 400)
      assert.deepEqual(await response.json(), { ok: false, error: 'unsupported_action' })
    }
    assert.deepEqual(actions, [])
    const allowed = ['sidebar.left.toggle', 'view.tasks', 'sidebar.search.toggle']
    for (const action of allowed) {
      const response = await post({ action })
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), { ok: true, action })
    }
    assert.deepEqual(actions, allowed)
  } finally {
    await bridge.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('SSE sends full assets per new client, omits unchanged data, and resends changed or removed images', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bcc-bridge-assets-'))
  const assets: Record<string, string> = { a: 'data:image/png;base64,AA==', b: 'data:image/png;base64,BB==' }
  const snapshot = {
    groups: [], soloBots: [], customGroups: [], hosts: [], warnings: [],
    counts: { all: 0, working: 0, waiting: 0, idle: 0, paused: 0 },
    avatarAssets: assets, updatedAt: 1
  }
  const bridge = await startLocalBridge({
    getSnapshot: async () => snapshot,
    openChat: async () => ({ ok: false }),
    openGroupChat: async () => ({ ok: false, targetType: 'group' }),
    listChats: async () => ({ ok: true, chats: [] }),
    getActiveWorkspaceId: () => 'folder:current'
  }, { discoveryFile: join(dir, 'bridge.json') })
  const ac = new AbortController()
  const get = (path: string) => fetch(`http://127.0.0.1:${bridge.port}${path}`, {
    headers: { Authorization: `Bearer ${bridge.token}` }, signal: ac.signal
  })
  async function subscribe(bootstrap = false) {
    const response = await get(bootstrap ? '/events?snapshot=1' : '/events')
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    return async () => {
      while (true) {
        const end = buffer.indexOf('\n\n')
        if (end < 0) {
          const chunk = await reader.read()
          assert.ok(!chunk.done)
          buffer += decoder.decode(chunk.value, { stream: true })
          continue
        }
        const frame = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        if (frame.startsWith(':')) continue
        assert.ok(frame.startsWith('event: snapshot\ndata: '))
        return JSON.parse(frame.split('\ndata: ')[1]).snapshot
      }
    }
  }
  const push = () => bridge.broadcast('snapshot', { snapshot, activeWorkspaceId: 'folder:current' })
  const timeout = setTimeout(() => ac.abort(), 4000)
  try {
    const first = await subscribe(true)
    const full = await first()
    assert.deepEqual(full.avatarAssets, assets)
    assert.ok(/^[a-f0-9]{64}$/.test(full.avatarAssetsHash))
    const second = await subscribe()
    snapshot.avatarAssets = { b: assets.b, a: assets.a }
    push()
    const delta = await first()
    assert.equal('avatarAssets' in delta, false)
    assert.equal(delta.avatarAssetsHash, full.avatarAssetsHash)
    assert.deepEqual((await second()).avatarAssets, assets)
    const http = await (await get('/snapshot')).json() as { snapshot: typeof snapshot }
    assert.deepEqual(http.snapshot.avatarAssets, assets)
    const cached = await (await get('/snapshot?avatarAssetsHash=' + full.avatarAssetsHash)).json() as { snapshot: typeof snapshot }
    assert.equal('avatarAssets' in cached.snapshot, false)
    for (const updated of [{ ...assets, a: 'data:image/png;base64,CC==' }, {}]) {
      snapshot.avatarAssets = updated
      push()
      for (const next of [first, second]) {
        const changed = await next()
        assert.ok(changed.avatarAssetsHash !== full.avatarAssetsHash)
        assert.deepEqual(changed.avatarAssets, updated)
      }
    }
    push()
    assert.equal('avatarAssets' in (await first()), false)
    assert.equal('avatarAssets' in (await second()), false)
  } finally {
    clearTimeout(timeout)
    ac.abort()
    await bridge.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('startup and status never open the app, concurrent cold clicks share one expanded launch and allow retry', async () => {
  const launches: string[][] = []
  const worker = await mountWorker({
    default: (orca: OrcaWorkerApi) => activateWithDeps(orca, {
      enablePolling: false,
      findFloatApp: async () => '/fixture.app',
      launchFloatApp: async (args) => {
        launches.push(args)
        await new Promise((resolve) => setImmediate(resolve))
        return { ok: launches.length > 1 }
      }
    }),
    deactivate
  })
  try {
    assert.deepEqual(await worker.request('bots.floatWindowStatus'), { connected: false })
    assert.deepEqual(launches, [])
    const open = () => worker.request('bots.openFloatWindow')
    assert.deepEqual(await Promise.all([open(), open()]), [{ ok: false }, { ok: false }])
    assert.deepEqual(launches, [['--mode', 'float']])
    assert.deepEqual(await open(), { ok: true })
    assert.deepEqual(launches, [['--mode', 'float'], ['--mode', 'float']])
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('only a live float SSE connection receives expand and drives sidebar status from first connect to last close', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bcc-float-control-'))
  const discoveryFile = join(dir, 'bridge.json')
  const launches: string[][] = []
  const worker = await mountWorker({
    default: (orca: OrcaWorkerApi) => activateWithDeps(orca, {
      enablePolling: false,
      enableLocalBridge: true,
      bridgeDiscoveryFile: discoveryFile,
      findFloatApp: async () => '/fixture.app',
      launchFloatApp: async (args) => {
        launches.push(args)
        return { ok: true, appPath: '/Applications/Bot指挥台小窗.app' }
      }
    }),
    deactivate
  })
  const controllers: AbortController[] = []
  const timeout = setTimeout(() => controllers.forEach((ac) => ac.abort()), 5000)
  try {
    const status = () => worker.request('bots.floatWindowStatus')
    const open = () => worker.request('bots.openFloatWindow')
    assert.deepEqual(await status(), { connected: false })
    assert.deepEqual(launches, [])
    const cold = await open()
    assert.equal(cold.appPath, '/Applications/Bot指挥台小窗.app')
    assert.deepEqual(launches, [['--mode', 'float']])
    const info = JSON.parse(await readFile(discoveryFile, 'utf8')) as BridgeDiscoveryInfo
    const url = `http://127.0.0.1:${info.port}`
    const headers = { Authorization: `Bearer ${info.token}`, Connection: 'close' }
    async function subscribe(query: string) {
      const ac = new AbortController()
      controllers.push(ac)
      const response = await fetch(url + '/events' + query, { headers, signal: ac.signal })
      const reader = response.body!.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      const read = async () => {
        while (!buffer.includes('\n\n')) {
          const chunk = await reader.read()
          assert.ok(!chunk.done)
          buffer += decoder.decode(chunk.value, { stream: true })
        }
        const end = buffer.indexOf('\n\n')
        const frame = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        return frame
      }
      assert.equal(await read(), ': connected')
      return { read, close: () => ac.abort() }
    }

    const observer = await subscribe('')
    assert.equal((await status()).phase, 'opening')
    assert.equal((await status()).connected, false)
    await open()
    assert.equal(launches.length, 2)
    const first = await subscribe('?client=float')
    const second = await subscribe('?client=float')
    assert.deepEqual(await status(), { connected: true })
    assert.deepEqual(await open(), { ok: true, via: 'control' })
    const frame = 'event: control\ndata: {"action":"expand"}'
    assert.equal(await first.read(), frame)
    assert.equal(await second.read(), frame)
    first.close()
    await worker.emit('workspace.changed', {
      context: { workspaceId: 'folder:test', branch: '', displayName: 'test', terminals: [] }
    })
    // Generic SSE observers did not intercept or receive window controls.
    assert.ok((await observer.read()).startsWith('event: workspace'))
    assert.ok((await second.read()).startsWith('event: workspace'))
    assert.deepEqual(await open(), { ok: true, via: 'control' })
    assert.equal(await second.read(), frame)
    assert.equal(launches.length, 2)
    second.close()
    for (let i = 0; i < 100 && (await status()).connected; ++i) {
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.deepEqual(await status(), { connected: false })
    const health = await (await fetch(url + '/health', { headers })).json() as { floatConnected: boolean }
    assert.equal(health.floatConnected, false)
    assert.equal(worker.posts.filter(p => (p.payload as { phase?: string }).phase === 'opening').length, 2)
    assert.deepEqual(worker.posts.filter(p => !(p.payload as { phase?: string }).phase).map(({ event, payload }) => [event, payload]), [
      ['bots.floatWindowChanged', { connected: true }],
      ['bots.floatWindowChanged', { connected: false }]
    ])
    await open()
    assert.equal(launches.length, 3)
    assert.deepEqual(worker.refusals, [])
  } finally {
    clearTimeout(timeout)
    controllers.forEach((ac) => ac.abort())
    await worker.deactivate()
    await rm(dir, { recursive: true, force: true })
  }
})

test('worker integrates local bridge, tracks activeWorkspaceId, and handles bots.openFloatWindow', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bcc-worker-bridge-'))
  const discoveryFile = join(dir, 'bridge.json')
  let launched = 0

  const worker = await mountWorker(
    {
      default: (orca: OrcaWorkerApi) =>
        activateWithDeps(orca, {
          enablePolling: false,
          enableLocalBridge: true,
          bridgeDiscoveryFile: discoveryFile,
          findFloatApp: async () => '/fixture.app',
          launchFloatApp: async () => {
            launched += 1
            return { ok: true, appPath: '/Applications/Bot指挥台小窗.app' }
          },
          readLocalIdentities: async () => [{ id: 'bot-1', name: 'Demo开发' }],
          readLocalBotMeta: async () => ({ byId: new Map(), byName: new Map() }),
          readMascotAssets: async () => new Map(),
          readDbBotGroups: async () => ['g-live', 'g-other'].map((id, i) => ({
            id: `db:${id}`,
            rawId: id,
            name: `Demo团队${i + 1}`,
            icon: '👥',
            host: 'local',
            folder: 'group-demo',
            folderWorkspaceId: `grp-ws-${i + 1}`,
            memberKeys: ['bot-1'],
            memberSessions: [],
            latestPreview: null,
            latestAuthor: null,
            lastActivityAt: null
          })),
          runOrcaCli: async (args) => {
            if (args[0] === 'bot' && args[1] === 'list') {
              return JSON.stringify({
                ok: true,
                result: { bots: [{ id: 'bot-1', name: 'Demo开发', agent: 'codex', paused: false }] }
              })
            }
            return JSON.stringify({ ok: true, result: { worktrees: [
              { bot: 'Demo开发', botHome: true, hostId: 'local', worktreeId: 'folder:bot-ws-1' }
            ] } })
          }
        }),
      deactivate
    },
    {
      host: mockHost({
        results: {
          'agents.list': { agents: [] },
          'statusBar.update': { ok: true },
          'workspace.open': { opened: true }
        }
      })
    }
  )

  try {
    // Wait briefly for async bridge startup to write discovery file
    let info: BridgeDiscoveryInfo | null = null
    for (let i = 0; i < 40; i++) {
      try {
        info = JSON.parse(await readFile(discoveryFile, 'utf8')) as BridgeDiscoveryInfo
        break
      } catch {
        await new Promise((r) => setTimeout(r, 25))
      }
    }
    assert.ok(info && info.port > 0 && info.token.length >= 32)

    const floatRes = await worker.request('bots.openFloatWindow', undefined)
    assert.equal(floatRes.ok, true)
    assert.equal(launched, 1)

    const data = await fetch(`http://127.0.0.1:${info.port}/snapshot`, {
      headers: { Authorization: `Bearer ${info.token}` }
    })
    const { snapshot } = await data.json() as { snapshot: BotsSnapshot }
    assert.equal(snapshot.counts.all, 1)
    assert.equal(snapshot.soloBots.length, 0)
    assert.deepEqual(snapshot.groups.map((g) => g.botIds), [['bot-1'], ['bot-1']])
    for (const group of snapshot.groups) {
      assert.deepEqual(group.bots[0].groupIds, ['db:g-live', 'db:g-other'])
      assert.deepEqual(group.bots[0].groupNames, ['Demo团队1', 'Demo团队2'])
    }

    const res = await fetch(`http://127.0.0.1:${info.port}/open-group`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${info.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ targetType: 'group', groupId: 'db:g-live', folderWorkspaceId: 'grp-ws-1' })
    })
    assert.equal(res.status, 200)
    const body = await res.json() as { ok: boolean; workspaceId: string }
    assert.equal(body.ok, true)
    assert.equal(body.workspaceId, 'folder:grp-ws-1')
    assert.deepEqual(worker.host.callsOf('workspace.open'), [{ workspaceId: 'folder:grp-ws-1' }])
    const request = async (folderWorkspaceId: string) => {
      const response = await fetch(`http://127.0.0.1:${info.port}/open-chat`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${info.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetType: 'bot', host: 'local', botId: 'bot-1', botName: 'Demo开发', folderWorkspaceId })
      })
      return response.json() as Promise<{ ok: boolean; workspaceId?: string; code?: string; activeWorkspaceId?: string }>
    }
    assert.equal((await request('grp-ws-1')).code, 'workspace_mismatch')
    const bot = await request('bot-ws-1')
    assert.equal(bot.ok, true)
    assert.equal(bot.workspaceId, 'folder:bot-ws-1')
    await worker.emit('workspace.changed', {
      context: { workspaceId: 'folder:bot-ws-1', branch: '', displayName: 'Demo开发', terminals: [] }
    })
    const health = await fetch(`http://127.0.0.1:${info.port}/health`, {
      headers: { Authorization: `Bearer ${info.token}` }
    })
    assert.equal(((await health.json()) as { activeWorkspaceId: string }).activeWorkspaceId, 'folder:bot-ws-1')
    assert.deepEqual(worker.host.callsOf('workspace.open'), [{ workspaceId: 'folder:grp-ws-1' }, { workspaceId: 'folder:bot-ws-1' }])
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    await rm(dir, { recursive: true, force: true })
  }
})

test('first explicit click starts one background build, reports failure and supports retry, worker destruction prevents launch', async () => {
  let attempts = 0
  let launches = 0
  let settle: (value: string) => void = () => {}
  let reject: (reason: Error) => void = () => {}
  let signal: AbortSignal | undefined
  const mount = () => mountWorker({
    default: (orca: OrcaWorkerApi) => activateWithDeps(orca, {
      enablePolling: false,
      findFloatApp: async () => null,
      buildFloatApp: async options => {
        attempts++
        signal = options?.signal
        options?.progress?.('小窗构建中…')
        return new Promise<string>((resolve, fail) => { settle = resolve; reject = fail })
      },
      launchFloatApp: async (args, path) => {
        launches++
        assert.deepEqual(args, ['--mode', 'float'])
        assert.equal(path, '/cache/app')
        return { ok: true }
      }
    }),
    deactivate
  })
  const worker = await mount()
  const open = () => worker.request('bots.openFloatWindow')
  const status = () => worker.request('bots.floatWindowStatus')
  const tick = () => new Promise(resolve => setImmediate(resolve))
  try {
    assert.deepEqual(await status(), { connected: false })
    assert.equal(attempts, 0)
    const result = await Promise.all([open(), open()])
    assert.deepEqual(result.map(r => r.via), ['building', 'building'])
    assert.equal((await status()).phase, 'building')
    await open()
    assert.equal(attempts, 1)
    reject(Error('private diagnostic'))
    await tick()
    assert.equal((await status()).phase, 'failed')
    assert.ok(!(await status()).message?.includes('private'))
    assert.equal(launches, 0)
    await open()
    assert.equal(attempts, 2)
    settle('/cache/app')
    await tick()
    assert.equal(launches, 1)
    assert.equal((await status()).phase, 'opening')
  } finally { await worker.deactivate() }
  const disposed = await mount()
  await disposed.request('bots.openFloatWindow')
  await disposed.deactivate()
  assert.ok(signal?.aborted)
  settle('/cache/app')
  await tick()
  assert.equal(launches, 1)
})

test('local bridge POST /pinned enforces auth and Origin, updates worker storage, and broadcasts snapshot to sidebar and SSE', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bcc-bridge-pinned-'))
  const discoveryFile = join(dir, 'bridge.json')
  const worker = await mountWorker(
    {
      default: (orca: OrcaWorkerApi) =>
        activateWithDeps(orca, {
          enablePolling: false,
          enableLocalBridge: true,
          bridgeDiscoveryFile: discoveryFile,
          readLocalIdentities: async () => [{ id: 'b1', name: '甲' }, { id: 'b2', name: '乙' }],
          readLocalBotMeta: async () => ({ byId: new Map(), byName: new Map() }),
          readMascotAssets: async () => new Map(),
          readDbBotGroups: async () => [
            {
              id: 'db:g1', rawId: 'g1', name: '一组', icon: '👥', host: 'local',
              folder: null, folderWorkspaceId: 'ws-1', memberKeys: ['b1'], memberSessions: [],
              latestPreview: null, latestAuthor: null, lastActivityAt: null
            },
            {
              id: 'db:g2', rawId: 'g2', name: '二组', icon: '👥', host: 'local',
              folder: null, folderWorkspaceId: 'ws-2', memberKeys: [], memberSessions: [],
              latestPreview: null, latestAuthor: null, lastActivityAt: null
            }
          ],
          runOrcaCli: async (args) => {
            if (args[0] === 'bot' && args[1] === 'list') {
              return JSON.stringify({
                ok: true,
                result: {
                  bots: [
                    { id: 'b1', name: '甲', agent: 'codex', paused: false },
                    { id: 'b2', name: '乙', agent: 'claude', paused: false }
                  ]
                }
              })
            }
            return JSON.stringify({ ok: true, result: { worktrees: [] } })
          }
        }),
      deactivate
    },
    {
      host: mockHost({
        results: { 'agents.list': { agents: [] }, 'statusBar.update': { ok: true } }
      })
    }
  )

  const ac = new AbortController()
  const timeout = setTimeout(() => ac.abort(), 5000)
  try {
    let info: BridgeDiscoveryInfo | null = null
    for (let i = 0; i < 40; i++) {
      try {
        info = JSON.parse(await readFile(discoveryFile, 'utf8')) as BridgeDiscoveryInfo
        break
      } catch {
        await new Promise((r) => setTimeout(r, 25))
      }
    }
    assert.ok(info)
    const baseUrl = `http://127.0.0.1:${info.port}`

    // Unauthenticated & Origin-bearing requests rejected
    assert.equal((await fetch(`${baseUrl}/pinned`, { method: 'POST', body: '{}' })).status, 401)
    assert.equal((await fetch(`${baseUrl}/pinned`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${info.token}`, Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'group', key: 'db:g2', action: 'pin' })
    })).status, 403)

    // Subscribe to SSE before pinning
    const sse = await fetch(`${baseUrl}/events?client=float`, {
      headers: { Authorization: `Bearer ${info.token}` },
      signal: ac.signal
    })
    const reader = sse.body!.getReader()
    const decoder = new TextDecoder()
    assert.ok(decoder.decode((await reader.read()).value).includes(': connected'))

    // Pin group g2 via HTTP bridge
    const res = await fetch(`${baseUrl}/pinned`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${info.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'group', key: 'db:g2', action: 'pin' })
    })
    assert.equal(res.status, 200)
    const json = await res.json() as { ok: boolean; pinnedTargets: { groups: string[]; bots: string[] }; snapshot?: BotsSnapshot }
    assert.equal(json.ok, true)
    assert.deepEqual(json.pinnedTargets, { groups: ['db:g2'], bots: [] })
    assert.deepEqual(json.snapshot?.groups.map((g) => g.id), ['db:g2', 'db:g1'])

    // SSE receives updated snapshot with pinnedTargets
    const sseChunk = decoder.decode((await reader.read()).value)
    assert.ok(sseChunk.includes('event: snapshot'))
    assert.ok(sseChunk.includes('"groups":["db:g2"]'))

    // Sidebar also received bots.updated broadcast
    assert.ok(worker.posts.some((p) => p.event === 'bots.updated'))
  } finally {
    clearTimeout(timeout)
    ac.abort()
    await worker.deactivate()
    await rm(dir, { recursive: true, force: true })
  }
})
