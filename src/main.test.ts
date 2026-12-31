// Automated tests for Bot Command Center worker & data parsing logic.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  buildBotsSnapshot,
  findBotHomeFolderWorkspaceId,
  formatStatusBarSummary,
  inferBotStatus,
  parseBotChatsJson,
  parseBotListJson,
  parseBotListText,
  parseDbBotGroups,
  parseUnreachableHostsJson,
  type WorktreeRecord
} from './data'
import type { BotItem } from './protocol'
import { PairedCatalog, type Environment } from './orca-catalog'
import { activateWithDeps, deactivate, readLocalIdentities, restoreRoster, type WorkerDeps } from './main'
import { FIRST_BUILD, FloatBuildError, INSTALL_TOOLS } from './float-build'
import { createAvatarFetcher, resolveBotAvatarUrl, createInitialPanelState, getAllBotsFromSnapshot, getVisibleSections } from './panel-core.js'
import { getGroups, getMiniItems, getNodeSummary, getOtherBots, searchTargets } from '../float/web/core.mjs'

const pairedHost = '192.0.2.42'
const pairedBot = { id: 'bot-b', name: '示例阅读助手', server: { name: pairedHost, on: pairedHost } }
const pairedHome: WorktreeRecord = {
  worktreeId: 'folder:paired-home',
  workspaceKind: 'folder-workspace',
  bot: pairedBot.name,
  botHome: true,
  hostId: 'local',
  environment: { id: 'env-1', name: pairedHost },
  address: { environment: 'env-1', worktree: 'folder:paired-home' }
}
const nativeBot = { id: pairedBot.id, name: pairedBot.name }
const localBot = { id: 'local-id', name: '示例本地' }
const localInput = { targetType: 'bot' as const, host: 'local', botId: localBot.id, botName: localBot.name }
const localHome = { worktreeId: 'folder:here', bot: localBot.name, hostId: 'local', botHome: true }
const scopedReads = [
  ['bot', 'list', '--json', '--environment', pairedHost],
  ['worktree', 'ps', '--json', '--environment', pairedHost]
]
const pairedInput = {
  targetType: 'bot' as const, botId: pairedBot.id, botName: pairedBot.name, host: pairedHost
}

function cliJson(result: unknown): string {
  return JSON.stringify({ ok: true, result })
}

async function mountRoutingWorker(runOrcaCli: WorkerDeps['runOrcaCli'], overrides: Partial<WorkerDeps> = {}, storage = {}) {
  return mountWorker({
    default: (orca: OrcaWorkerApi) => activateWithDeps(orca, {
      enablePolling: false,
      remoteTimeoutMs: 50,
      readLocalBotMeta: async () => ({ byId: new Map(), byName: new Map() }),
      readMascotAssets: async () => new Map(),
      readDbBotGroups: async () => [],
      readLocalIdentities: async () => [localBot],
      runOrcaCli,
      ...overrides
    }),
    deactivate
  }, {
    host: mockHost({ storage, results: {
      'agents.list': { agents: [] },
      'statusBar.update': { ok: true },
      'workspace.open': { opened: true }
    } })
  })
}

async function withWingBridge(check: (
  host: ReturnType<typeof mockHost>, post: (action: string, bearer?: string) => Promise<Response>
) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'bcc-wing-'))
  const file = join(dir, 'bridge.json')
  const worker = await mountRoutingWorker(async () => cliJson({ bots: [], worktrees: [] }),
    { enableLocalBridge: true, bridgeDiscoveryFile: file })
  try {
    let discovery = ''
    for (let i = 0; !discovery && i < 100; i++) {
      discovery = await readFile(file, 'utf8').catch(() => '')
      if (!discovery) await new Promise(resolve => setTimeout(resolve, 10))
    }
    const { port, token } = JSON.parse(discovery)
    const post = (action: string, bearer = token) => fetch('http://127.0.0.1:' + port + '/orca-command', {
      method: 'POST', headers: { Authorization: 'Bearer ' + bearer }, body: JSON.stringify({ action })
    })
    await check(worker.host, post)
  } finally {
    await worker.deactivate()
    await rm(dir, { recursive: true, force: true })
  }
}

test('wing actions reach only commands.run after authentication and never expose internal host errors', async () => {
  await withWingBridge(async (host, post) => {
    host.respond('commands.run', { ran: true })
    assert.equal((await post('view.tasks', 'invalid')).status, 401)
    assert.equal((await post('workspace.rename')).status, 400)
    assert.deepEqual(host.callsOf('commands.run'), [])
    const actions = ['sidebar.left.toggle', 'view.tasks', 'sidebar.search.toggle']
    for (const action of actions) assert.deepEqual(await (await post(action)).json(), { ok: true, action })
    assert.deepEqual(host.callsOf('commands.run'), actions.map(action => ({ action })))
    assert.deepEqual(host.callsOf('project.list'), [])
    host.respond('commands.run', () => { throw new Error('/private/internal') })
    const failure = await (await post('sidebar.left.toggle')).json() as { ok: boolean; message: string }
    assert.equal(failure.ok, false)
    assert.ok(failure.message && !failure.message.includes('/private/internal'))
    assert.equal(host.callsOf('commands.run').length, 4)
    assert.deepEqual(host.callsOf('project.list'), [])
  })
})

test('project tasks distinguish no Git, Settings, and incomplete project data without replaying a command', async () => {
  await withWingBridge(async (host, post) => {
    host.respond('commands.run', () => { throw hostError('unavailable', 'view.tasks cannot run in this view.') })
    const folder = { kind: 'folder', id: 'f', name: 'Folder', path: '/folder', hostId: 'local' }
    const git = { ...folder, kind: 'git', id: 'g', name: 'Git', path: '/git' }
    const needGit = '请先在 Orca 中添加 Git 项目'
    const settings = '请先退出 Orca 设置页面'
    const unknown = '请退出设置并确认已添加 Git 项目'
    const cases = [
      [{ projects: [], truncated: false }, needGit],
      [{ projects: [folder], truncated: false }, needGit],
      [{ projects: [folder, git], truncated: false }, settings],
      [{ projects: [git], truncated: true }, settings],
      [{ projects: [folder], truncated: true }, unknown],
      [{ projects: [{}], truncated: false }, unknown],
      [() => { throw hostError('timeout', '/private/internal') }, unknown]
    ] as const
    for (const [projects, message] of cases) {
      host.respond('project.list', projects)
      assert.deepEqual(await (await post('view.tasks')).json(), { ok: false, message })
    }
    assert.equal(host.callsOf('commands.run').length, cases.length)
    assert.equal(host.callsOf('project.list').length, cases.length)
  })
})

test('project task permission, window and response errors do not suggest adding Git or reconnecting', async () => {
  await withWingBridge(async (host, post) => {
    for (const [code, detail, message] of [
      ['unavailable', 'Orca has no window open to do this in', '请先打开 Orca 主窗口'],
      ['timeout', '/private/internal', 'Orca 响应超时，请稍后重试'],
      ['capability_denied', '/private/internal', '请在 Orca 插件设置中检查指挥台的授权'],
      ['action_failed', '/private/internal', '暂时无法打开项目任务，请回到 Orca 主窗口重试']
    ]) {
      host.respond('commands.run', () => { throw hostError(code, detail) })
      assert.deepEqual(await (await post('view.tasks')).json(), { ok: false, message })
    }
    assert.deepEqual(host.callsOf('project.list'), [])
  })
})

test('status bar refresh retains the original summary with no bridge or launcher', async () => {
  const worker = await mountRoutingWorker(async args => cliJson(args[1] === 'list'
    ? { bots: [localBot] } : { worktrees: [] }), { enableLocalBridge: false })
  try {
    assert.equal(await worker.command('bot-command-center.refresh'), '已刷新 Bot 指挥台：共 1 个 Bot（0 等你处理，0 工作中）')
    const status = worker.host.callsOf('statusBar.update').at(-1) as { id: string; tooltip: string }
    assert.equal(status.id, 'bot-status-summary')
    assert.ok(status.tooltip.includes('点击唤起小窗并刷新') && status.tooltip.includes('共 1 个 Bot'))
    assert.ok(!worker.posts.some(p => p.event === 'bots.floatWindowChanged'))
  } finally { await worker.deactivate() }
})

test('status bar starts one cold launch shared with the sidebar without blocking refresh, even on failure', async () => {
  let launches = 0
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const worker = await mountRoutingWorker(async args => cliJson(args[1] === 'list'
    ? { bots: [localBot] } : { worktrees: [] }), {
    findFloatApp: async () => '/fixture.app',
    launchFloatApp: async (args) => {
      assert.deepEqual(args, ['--mode', 'float'])
      launches++
      await gate
      throw new Error('launch failed')
    }
  })
  try {
    const summary = await worker.command('bot-command-center.refresh')
    assert.ok(String(summary).includes('共 1 个 Bot'))
    assert.equal(launches, 1)
    const sidebar = worker.request('bots.openFloatWindow').catch(() => null)
    release()
    await sidebar
    assert.equal(launches, 1)
    assert.equal((await worker.request('bots.floatWindowStatus')).phase, 'failed')
    assert.ok(worker.posts.some(p => p.event === 'bots.updated'))
  } finally { release(); await worker.deactivate() }
})

test('status bar sends SSE expand before the refreshed snapshot and skips cold launch for a connected panel', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bcc-status-bar-'))
  const file = join(dir, 'bridge.json')
  let lookups = 0
  const worker = await mountRoutingWorker(async args => cliJson(args[1] === 'list'
    ? { bots: [localBot] } : { worktrees: [] }), {
    enableLocalBridge: true, bridgeDiscoveryFile: file,
    findFloatApp: async () => { lookups++; return '/fixture.app' },
    launchFloatApp: async () => ({ ok: false })
  })
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 5000)
  try {
    let discovery = ''
    for (let i = 0; !discovery && i < 100; i++) {
      discovery = await readFile(file, 'utf8').catch(() => '')
      if (!discovery) await new Promise(resolve => setTimeout(resolve, 10))
    }
    const { port, token } = JSON.parse(discovery)
    const response = await fetch(`http://127.0.0.1:${port}/events?client=float`, {
      headers: { Authorization: 'Bearer ' + token }, signal: controller.signal
    })
    const reader = response.body!.getReader()
    assert.ok(String(await worker.command('bot-command-center.refresh')).includes('共 1 个 Bot'))
    const decoder = new TextDecoder()
    let events = ''
    while (!events.includes('event: snapshot')) {
      const part = await reader.read()
      assert.ok(!part.done)
      events += decoder.decode(part.value, { stream: true })
    }
    assert.ok(events.includes('event: control\ndata: {"action":"expand"}'))
    assert.ok(events.indexOf('event: control') < events.indexOf('event: snapshot'))
    assert.equal(lookups, 0)
  } finally {
    clearTimeout(timeout)
    controller.abort()
    await worker.deactivate()
    await rm(dir, { recursive: true, force: true })
  }
})

test('reports missing CLI, read error and confirmed empty roster separately, then recovers on refresh', async () => {
  const marker = '/private/example/secret'
  let fault: string | number | null = 'ENOENT'
  let bots: { name: string; id: string }[] = []
  let lists = 0
  const worker = await mountRoutingWorker(async (args) => {
    if (args[1] === 'list') lists++
    if (fault != null) throw Object.assign(new Error(marker), { code: fault, stderr: marker })
    return cliJson(args[1] === 'list' ? { bots } : { worktrees: [] })
  })
  const read = () => worker.request('bots.snapshot', { force: true })
  const status = () => worker.host.callsOf('statusBar.update').at(-1) as { text: string; tone: string; tooltip: string }
  const missing = await read()
  assert.equal(lists, 1)
  assert.equal(missing.rosterError?.code, 'cli_unavailable')
  assert.equal(status().tone, 'warning')
  assert.ok(status().text.includes('CLI'))
  assert.equal(JSON.stringify(missing).includes(marker), false)
  assert.equal(await worker.command('bot-command-center.refresh'), missing.rosterError?.message)
  assert.equal(worker.posts.at(-1)?.event, 'bots.updated')
  for (fault of ['ETIMEDOUT', 1]) {
    const failed = await read()
    assert.equal(failed.rosterError?.code, 'read_failed')
    assert.ok(failed.rosterError?.message.includes('刷新'))
    assert.ok(status().text.includes('失败'))
    assert.equal(status().tooltip, 'Bot 指挥台：点击唤起小窗并刷新\n' + failed.rosterError?.message)
    assert.equal(JSON.stringify(failed).includes(marker), false)
  }
  fault = null
  const empty = await read()
  assert.equal(empty.rosterError, undefined)
  assert.deepEqual(empty.warnings, [])
  assert.equal(status().text, '0 个 Bot')
  bots = [{ name: '示例', id: 'example' }]
  const recovered = await read()
  assert.equal(recovered.counts.all, 1)
  assert.equal(recovered.rosterError, undefined)
  assert.equal(status().text, '1 个 Bot')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

const until = async (done: () => boolean | undefined) => {
  for (let i = 0; !done() && i < 200; i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(done())
}

test('a restart shows the saved roster at once, while Orca is still starting, and then recovers by itself', async () => {
  let up = false
  let lists = 0
  const run: WorkerDeps['runOrcaCli'] = async args => {
    if (args[1] === 'list') lists++
    if (!up) throw Object.assign(new Error('/private/runtime not ready'), { code: 1 })
    return cliJson(args[1] === 'list' ? { bots: [localBot, pairedBot] } : { worktrees: [] })
  }
  up = true
  const before = await mountRoutingWorker(run)
  await before.request('bots.snapshot', { force: true })
  const saved = before.host.data().storage
  await before.deactivate()
  assert.ok(saved['roster.v1'])
  up = false
  lists = 0
  const worker = await mountRoutingWorker(run, { enablePolling: true, enableLocalBridge: false, rosterRetryMs: [10, 10, 10, 10] }, saved)
  type Shot = { counts: { all: number }; rosterError?: object; rosterStale?: object }
  const shots = () => worker.posts.filter(p => p.event === 'bots.updated').map(p => p.payload as unknown as Shot)
  try {
    const first = await worker.request('bots.snapshot', undefined)
    assert.equal(first.counts.all, 2)
    assert.equal(first.rosterError, undefined)
    assert.ok(first.rosterStale)
    await until(() => lists >= 4) // JSON, then text, twice
    up = true
    await until(() => shots().length > 0 && !shots().at(-1)!.rosterStale)
    assert.ok(shots().every(s => s.counts.all === 2 && !s.rosterError), 'never blank, never an error page')
    assert.ok(!JSON.stringify(worker.posts).includes('/private'))
  } finally { await worker.deactivate() }
})

test('a first start with nothing saved retries within seconds and clears its error alone', async () => {
  let failures = 2
  const worker = await mountRoutingWorker(async args => {
    if (args[1] === 'list' && failures > 0) { if (args.includes('--json')) failures--; throw Object.assign(new Error('x'), { killed: true }) }
    return cliJson(args[1] === 'list' ? { bots: [localBot] } : { worktrees: [] })
  }, { enablePolling: true, enableLocalBridge: false, rosterRetryMs: [10, 10] })
  try {
    assert.match((await worker.request('bots.snapshot', undefined)).rosterError!.message, /自动重试/)
    await until(() => (worker.posts.filter(p => p.event === 'bots.updated').at(-1)?.payload as { counts?: { all: number } })?.counts?.all === 1)
    assert.equal((await worker.request('bots.snapshot', undefined)).rosterError, undefined)
  } finally { await worker.deactivate() }
})

test('one failed read keeps the Bots on screen, and a slow node never delays opening the panel', async () => {
  let now = 1_000_000
  let mode: 'ok' | 'fail' | 'hang' = 'ok'
  let release = () => {}
  const worker = await mountRoutingWorker(async args => {
    if (args[1] === 'list' && mode === 'fail') throw Object.assign(new Error('x'), { killed: true })
    if (args[1] === 'list' && mode === 'hang') await new Promise<void>(resolve => { release = resolve })
    return cliJson(args[1] === 'list' ? { bots: [localBot] } : { worktrees: [localHome] })
  }, { now: () => now })
  try {
    const good = await worker.request('bots.snapshot', { force: true })
    mode = 'fail'
    const kept = await worker.request('bots.snapshot', { force: true })
    assert.deepEqual([kept.counts.all, kept.rosterError, kept.rosterStale], [1, undefined, { at: 1_000_000 }])
    assert.equal(kept.soloBots[0].folderWorkspaceId, good.soloBots[0].folderWorkspaceId)
    mode = 'hang'
    now += 60_000
    const started = Date.now()
    assert.equal((await worker.request('bots.snapshot', undefined)).counts.all, 1)
    assert.ok(Date.now() - started < 200)
    mode = 'ok'
    release()
    await until(() => !(worker.posts.filter(p => p.event === 'bots.updated').at(-1)?.payload as { rosterStale?: object } | undefined)?.rosterStale)
  } finally { release(); await worker.deactivate() }
})

test('a switched-off computer does not hold up the live rooms, and its late answer is used once', async () => {
  const peer = { id: 'peer', name: 'Mac mini', pairingRevision: 1 }
  let lists = 0
  let slow: () => void = () => {}
  const waits = { cli: false }
  const bots = [localBot, { id: 'm', name: '成员', server: { name: peer.name, on: peer.name } }]
  const worker = await mountRoutingWorker(async args => {
    if (args[0] === 'environment') return cliJson({ environments: [peer, { id: 'air', name: 'Air', pairingRevision: 1 }] })
    if (args[0] === 'bot') {
      lists++
      if (waits.cli) await new Promise<void>(resolve => { slow = resolve })
      return cliJson({ bots: waits.cli ? [...bots, { id: 'new', name: '新来的' }] : bots, unreachable: ['Air'] })
    }
    return cliJson({ worktrees: args.includes('--environment') ? [{ worktreeId: 'folder:room', hostId: 'local' }] : [localHome] })
  }, { patienceMs: 30, catalog: new PairedCatalog({ lists: async t => t.id === 'air' ? new Promise(() => {}) : {
    groups: [{ id: 'g', name: '精读项目', folderWorkspaceId: 'room', members: [{ botId: 'm' }] }], bots: [{ id: 'm' }]
  }, avatar: async () => null }) })
  try {
    assert.equal((await worker.request('bots.snapshot', { force: true })).counts.all, 2)
    waits.cli = true
    lists = 0
    const started = Date.now()
    const quick = await worker.request('bots.snapshot', { force: true })
    assert.ok(Date.now() - started < 500)
    assert.deepEqual([quick.counts.all, quick.groups[0].canOpenGroupChat, quick.rosterStale], [2, true, undefined])
    assert.ok(!quick.hosts.some(h => h.catalogNotice), 'still reading is not a failure')
    slow()
    await until(() => (worker.posts.filter(p => p.event === 'bots.updated').at(-1)?.payload as { counts?: { all: number } })?.counts?.all === 3)
    await new Promise(resolve => setTimeout(resolve, 250))
    assert.equal(lists, 1, 'one slow read, one follow-up, no loop')
  } finally { slow(); await worker.deactivate() }
})

test('a saved roster is checked before use', () => {
  assert.equal(restoreRoster(null), null)
  assert.equal(restoreRoster({ version: 2, bots: [localBot] }), null)
  assert.equal(restoreRoster({ version: 1, bots: [{ id: 'a', name: 'x', host: '--bad' }, { id: 1 }, null] }), null)
  assert.deepEqual(restoreRoster({ version: 1, bots: [{ id: 'a', name: 'x', host: 'local', extra: 1 }], unreachableHosts: ['m', 3] }), {
    bots: [{ id: 'a', name: 'x', host: 'local', hostLabel: 'local', agent: 'unknown', specialty: '', paused: false, chatsCount: 1, hasHomeChat: true }],
    unreachableHosts: ['m'] })
})

test('rejects unrecognized legacy output, but accepts a real text roster, explicit empty list and offline peer', async () => {
  let output = 'unexpected output'
  const worker = await mountRoutingWorker(async (args) => {
    if (args[0] === 'worktree') return cliJson({ worktrees: [] })
    return args.includes('--json') ? 'unsupported flag' : output
  })
  const read = () => worker.request('bots.snapshot', { force: true })
  assert.equal((await read()).rosterError?.code, 'read_failed')
  output = '"bot:示例" (claude)  id address: bot:example'
  assert.equal((await read()).counts.all, 1)
  output = 'No bots.'
  const empty = await read()
  assert.equal(empty.counts.all, 0)
  assert.equal(empty.rosterError, undefined)
  output += '\n\n"test-node": not reachable now, so its bots aren\'t listed.'
  const offline = await read()
  assert.equal(offline.rosterError, undefined)
  assert.deepEqual(offline.unreachableHosts, ['test-node'])
  assert.ok(String(await worker.command('bot-command-center.refresh')).includes('离线'))
  await worker.deactivate()
})

test('does not downgrade a failed or malformed structured roster to a zero count', async () => {
  let json = ''
  let textReads = 0
  const worker = await mountRoutingWorker(async (args) => {
    if (args[0] === 'worktree') return cliJson({ worktrees: [] })
    if (args.includes('--json')) return json
    textReads++
    return 'No bots.'
  })
  for (json of ['{"ok":false}', '{}', cliJson({ bots: [null, {}] })]) {
    const snapshot = await worker.request('bots.snapshot', { force: true })
    assert.equal(snapshot.rosterError?.code, 'read_failed')
  }
  assert.equal(textReads, 0)
  json = cliJson({ bots: [], unreachable: [pairedHost] })
  const snapshot = await worker.request('bots.snapshot', { force: true })
  assert.equal(snapshot.rosterError, undefined)
  assert.ok(snapshot.hosts[0].unreachable)
  assert.equal((worker.host.callsOf('statusBar.update').at(-1) as { text: string }).text, '有节点离线')
  await worker.deactivate()
})

test('retains visible Bots when status or one peer fails and never replays a failed focus', async () => {
  const local = { id: 'local-id', name: '示例本地' }
  const marker = '/private/example/failed'
  const opens: string[][] = []
  let code: string | number = 'ETIMEDOUT'
  const worker = await mountRoutingWorker(async (args) => {
    if (args[1] === 'list') return cliJson({ bots: [local, pairedBot], unreachable: [pairedHost] })
    if (args[1] === 'ps') throw new Error(marker)
    if (args[2] !== 'open') return cliJson({ chats: [{ id: 'home', home: true }] })
    opens.push(args)
    throw Object.assign(new Error(marker), { code })
  })
  const snapshot = await worker.request('bots.snapshot', { force: true })
  assert.equal(snapshot.rosterError, undefined)
  assert.equal(snapshot.counts.all, 2)
  assert.equal(snapshot.soloBots.find(b => b.host === 'local')?.hostUnreachable, false)
  assert.equal(snapshot.soloBots.find(b => b.host === pairedHost)?.hostUnreachable, true)
  assert.equal(JSON.stringify(snapshot.warnings).includes(marker), false)
  for (code of ['ETIMEDOUT', 1]) {
    const before = opens.length
    const res = await worker.request('bots.openChat', { targetType: 'bot', botId: local.id, botName: local.name })
    assert.equal(res.code, 'open_failed')
    assert.equal(res.message?.includes(marker), false)
    assert.equal(opens.length, before + 1)
    assert.deepEqual(opens.at(-1), ['bot', 'chats', 'open', 'home', '--bot', local.id, '--focus', '--json'])
  }
  assert.equal(worker.host.callsOf('workspace.open').length, 0)
  await worker.deactivate()
})

test('reads real bot.json identities, opens the cached local Home and refuses deleted, replaced or renamed Bots', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bcc-identities-'))
  for (const slug of ['example-2', 'old', 'invalid']) await mkdir(join(dir, slug))
  const path = join(dir, 'example-2', 'bot.json')
  await writeFile(path, JSON.stringify(localBot))
  await writeFile(join(dir, 'old', 'bot.json'), JSON.stringify({ ...localBot, id: 'inactive' }))
  await writeFile(join(dir, 'invalid', 'bot.json'), '{')
  const calls: string[][] = []
  const worker = await mountRoutingWorker(async (args) => {
    calls.push(args)
    return cliJson(args[1] === 'list' ? { bots: [localBot] } : { worktrees: [localHome] })
  }, { readLocalIdentities: () => readLocalIdentities(dir) })
  try {
    await worker.request('bots.snapshot', { force: true })
    calls.length = 0
    for (const input of [localInput, { ...localInput, folderWorkspaceId: 'folder:here' }]) {
      const res = await worker.request('bots.openChat', input)
      assert.deepEqual(res, { ok: true, targetType: 'bot', workspaceId: 'folder:here' })
    }
    for (const hint of ['other', 'folder:bot-group-member-internal', 'folder:folder:here', '']) {
      assert.equal((await worker.request('bots.openChat', { ...localInput, folderWorkspaceId: hint })).code, 'workspace_mismatch')
    }
    for (const replacement of [{ ...localBot, id: 'new-id' }, { ...localBot, name: '改名' }, null]) {
      if (replacement) await writeFile(path, JSON.stringify(replacement))
      else await rm(path)
      for (const input of [localInput, { ...localInput, targetType: 'chat' as const, chatId: 'history' }]) {
        assert.equal((await worker.request('bots.openChat', input)).code, 'missing_bot')
      }
    }
    assert.deepEqual(worker.host.callsOf('workspace.open'), [{ workspaceId: 'folder:here' }, { workspaceId: 'folder:here' }])
    assert.deepEqual(calls, [])
  } finally {
    await worker.deactivate()
    await rm(dir, { recursive: true, force: true })
  }
})

test('falls back only to scoped chats for a missing or refused local Home and focuses the exact history tab', async () => {
  let homes = [localHome]
  const calls: string[][] = []
  const worker = await mountRoutingWorker(async (args) => {
    calls.push(args)
    if (args[1] === 'list') return cliJson({ bots: [localBot] })
    if (args[1] === 'ps') return cliJson({ worktrees: homes })
    if (args[2] === 'open') return cliJson({ focused: true, chatId: args[3] })
    return cliJson({ chats: [{ id: 'home', home: true }, { id: 'history' }] })
  })
  worker.host.respond('workspace.open', { opened: false })
  for (const scenario of ['cold', 'not-opened', 'history', 'missing']) {
    if (scenario === 'missing') homes = []
    if (scenario !== 'cold') await worker.request('bots.snapshot', { force: true })
    calls.length = 0
    const input = scenario === 'history' ? { ...localInput, targetType: 'chat' as const, chatId: 'history' } : localInput
    const chatId = scenario === 'history' ? 'history' : 'home'
    assert.deepEqual(await worker.request('bots.openChat', input), { ok: true, targetType: input.targetType, chatId })
    assert.deepEqual(calls, [
      ['bot', 'chats', '--bot', localBot.id, '--json'],
      ['bot', 'chats', 'open', chatId, '--bot', localBot.id, '--focus', '--json']
    ])
  }
  assert.deepEqual(worker.host.callsOf('workspace.open'), [{ workspaceId: 'folder:here' }])
  await worker.deactivate()
})

test('keeps a bounded, node-only roster deadline for remote history and never falls back on timeout', async () => {
  const calls: { args: string[]; limit?: number }[] = []
  const worker = await mountRoutingWorker(async (args, limit) => {
    calls.push({ args, limit })
    return new Promise<string>(() => {})
  })
  const result = await worker.request('bots.openChat', { ...pairedInput, targetType: 'chat', chatId: 'history' })
  assert.equal(result.code, 'open_failed')
  assert.deepEqual(calls, [{ args: scopedReads[0], limit: 50 }])
  assert.equal(worker.host.callsOf('workspace.open').length, 0)
  await worker.deactivate()
})

test('coalesces workspace changes without a full refresh and reuses the current snapshot for 10s', async () => {
  let now = 10000
  const calls: string[][] = []
  const worker = await mountRoutingWorker(async (args) => {
    calls.push(args)
    return cliJson(args[1] === 'list' ? { bots: [localBot] } : { worktrees: [localHome] })
  }, { now: () => now })
  await worker.request('bots.snapshot', { force: true })
  calls.length = 0
  for (const workspaceId of ['folder:here', 'folder:there', 'folder:there']) {
    await worker.emit('workspace.changed', { context: { workspaceId, branch: '', displayName: 'test', terminals: [] } })
  }
  await new Promise((r) => setTimeout(r, 210))
  now += 9999
  const snap = await worker.request('bots.snapshot', { force: false })
  assert.equal(snap.activeWorkspaceId, 'folder:there')
  assert.deepEqual(calls, [])
  assert.deepEqual(worker.posts, [])
  now += 1
  await worker.request('bots.snapshot', { force: false })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(calls.filter((args) => args[1] === 'list').length, 1)
  await worker.deactivate()
})

test('requires a unique, addressable botHome on the exact node, never a child or group folder', () => {
  const identity = { id: pairedBot.id, name: pairedBot.name, host: pairedHost }
  const otherHost = { ...pairedHome, environment: { name: 'other' }, worktreeId: 'folder:other' }
  const child = { ...pairedHome, botHome: false, worktreeId: 'folder:child' }
  assert.equal(findBotHomeFolderWorkspaceId(identity, [otherHost, child, pairedHome]), 'paired-home')
  assert.equal(findBotHomeFolderWorkspaceId(identity, [otherHost, child]), null)
  assert.equal(findBotHomeFolderWorkspaceId(identity, [pairedHome, { ...pairedHome, bot: '同 ID 的其他 Bot' }]), null)
  assert.equal(findBotHomeFolderWorkspaceId(identity, [pairedHome, { ...pairedHome, worktreeId: 'folder:two' }]), null)
  for (const invalid of [
    { sourceHost: 'local' }, { environment: { id: 'local', name: 'local' } },
    { hostId: 'runtime:someone-else' }, { botId: 'different-bot' }, { bot: '示例阅读助手2' },
    { isArchived: true }, { botHome: false }, { workspaceKind: 'worktree' },
    { address: null }, { addressUnavailable: 'duplicate-folder-id' },
    { address: { worktree: 'folder:other' } }, { address: { environment: 'env-2', worktree: pairedHome.worktreeId } },
    { folderWorkspaceId: 'other' }, { worktreeId: 'folder:' }, { worktreeId: 'folder:folder:id' },
    { worktreeId: 'folder:bot-group-member-1' }, { worktreeId: 'repo::/folder' }
  ]) {
    assert.equal(findBotHomeFolderWorkspaceId(identity, [{ ...pairedHome, ...invalid }]), null)
  }
  assert.equal(findBotHomeFolderWorkspaceId(identity, [{
    ...pairedHome, worktreeId: undefined, folderWorkspaceId: 'paired-home', botId: pairedBot.id
  }]), 'paired-home')
  assert.deepEqual(parseUnreachableHostsJson(cliJson({ unreachable: ['Node A', { name: 'Node A' }, { on: 'Node B' }, '', 'local'] })), ['Node A', 'Node B'])
})

test('fetches once per reachable node, isolates timeouts and preserves local and offline state', async () => {
  const calls: string[] = []
  const local = { name: pairedBot.name, id: 'same-name-local' }
  const worker = await mountRoutingWorker(async (args, timeout) => {
    const node = args.includes('--environment') ? args[args.indexOf('--environment') + 1] : 'local'
    if (args[1] === 'list') return cliJson({
      bots: [
        local, pairedBot, { ...pairedBot, id: 'no-home', name: '无主工作区' },
        { ...pairedBot, id: 'offline', server: { on: 'env-offline', name: 'Offline Node' } },
        { ...pairedBot, id: 'timeout', server: { on: 'slow' } },
        { ...pairedBot, id: 'failure', server: { on: 'broken' } }
      ],
      unreachable: [{ name: 'Offline Node' }, { name: 'empty-node' }]
    })
    calls.push(node)
    if (node === 'local') return cliJson({ worktrees: [{
      bot: local.name, hostId: 'local', botHome: true, worktreeId: 'folder:here', agents: [{ state: 'waiting' }]
    }] })
    assert.equal(timeout, 50)
    if (node === 'slow') return new Promise<string>(() => {})
    if (node === 'broken') throw new Error('connection refused')
    return cliJson({ worktrees: [{ ...pairedHome, agents: [{ state: 'working' }] }] })
  })
  const snapshot = await worker.request('bots.snapshot', { force: true })
  assert.deepEqual(calls.sort(), [pairedHost, 'broken', 'local', 'slow'].sort())
  assert.deepEqual(snapshot.unreachableHosts?.sort(), ['empty-node', 'env-offline'])
  assert.ok(snapshot.hosts.some((h) => h.id === 'empty-node' && h.unreachable && h.count === 0))
  assert.ok(snapshot.hosts.some((h) => h.id === 'env-offline' && h.unreachable && h.count === 1))
  const byId = (id: string) => snapshot.soloBots.find((bot) => bot.id === id)
  assert.equal(byId(local.id)?.status, 'waiting')
  assert.equal(byId(local.id)?.folderWorkspaceId, 'here')
  assert.equal(byId(pairedBot.id)?.status, 'working')
  assert.equal(byId(pairedBot.id)?.folderWorkspaceId, 'paired-home')
  assert.equal(byId('no-home')?.hostUnreachable, false)
  assert.equal(byId('no-home')?.folderWorkspaceId, null)
  for (const id of ['timeout', 'failure', 'offline']) {
    assert.equal(byId(id)?.hostUnreachable, id === 'offline')
    if (id !== 'offline') assert.equal(snapshot.hosts.find(h => h.id === byId(id)?.host)?.workspaceStatus, 'unavailable')
    assert.equal(byId(id)?.folderWorkspaceId, null)
  }
  await worker.deactivate()
})

test('opens a cached remote Home before any CLI work, coalesces checks and invalidates stale Homes without reopening', async () => {
  const calls: string[][] = []
  let warmup = true
  const worker = await mountRoutingWorker(async (args) => {
    if (warmup) return args[1] === 'list' ? cliJson({ bots: [pairedBot] })
      : cliJson({ worktrees: args.includes('--environment') ? [pairedHome] : [] })
    calls.push(args)
    return args[1] === 'list' ? cliJson({ bots: [nativeBot] }) : cliJson({ worktrees: [] })
  })
  await worker.request('bots.snapshot', { force: true })
  warmup = false
  for (const input of [pairedInput, { ...pairedInput, folderWorkspaceId: 'paired-home' }]) {
    const result = await worker.request('bots.openChat', input)
    assert.deepEqual(result, { ok: true, targetType: 'bot', workspaceId: 'folder:paired-home' })
  }
  assert.deepEqual(calls, [])
  await new Promise((resolve) => setTimeout(resolve, 160))
  assert.deepEqual(calls, scopedReads)
  assert.equal((await worker.request('bots.snapshot', { force: false })).soloBots[0].folderWorkspaceId, null)
  assert.equal((await worker.request('bots.openChat', pairedInput)).code, 'missing_workspace_id')
  assert.equal(worker.host.callsOf('workspace.open').length, 2)
  assert.deepEqual(calls, [...scopedReads, ...scopedReads])
  await worker.deactivate()
})

test('cold remote and failed desktop opens verify only the selected node in parallel and never repeat the same failed open', async () => {
  const calls: string[][] = []
  let rosterReady: (() => void) | undefined
  let warmup = false
  const worker = await mountRoutingWorker(async (args, limit) => {
    if (warmup) return args[1] === 'list' ? cliJson({ bots: [pairedBot] })
      : cliJson({ worktrees: args.includes('--environment') ? [pairedHome] : [] })
    calls.push(args)
    assert.equal(limit, 50)
    if (args[1] === 'list') {
      // A serial implementation times out here before ps can release the roster.
      await new Promise<void>((resolve) => { rosterReady = resolve })
      return cliJson({ bots: [nativeBot, { ...pairedBot, server: { on: 'elsewhere' } }] })
    }
    rosterReady?.()
    return cliJson({ worktrees: [pairedHome] })
  })
  assert.deepEqual(await worker.request('bots.openChat', { ...pairedInput, folderWorkspaceId: 'paired-home' }),
    { ok: true, targetType: 'bot', workspaceId: 'folder:paired-home' })
  assert.deepEqual(calls, scopedReads)
  warmup = true
  await worker.request('bots.snapshot', { force: true })
  warmup = false
  calls.length = 0
  worker.host.respond('workspace.open', { opened: false })
  const fail = await worker.request('bots.openChat', pairedInput)
  assert.equal(fail.code, 'workspace_open_failed')
  assert.deepEqual(calls, scopedReads)
  assert.equal(worker.host.callsOf('workspace.open').length, 2)
  await worker.deactivate()
})

test('rejects stale identity or hint, duplicate names and offline peers without making any click-time CLI calls', async () => {
  let bots = [pairedBot]
  let offline: string[] = []
  const calls: string[][] = []
  const worker = await mountRoutingWorker(async (args) => {
    calls.push(args)
    if (args[1] === 'list') return cliJson({ bots, unreachable: offline })
    return cliJson({ worktrees: args.includes('--environment') ? [pairedHome] : [] })
  })
  const warmup = async () => {
    await worker.request('bots.snapshot', { force: true })
    calls.length = 0
  }
  await warmup()
  for (const folderWorkspaceId of ['other', 'folder:bot-group-member-proxy', 'folder:folder:replacement', '']) {
    const result = await worker.request('bots.openChat', { ...pairedInput, folderWorkspaceId })
    assert.equal(result.code, 'workspace_mismatch')
    assert.ok(result.message?.includes('刷新'))
  }
  for (const change of [{ botId: 'other' }, { botName: 'new' }, { host: 'other' }, { host: 'local' }]) {
    const result = await worker.request('bots.openChat', { ...pairedInput, ...change })
    assert.equal(result.code, 'missing_bot')
  }
  assert.deepEqual(calls, [])
  bots = [pairedBot, { ...pairedBot, id: 'duplicate' }]
  await warmup()
  assert.equal((await worker.request('bots.openChat', pairedInput)).code, 'missing_bot')
  assert.deepEqual(calls, [])
  offline = [pairedHost]
  for (bots of [[pairedBot], []]) {
    await warmup()
    for (const input of [pairedInput, { ...pairedInput, targetType: 'chat' as const, chatId: 'history' }]) {
      const result = await worker.request('bots.openChat', input)
      assert.equal(result.code, 'remote_host_unreachable')
      assert.ok(result.message?.includes('离线或不可达'))
    }
    assert.deepEqual(calls, [])
  }
  assert.equal(worker.host.callsOf('workspace.open').length, 0)
  await worker.deactivate()
})

test('fails closed on malformed or forwarded node rosters, truncated pages, invalid worktrees and stale hints', async () => {
  let roster = ''
  let page = cliJson({ worktrees: [pairedHome] })
  const calls: string[][] = []
  const worker = await mountRoutingWorker(async (args) => {
    calls.push(args)
    if (args[1] === 'list') {
      if (roster === 'throw') throw new Error('failed')
      if (roster === 'hang') return new Promise<string>(() => {})
      return roster
    }
    return page
  })
  for (roster of ['throw', 'hang', '{"ok":false}', '{}', '{"ok":true,"result":']) {
    assert.equal((await worker.request('bots.openChat', pairedInput)).code, 'open_failed')
  }
  for (const bots of [[], [nativeBot, nativeBot], [pairedBot], [{ ...nativeBot, id: 'another' }],
    [{ name: pairedBot.name }], [{ ...nativeBot, client: { name: 'other' } }]]) {
    roster = cliJson({ bots })
    assert.equal((await worker.request('bots.openChat', pairedInput)).code, 'missing_bot')
  }
  roster = cliJson({ bots: [], unreachable: [{ name: pairedHost }] })
  assert.equal((await worker.request('bots.openChat', pairedInput)).code, 'remote_host_unreachable')
  roster = cliJson({ bots: [nativeBot] })
  assert.equal((await worker.request('bots.openChat', { ...pairedInput, folderWorkspaceId: 'another' })).code, 'workspace_mismatch')
  for (page of ['bad JSON', '{"ok":false,"result":{"worktrees":[]}}', '{}']) {
    assert.equal((await worker.request('bots.openChat', pairedInput)).code, 'missing_workspace_id')
  }
  page = cliJson({ worktrees: [pairedHome], truncated: true, totalCount: 400 })
  assert.equal((await worker.request('bots.openChat', pairedInput)).code, 'missing_workspace_id')
  assert.ok(calls.every((args) => args.includes('--environment') && args.includes(pairedHost)))
  assert.equal(worker.host.callsOf('workspace.open').length, 0)
  await worker.deactivate()
})

test('rechecks a rejected remote Home and repairs the cached folder without following a stale hint', async () => {
  const calls: string[][] = []
  const replacement = { ...pairedHome, worktreeId: 'folder:replacement', address: undefined }
  let warmup = true
  const worker = await mountRoutingWorker(async (args) => {
    calls.push(args)
    if (args[1] === 'list') return cliJson({ bots: args.includes('--environment') ? [nativeBot] : [pairedBot] })
    return cliJson({ worktrees: args.includes('--environment') ? (warmup ? [pairedHome] : [replacement]) : [] })
  })
  const snap = await worker.request('bots.snapshot', { force: true })
  assert.equal(snap.soloBots[0].folderWorkspaceId, 'paired-home')
  warmup = false
  calls.length = 0
  worker.host.respond('workspace.open', { opened: false })
  const res = await worker.request('bots.openChat', { ...pairedInput, folderWorkspaceId: 'paired-home' })
  assert.equal(res.code, 'workspace_mismatch')
  assert.deepEqual(calls, scopedReads)
  assert.deepEqual(worker.host.callsOf('workspace.open'), [{ workspaceId: 'folder:paired-home' }])
  worker.host.respond('workspace.open', { opened: true })
  assert.equal((await worker.request('bots.snapshot', { force: false })).soloBots[0].folderWorkspaceId, 'replacement')
  assert.equal((await worker.request('bots.openChat', pairedInput)).workspaceId, 'folder:replacement')
  assert.deepEqual(calls, scopedReads)
  await worker.deactivate()
})

test('shared local and remote cards open cached Homes while each group opens only its own folder', async () => {
  const calls: string[][] = []
  const dbGroups = parseDbBotGroups(['a', 'b', 'c'].map((id) => ({
    id, record: JSON.stringify({
      name: `Team ${id}`, folderWorkspaceId: `room-${id}`,
      members: [{ botId: localBot.id, sessionId: `bot-group-member-${id}` }],
      remoteMembers: [{ botId: pairedBot.id, hostId: pairedHost }]
    })
  })))
  const worker = await mountRoutingWorker(async (args) => {
    calls.push(args)
    const remote = args.includes('--environment')
    if (args[1] === 'list') return cliJson({ bots: remote ? [nativeBot] : [localBot, pairedBot] })
    return cliJson({ worktrees: [remote ? pairedHome : localHome] })
  }, { readDbBotGroups: async () => dbGroups })
  try {
    const snap = await worker.request('bots.snapshot', { force: true })
    assert.equal(snap.groups.length, 3)
    assert.equal(snap.counts.all, 2)
    assert.equal(snap.soloBots.length, 0)
    calls.length = 0
    const targets = []
    for (const group of snap.groups) {
      assert.equal(group.bots.length, 2)
      const room = await worker.request('bots.openGroupChat', {
        targetType: 'group', groupId: group.id, folderWorkspaceId: group.folderWorkspaceId!
      })
      assert.equal(room.workspaceId, `folder:room-${group.groupId}`)
      targets.push({ workspaceId: room.workspaceId })
      for (const member of group.bots) {
        const result = await worker.request('bots.openChat', {
          targetType: 'bot', botName: member.name, botId: member.id, host: member.host,
          ...(member.isRemote ? { folderWorkspaceId: member.folderWorkspaceId! } : {})
        })
        assert.equal(result.workspaceId, member.isRemote ? 'folder:paired-home' : 'folder:here')
        targets.push({ workspaceId: result.workspaceId })
      }
    }
    assert.equal((await worker.request('bots.openGroupChat', {
      groupId: 'db:a', folderWorkspaceId: 'room-b'
    })).code, 'missing_workspace_id')
    assert.equal((await worker.request('bots.openGroupChat', {
      groupId: 'db:a', folderWorkspaceId: 'here'
    })).code, 'missing_workspace_id')
    assert.deepEqual(worker.host.callsOf('workspace.open'), targets)
    assert.deepEqual(calls, [])
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.deepEqual(calls, scopedReads)
    assert.deepEqual(worker.host.callsOf('workspace.open'), targets)
  } finally {
    await worker.deactivate()
  }
})

test('both clients follow native joins, duplicate records, restarts and removals without editing either room', async () => {
  // Simulate the records returned by Orca after an edit. The plugin only reads
  // them. Re-mount the worker against the same records to test cold starts.
  let second: string[] = []
  const mount = () => mountRoutingWorker(async (args) => {
    assert.ok(args[1] === 'list' || args[1] === 'ps')
    return cliJson(args[1] === 'list' ? { bots: [localBot] } : { worktrees: [localHome] })
  }, {
    readDbBotGroups: async () => parseDbBotGroups([
      { id: 'one', record: JSON.stringify({ name: '甲组', folderWorkspaceId: 'room-one', members: [localBot.id] }) },
      { id: 'two', record: JSON.stringify({ name: '乙组', folderWorkspaceId: 'room-two', members: second }) }
    ])
  })
  let worker = await mount()
  try {
    for (const step of ['initial', 'join', 'duplicate', 'restart', 'remove', 'restart']) {
      if (step === 'join' || step === 'duplicate') second.push(localBot.id)
      if (step === 'remove') second = []
      if (step === 'restart') {
        assert.deepEqual(worker.host.callsOf('storage.set').filter(c => (c as { key: string }).key !== 'roster.v1'), [])
        await worker.deactivate()
        worker = await mount()
      }
      const snap = await worker.request('bots.snapshot', { force: true })
      const copy = JSON.parse(JSON.stringify(snap))
      const linked = Number(second.length > 0)
      const sizes = [1, linked]
      assert.deepEqual(snap.groups.map((g) => g.counts.all), sizes)
      assert.deepEqual(snap.groups[0].bots[0].groupIds, linked ? ['db:one', 'db:two'] : ['db:one'])
      assert.equal(snap.counts.all, 1)
      assert.equal(snap.soloBots.length, 0)
      assert.equal(getAllBotsFromSnapshot(copy).length, 1)
      assert.deepEqual(getVisibleSections(copy, createInitialPanelState()).map((g) => g.bots.length), sizes)
      assert.deepEqual(getGroups(copy).map((g) => g.bots.length), sizes)
      assert.equal(getNodeSummary(copy).totalBots, 1)
      assert.equal(getOtherBots(copy).length, 0)
      assert.equal(getMiniItems(copy).filter((item) => item.kind === 'bot').length, 1)
      for (const search of ['甲组', '乙组', localBot.name]) {
        const expected = search === '乙组' ? linked : 1
        const sections = getVisibleSections(copy, { ...createInitialPanelState(), search })
        assert.equal(sections.flatMap((g) => g.bots).length, expected)
        const hits = searchTargets(copy, search).filter((hit) => hit.kind === 'bot')
        assert.equal(hits.length, expected)
        if (expected) assert.equal(hits[0].subtitle.includes('乙组'), !!linked)
      }
      for (const group of snap.groups) {
        const open = await worker.request('bots.openGroupChat', { targetType: 'group', groupId: group.id })
        assert.equal(open.workspaceId, `folder:${group.folderWorkspaceId}`)
        if (group.bots.length) assert.equal((await worker.request('bots.openChat', localInput)).workspaceId, 'folder:here')
      }
      worker.host.respond('workspace.open', { opened: false })
      const failed = await worker.request('bots.openGroupChat', { targetType: 'group', groupId: 'db:two' })
      assert.equal(failed.code, 'workspace_open_failed')
      assert.deepEqual(worker.host.callsOf('workspace.open').at(-1), { workspaceId: 'folder:room-two' })
      worker.host.respond('workspace.open', { opened: true })
      assert.deepEqual(worker.host.callsOf('storage.set').filter(c => (c as { key: string }).key !== 'roster.v1'), [])
    }
  } finally {
    await worker.deactivate()
  }
})

test('custom saves confirm the readback, keep other rooms, and report a silently rejected change', async () => {
  const worker = await mountRoutingWorker(async (args) =>
    cliJson(args[1] === 'list' ? { bots: [localBot] } : { worktrees: [localHome] }), {
    readDbBotGroups: async () => parseDbBotGroups([
      { id: 'native', record: JSON.stringify({ name: '原生群', members: [localBot.id] }) }
    ])
  })
  const first = { id: 'one', name: '收藏', icon: '👥', botIds: [localBot.id] }
  const second = { id: 'two', name: '常用', icon: '👥' }
  try {
    for (const botIds of [[], [localBot.id], [localBot.id, localBot.id], []]) {
      const reply = await worker.request('bots.saveCustomGroups', { groups: [first, { ...second, botIds }] })
      assert.equal(reply.ok, true)
      assert.deepEqual(reply.snapshot.groups.map((g) => g.botIds), [[localBot.id], [...new Set(botIds)], [localBot.id]])
      assert.equal(reply.snapshot.counts.all, 1)
      assert.equal(reply.snapshot.soloBots.length, 0)
      assert.deepEqual(worker.host.data().storage.customGroups, reply.snapshot.customGroups)
    }
    worker.host.respond('storage.set', { ok: true }) // Receipt without persistence.
    const failed = await worker.request('bots.saveCustomGroups', {
      groups: [first, { ...second, botIds: [localBot.id] }]
    })
    assert.equal(failed.ok, false)
    assert.deepEqual(failed.snapshot.groups.map((g) => g.botIds), [[localBot.id], [], [localBot.id]])
    worker.host.respond('storage.get', { value: null })
    assert.equal((await worker.request('bots.saveCustomGroups', { groups: [] })).ok, false)
    assert.deepEqual(Object.keys(worker.host.data().storage).filter(k => k !== 'roster.v1'), ['customGroups'])
  } finally {
    await worker.deactivate()
  }
})

test('coalesces Bot events once, updating every group but counting a shared Bot just once', async () => {
  const calls: string[][] = []
  let avatarReads = 0
  const worker = await mountRoutingWorker(async (args) => {
    calls.push(args)
    if (args[1] === 'list') return cliJson({ bots: [localBot] })
    return cliJson({ worktrees: [localHome] })
  }, {
    readMascotAssets: async () => { avatarReads++; return new Map() },
    readDbBotGroups: async () => parseDbBotGroups(['alpha', 'beta'].map((id) => ({
      id, record: JSON.stringify({ members: [localBot.id] })
    })))
  })
  await worker.request('bots.snapshot', { force: true })
  calls.length = 0
  for (let i = 0; i < 6; i++) {
    await worker.emit('agent.status.changed', {
      workspaceId: 'folder:here', paneKey: 'test', title: localBot.name, state: 'waiting', receivedAt: 1000 + i
    })
  }
  await new Promise((resolve) => setTimeout(resolve, 1090))
  assert.deepEqual(calls, [['worktree', 'ps', '--json']])
  assert.equal(avatarReads, 1)
  const snapshot = await worker.request('bots.snapshot', { force: false })
  assert.equal(snapshot.counts.waiting, 1)
  assert.equal(snapshot.counts.all, 1)
  assert.deepEqual(snapshot.groups.map((g) => g.counts.waiting), [1, 1])
  assert.deepEqual(snapshot.groups.map((g) => g.bots[0].status), ['waiting', 'waiting'])
  assert.equal(worker.posts.length, 1)
  await worker.deactivate()
})

test('retries a truncated node page and requires the desktop to confirm workspace.open', async () => {
  const commands: string[][] = []
  const worker = await mountRoutingWorker(async (args) => {
    commands.push(args)
    if (args[1] === 'list') return cliJson({ bots: [nativeBot] })
    if (!args.includes('--limit')) return cliJson({ worktrees: [], truncated: true, totalCount: 101 })
    return cliJson({ worktrees: [pairedHome], truncated: false })
  })
  worker.host.respond('workspace.open', { opened: false })
  const failed = await worker.request('bots.openChat', pairedInput)
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'workspace_open_failed')
  // The real Host API schema rejects anything other than { opened: true }.
  assert.ok(failed.message?.includes('无法打开节点') && failed.message.includes('已同步到本机桌面端'))
  assert.deepEqual(commands[2], ['worktree', 'ps', '--json', '--environment', pairedHost, '--limit', '101'])
  assert.equal(commands.length, 3)
  assert.deepEqual(worker.host.callsOf('workspace.open'), [{ workspaceId: 'folder:paired-home' }])
  await worker.deactivate()
})

test('only reports focus for an exact active chat and never substitutes a paired workspace', async () => {
  const opens: string[][] = []
  let output = cliJson({ focused: false })
  const worker = await mountRoutingWorker(async (args) => {
    if (args[1] === 'list') {
      assert.deepEqual(args, scopedReads[0])
      return cliJson({ bots: [nativeBot] })
    }
    if (args[2] === 'open') {
      opens.push(args)
      return output
    }
    return cliJson({ chats: [
      { id: 'home', home: true },
      { id: 'history', home: false },
      { id: 'closed', closed: true },
      { id: 'hidden', lastAsked: 'You are responding in the shared group "private"' }
    ] })
  })
  const local = localInput
  const chat = { ...pairedInput, targetType: 'chat' as const, chatId: 'history' }
  for (const chatId of ['unknown', 'closed', 'hidden', '']) {
    const res = await worker.request('bots.openChat', { ...chat, chatId })
    assert.equal(res.code, 'no_active_chat')
    assert.ok(res.message?.includes('会话'))
  }
  const proxy = await worker.request('bots.openChat', { ...chat, chatId: 'chat:bot-group-member-secret' })
  assert.equal(proxy.code, 'group_proxy_session_blocked')
  const mixed = await worker.request('bots.openChat', { ...pairedInput, chatId: 'history' })
  assert.equal(mixed.code, 'invalid_target_type')
  assert.equal(opens.length, 0)
  for (const input of [local, chat]) {
    const res = await worker.request('bots.openChat', input)
    assert.equal(res.ok, false)
    assert.equal(res.code, 'focus_failed')
    assert.ok(res.message?.includes('未确认聚焦'))
  }
  assert.deepEqual(opens, [
    ['bot', 'chats', 'open', 'home', '--bot', local.botId, '--focus', '--json'],
    ['bot', 'chats', 'open', 'history', '--bot', pairedBot.id, '--focus', '--json', '--environment', pairedHost]
  ])
  for (output of [
    cliJson({}), cliJson({ focused: true, chatId: 'home' }), cliJson({ focused: true, opened: false }),
    cliJson({ focused: true, chat: { id: 'home' } }), 'not JSON', '{"ok":false}'
  ]) {
    const res = await worker.request('bots.openChat', chat)
    assert.equal(res.ok, false)
    assert.ok(res.message?.includes('会话'))
  }
  output = cliJson({ focused: true, chatId: 'history' })
  const history = await worker.request('bots.openChat', chat)
  assert.equal(history.ok, true)
  assert.equal(history.chatId, 'history')
  assert.ok(history.message?.includes('远端节点'))
  const localHistory = await worker.request('bots.openChat', { ...local, targetType: 'chat', chatId: 'history' })
  assert.deepEqual(localHistory, { ok: true, chatId: 'history', targetType: 'chat' })
  assert.equal(worker.host.callsOf('workspace.open').length, 0)
  await worker.deactivate()
})

test('parses bot list JSON and text fallback', () => {
  const jsonPayload = JSON.stringify({
    ok: true,
    result: {
      bots: [
        {
          id: 'bot-1',
          name: '示例项目团队开发者',
          agent: 'claude',
          paused: false,
          specialty: '开发示例组件',
          chats: { count: 3, home: true }
        },
        {
          id: 'bot-2',
          name: '示例阅读助手',
          agent: 'claude',
          paused: true,
          specialty: '整理示例文章',
          server: { name: '192.0.2.42', on: '192.0.2.42' }
        }
      ]
    }
  })

  const fromJson = parseBotListJson(jsonPayload)
  assert.equal(fromJson.length, 2)
  assert.equal(fromJson[0].host, 'local')
  assert.equal(fromJson[0].chatsCount, 3)
  assert.equal(fromJson[1].host, '192.0.2.42')
  assert.equal(fromJson[1].paused, true)

  const textPayload = [
    '"bot:示例音频助手" (claude)  id address: bot:id-audio',
    '  For: "整理音频样本"',
    '  Chats: 8 (Home plus 7 others)',
    '',
    '"bot:示例写作助手" (claude, paused)  id address: bot:id-writing',
    '  On: "192.0.2.42"; send with --on 192.0.2.42 --to "bot:示例写作助手"',
    '  For: "编写示例文案"'
  ].join('\n')

  const fromText = parseBotListText(textPayload)
  assert.equal(fromText.length, 2)
  assert.equal(fromText[0].id, 'id-audio')
  assert.equal(fromText[0].chatsCount, 8)
  assert.equal(fromText[1].paused, true)
  assert.equal(fromText[1].host, '192.0.2.42')
})

test('infers bot status from worktrees and live agent signals', () => {
  const bot = {
    id: 'b1',
    name: '示例音频助手',
    agent: 'claude',
    paused: false,
    specialty: '',
    host: 'local',
    hostLabel: '本机',
    chatsCount: 2,
    hasHomeChat: true
  }

  const wtWorking = [
    {
      worktreeId: 'folder:1',
      bot: '示例音频助手',
      hostId: 'local',
      unread: true,
      lastActivityAt: 1000,
      agents: [{ state: 'working', updatedAt: 2000 }]
    }
  ]
  const res1 = inferBotStatus(bot, wtWorking, [])
  assert.equal(res1.status, 'working')
  assert.equal(res1.unread, true)
  assert.equal(res1.lastActivityAt, 2000)

  // waiting/blocked outranks working
  const res2 = inferBotStatus(bot, wtWorking, [{ workspaceId: 'folder:1', state: 'blocked' }])
  assert.equal(res2.status, 'waiting')

  // paused bots always remain paused
  const pausedRes = inferBotStatus({ ...bot, paused: true }, wtWorking, [{ title: '示例音频助手', state: 'blocked' }])
  assert.equal(pausedRes.status, 'paused')
})

test('keeps custom membership alongside the complete shared room and reuses avatar assets', () => {
  const rawBots = [
    {
      id: 'id-design',
      name: '示例项目团队设计师',
      agent: 'antigravity',
      paused: false,
      specialty: '产品规划与设计',
      host: 'local',
      hostLabel: '本机',
      chatsCount: 2,
      hasHomeChat: true
    },
    {
      id: 'id-dev',
      name: '示例项目团队开发者',
      agent: 'claude',
      paused: false,
      specialty: '开发',
      host: 'local',
      hostLabel: '本机',
      chatsCount: 2,
      hasHomeChat: true
    },
    {
      id: 'id-solo',
      name: '示例学习助手',
      agent: 'claude',
      paused: false,
      specialty: '外语练习',
      host: '192.0.2.42',
      hostLabel: '192.0.2.42',
      chatsCount: 1,
      hasHomeChat: true
    }
  ]

  const dbGroups = parseDbBotGroups(
    [
      {
        id: 'demo-group-1',
        record: JSON.stringify({
          id: 'demo-group-1',
          name: '示例项目组',
          hostId: 'local',
          folder: 'group-demo',
          folderWorkspaceId: 'demo-group-workspace',
          members: [
            { botId: 'id-design', sessionId: 'bot-group-member-1' },
            { botId: 'id-dev', sessionId: 'bot-group-member-2' }
          ],
          remoteMembers: []
        })
      }
    ],
    [
      {
        group_id: 'demo-group-1',
        latest: JSON.stringify({
          authorName: '示例项目团队开发者',
          text: '示例任务已完成',
          at: 1700000000000
        })
      }
    ]
  )

  const customGroups = [
    { id: 'group-custom', name: '自定义群组', icon: '🎬', botIds: ['id-design'] }
  ]

  const snapshot = buildBotsSnapshot({
    rawBots,
    localMetaById: new Map([
      ['id-design', { avatar: 'mascot:H2', avatarColor: '#c9b8e8' }],
      ['id-dev', { avatar: 'upload:avatar.png', avatarDataUrl: 'data:image/png;base64,AAAA', avatarKey: 'custom:id-dev' }]
    ]),
    localMetaByName: new Map(),
    avatarAssets: new Map([['mascot:H2', 'data:image/webp;base64,UklGRg==']]),
    worktrees: [],
    liveSignals: [{ title: '示例项目团队开发者', state: 'waiting' }],
    dbGroups,
    customGroups,
    now: 12345
  })

  assert.equal(snapshot.groups.length, 2)
  assert.equal(snapshot.groups[0].id, 'group-custom')
  assert.equal(snapshot.groups[0].canOpenGroupChat, false)
  assert.deepEqual(snapshot.groups[0].botIds, ['id-design'])
  assert.equal(snapshot.groups[0].bots[0].avatar, 'mascot:H2')
  assert.equal(snapshot.groups[0].bots[0].avatarKey, 'mascot:H2')
  assert.equal(snapshot.groups[0].bots[0].avatarColor, '#c9b8e8')
  assert.equal(snapshot.avatarAssets['mascot:H2'], 'data:image/webp;base64,UklGRg==')
  assert.equal(snapshot.groups[1].id, 'db:demo-group-1')
  assert.equal(snapshot.groups[1].canOpenGroupChat, true)
  assert.equal(snapshot.groups[1].folderWorkspaceId, 'demo-group-workspace')
  assert.equal(snapshot.groups[1].latestAuthor, '示例项目团队开发者')
  assert.equal(snapshot.groups[1].latestPreview, '示例任务已完成')
  assert.equal(snapshot.groups[1].memberSessions?.length, 2)
  assert.deepEqual(snapshot.groups[1].botIds, ['id-dev', 'id-design'])
  assert.deepEqual(snapshot.groups[1].bots[1].groupIds, ['group-custom', 'db:demo-group-1'])
  assert.equal(snapshot.groups[1].bots[1].avatarKey, 'mascot:H2')
  assert.equal(snapshot.groups[1].bots[0].avatarKey, 'custom:id-dev')
  assert.equal(snapshot.avatarAssets['custom:id-dev'], 'data:image/png;base64,AAAA')
  assert.equal(snapshot.groups[1].counts.waiting, 1)
  assert.equal(snapshot.soloBots.length, 1)
  assert.equal(snapshot.soloBots[0].id, 'id-solo')
  assert.equal(snapshot.hosts.length, 2)
  assert.equal(snapshot.counts.all, 3)
  assert.equal(snapshot.counts.waiting, 1)
})

test('parses bot chats with home chat sorted first, filters group proxy sessions, and formats status bar summary', () => {
  const chats = parseBotChatsJson(
    JSON.stringify({
      ok: true,
      result: {
        chats: [
          {
            id: 'bot-group-member-demo-session-1',
            title: '示例项目团队',
            home: false,
            closed: false,
            lastActivityAt: 999,
            lastAsked: 'You are responding in the shared group "示例项目团队" as "示例项目团队设计师".'
          },
          { id: 'c2', title: '旧会话', home: false, closed: false, lastActivityAt: 100 },
          { id: 'c3', title: '新会话', home: false, closed: false, lastActivityAt: 500 },
          { id: 'c1', title: 'Home', home: true, closed: false, lastActivityAt: 200 }
        ]
      }
    })
  )
  assert.deepEqual(
    chats.map((c) => c.id),
    ['c1', 'c3', 'c2']
  )

  const s1 = formatStatusBarSummary({ all: 5, waiting: 2, working: 1, idle: 2, paused: 0 })
  assert.equal(s1.tone, 'warning')
  assert.equal(s1.text, '2 等你 · 1 运行')

  const s2 = formatStatusBarSummary({ all: 5, waiting: 0, working: 2, idle: 3, paused: 0 })
  assert.equal(s2.tone, 'success')
  assert.equal(s2.text, '2 个 Bot 工作中')
})

test('handles snapshot, saveCustomGroups, listChats, openChat, command and events with zero refusals', async () => {
  const cliCalls: string[][] = []
  const mockDeps: Partial<WorkerDeps> = {
    enablePolling: false,
    now: () => 1700000000000,
    readLocalBotMeta: async () => ({
      byId: new Map([['bot-a', { id: 'bot-a', name: '示例音频助手', avatar: 'mascot:P3' }]]),
      byName: new Map()
    }),
    readMascotAssets: async () => new Map([['mascot:P3', 'data:image/webp;base64,UklGRg==']]),
    readDbBotGroups: async () => [
      {
        id: 'db:group-1',
        rawId: 'group-1',
        name: '示例项目团队',
        icon: '👥',
        host: 'local',
        folder: 'group-demo',
        folderWorkspaceId: 'demo-group-workspace',
        memberKeys: ['bot-a'],
        memberSessions: [{ botId: 'bot-a', sessionId: 'bot-group-member-a1' }],
        latestPreview: '示例数据已就绪',
        latestAuthor: '示例音频助手',
        lastActivityAt: 1700000000000
      }
    ],
    runOrcaCli: async (args) => {
      cliCalls.push(args)
      if (args[0] === 'bot' && args[1] === 'list') {
        return JSON.stringify({
          ok: true,
          result: {
            bots: [
              {
                id: 'bot-a',
                name: '示例音频助手',
                agent: 'claude',
                paused: false,
                specialty: '音频样本',
                chats: { count: 2, home: true }
              },
              {
                id: 'bot-b',
                name: '示例阅读助手',
                agent: 'claude',
                paused: false,
                specialty: '整理示例文章',
                server: { name: '192.0.2.42', on: '192.0.2.42' }
              }
            ]
          }
        })
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        if (args.includes('--environment')) {
          return JSON.stringify({ ok: true, result: { worktrees: [pairedHome] } })
        }
        return JSON.stringify({
          ok: true,
          result: {
            worktrees: [
              {
                worktreeId: 'folder:audio-demo',
                bot: '示例音频助手',
                hostId: 'local',
                agents: [{ state: 'working' }]
              }
            ]
          }
        })
      }
      if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open') {
        return JSON.stringify({ ok: true, result: { focused: true } })
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        return JSON.stringify({
          ok: true,
          result: {
            chats: [
              { id: 'chat-home-1', title: 'Home', home: true, closed: false, lastActivityAt: 999 }
            ]
          }
        })
      }
      return '{}'
    }
  }

  const host = mockHost({
    results: {
      'agents.list': { agents: [] },
      'statusBar.update': { ok: true },
      'workspace.open': { opened: true }
    }
  })

  const worker = await mountWorker(
    {
      default: (orca: OrcaWorkerApi) => activateWithDeps(orca, mockDeps),
      deactivate
    },
    { host }
  )

  const snap = await worker.request('bots.snapshot', { force: true })
  assert.equal(snap.counts.all, 2)
  assert.equal(snap.counts.working, 1)
  assert.equal(snap.groups.length, 1)
  assert.equal(snap.groups[0].canOpenGroupChat, true)
  assert.equal(snap.soloBots.length, 1)
  assert.deepEqual(snap.avatarAssets, {})
  assert.equal((await worker.request('bots.avatarAssets', { keys: ['mascot:P3'] })).assets['mascot:P3'], 'data:image/webp;base64,UklGRg==')
  assert.equal(host.callsOf('statusBar.update').length, 1)

  // Opening a DB group chat calls workspace.open directly and never triggers bot chats open CLI
  const callsBeforeGroup = cliCalls.length
  const openedGroup = await worker.request('bots.openGroupChat', {
    targetType: 'group',
    groupId: 'db:group-1',
    groupName: '示例项目团队'
  })
  assert.equal(openedGroup.ok, true)
  assert.equal(openedGroup.targetType, 'group')
  assert.equal(openedGroup.workspaceId, 'folder:demo-group-workspace')
  assert.equal(cliCalls.length, callsBeforeGroup)
  const openWorkspaceCalls = host.callsOf('workspace.open')
  assert.equal(openWorkspaceCalls.length, 1)
  assert.deepEqual(openWorkspaceCalls[0], { workspaceId: 'folder:demo-group-workspace' })

  // Save custom group
  const saved = await worker.request('bots.saveCustomGroups', {
    groups: [{ id: 'group-1', name: '示例自定义组', icon: '⚡', botIds: ['bot-a'] }]
  })
  assert.equal(saved.ok, true)
  assert.equal(saved.snapshot.groups.length, 2)
  assert.equal(saved.snapshot.groups[0].name, '示例自定义组')
  assert.deepEqual(saved.snapshot.groups[1].botIds, ['bot-a'])
  assert.equal(saved.snapshot.groups[1].canOpenGroupChat, true)
  assert.equal(saved.snapshot.groups[0].canOpenGroupChat, false)
  assert.equal(saved.snapshot.soloBots.length, 1)
  assert.ok(worker.posts.some((p) => p.event === 'bots.updated'))

  // Custom group refuses to open as shared group chat
  const customGroupRes = await worker.request('bots.openGroupChat', {
    targetType: 'group',
    groupId: 'group-1',
    groupName: '示例自定义组'
  })
  assert.equal(customGroupRes.ok, false)
  assert.equal(customGroupRes.code, 'custom_group_not_chat')
  assert.equal(host.callsOf('workspace.open').length, 1)

  // Listing chats and opening a paired Bot's folder are distinct operations.
  const listed = await worker.request('bots.listChats', { botName: '示例阅读助手', host: '192.0.2.42' })
  assert.equal(listed.ok, true)
  assert.equal(listed.chats.length, 1)

  assert.equal(snap.soloBots[0].folderWorkspaceId, 'paired-home')
  const beforeClick = cliCalls.length
  const opened = await worker.request('bots.openChat', { ...pairedInput, folderWorkspaceId: 'paired-home' })
  assert.equal(opened.ok, true)
  assert.equal(opened.targetType, 'bot')
  assert.equal(opened.chatId, undefined)
  assert.equal(opened.workspaceId, 'folder:paired-home')
  assert.deepEqual(host.callsOf('workspace.open').at(-1), { workspaceId: 'folder:paired-home' })
  assert.deepEqual(cliCalls.slice(beforeClick), [])

  // Trigger refresh command and agent status event
  const cmdMsg = await worker.command('bot-command-center.refresh')
  assert.equal(typeof cmdMsg, 'string')
  await worker.emit('agent.status.changed', {
    workspaceId: 'folder:audio-demo',
    paneKey: 'pane-1',
    title: '示例音频助手',
    state: 'blocked',
    receivedAt: 1700000001000
  })

  const afterEvent = await worker.request('bots.snapshot', { force: true })
  assert.equal(afterEvent.counts.waiting, 1)
  assert.deepEqual(worker.refusals, [])

  await worker.deactivate()
})

test('enforces strict targetType isolation and blocks group-member proxy session fallback', async () => {
  const cliCalls: string[][] = []
  const mockDeps: Partial<WorkerDeps> = {
    enablePolling: false,
    now: () => 1700000000000,
    readLocalIdentities: async () => [
      { id: 'bot-designer', name: '示例项目团队设计师' },
      { id: 'bot-proxy-only', name: '仅代理会话Bot' }
    ],
    readLocalBotMeta: async () => ({ byId: new Map(), byName: new Map() }),
    readMascotAssets: async () => new Map(),
    readDbBotGroups: async () => [
      {
        id: 'db:demo-group-1',
        rawId: 'demo-group-1',
        name: '示例项目团队',
        icon: '👥',
        host: 'local',
        folder: 'group-demo',
        folderWorkspaceId: 'demo-group-workspace',
        memberKeys: ['bot-designer'],
        memberSessions: [{ botId: 'bot-designer', sessionId: 'bot-group-member-demo-designer' }],
        latestPreview: '示例任务已完成',
        latestAuthor: '示例项目团队开发者',
        lastActivityAt: 1700000000000
      },
      {
        id: 'db:remote-unsynced',
        rawId: 'remote-unsynced',
        name: '未同步远端群组',
        icon: '🌐',
        host: '192.0.2.42',
        folder: null,
        folderWorkspaceId: null,
        memberKeys: ['bot-proxy-only'],
        memberSessions: [{ botId: 'bot-proxy-only', sessionId: 'bot-group-member-only-1' }],
        latestPreview: null,
        latestAuthor: null,
        lastActivityAt: null
      }
    ],
    runOrcaCli: async (args) => {
      cliCalls.push(args)
      if (args[0] === 'bot' && args[1] === 'list') {
        return JSON.stringify({
          ok: true,
          result: {
            bots: [
              {
                id: 'bot-designer',
                name: '示例项目团队设计师',
                agent: 'antigravity',
                paused: false,
                specialty: '产品设计',
                chats: { count: 2, home: true }
              },
              {
                id: 'bot-proxy-only',
                name: '仅代理会话Bot',
                agent: 'claude',
                paused: false,
                specialty: '测试',
                chats: { count: 1, home: false }
              }
            ]
          }
        })
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return cliJson({ worktrees: [{
          bot: '示例项目团队设计师', hostId: 'local', botHome: true, worktreeId: 'folder:single-bot-home'
        }] })
      }
      if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open') {
        return JSON.stringify({ ok: true, result: { focused: true } })
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        const botName = args[args.indexOf('--bot') + 1]
        if (botName === 'bot-proxy-only') {
          return JSON.stringify({
            ok: true,
            result: {
              chats: [
                {
                  id: 'bot-group-member-only-1',
                  title: '示例项目团队',
                  home: false,
                  closed: false,
                  lastActivityAt: 1000
                }
              ]
            }
          })
        }
        return JSON.stringify({
          ok: true,
          result: {
            chats: [
              {
                id: 'bot-group-member-demo-designer',
                title: '示例项目团队',
                home: false,
                closed: false,
                lastActivityAt: 2000
              },
              {
                id: 'designer-home',
                title: 'Home',
                home: true,
                closed: false,
                lastActivityAt: 1000
              }
            ]
          }
        })
      }
      return '{}'
    }
  }

  let failWorkspaceOpen = false
  const host = mockHost({
    results: {
      'agents.list': { agents: [] },
      'statusBar.update': { ok: true },
      'workspace.open': { opened: true }
    }
  })

  const worker = await mountWorker(
    {
      default: (orca: OrcaWorkerApi) => {
        const wrappedOrca: OrcaWorkerApi = {
          ...orca,
          host: {
            ...orca.host,
            call: (async (method: string, params?: unknown) => {
              if (method === 'workspace.open' && failWorkspaceOpen) {
                throw new Error('workspace not listed on desktop')
              }
              return (orca.host.call as (m: string, p?: unknown) => Promise<unknown>)(method, params)
            }) as OrcaWorkerApi['host']['call']
          }
        }
        activateWithDeps(wrappedOrca, mockDeps)
      },
      deactivate
    },
    { host }
  )

  const snap = await worker.request('bots.snapshot', { force: true })
  assert.equal(snap.groups.find((g) => g.id === 'db:demo-group-1')?.canOpenGroupChat, true)
  assert.ok(!snap.groups.some(g => g.id === 'db:remote-unsynced')) // never import a foreign directory from SQLite
  cliCalls.length = 0

  // 1a. Group route opens real shared workspace via workspace.open and never invokes bot chats open CLI
  const groupRes = await worker.request('bots.openGroupChat', {
    targetType: 'group',
    groupId: 'db:demo-group-1',
    groupName: '示例项目团队',
    folderWorkspaceId: 'demo-group-workspace'
  })
  assert.equal(groupRes.ok, true)
  assert.equal(groupRes.workspaceId, 'folder:demo-group-workspace')
  assert.equal(cliCalls.length, 0)
  assert.equal(host.callsOf('workspace.open').length, 1)

  for (const change of [
    { groupId: 'db:unknown', folderWorkspaceId: 'demo-group-workspace' },
    { groupId: 'db:demo-group-1', folderWorkspaceId: 'folder:bot-group-member-demo-designer' },
    { groupId: 'db:demo-group-1', folderWorkspaceId: 'single-bot-home' },
    { groupId: 'db:demo-group-1', host: 'other-node' }
  ]) {
    assert.equal((await worker.request('bots.openGroupChat', { targetType: 'group', ...change })).ok, false)
  }
  assert.equal(host.callsOf('workspace.open').length, 1)

  // 1b. Missing folderWorkspaceId returns clear error and never falls back to member bot
  const missingWsRes = await worker.request('bots.openGroupChat', {
    targetType: 'group',
    groupId: 'db:remote-unsynced',
    groupName: '未同步远端群组'
  })
  assert.equal(missingWsRes.ok, false)
  assert.equal(missingWsRes.code, 'missing_workspace_id')
  assert.ok(missingWsRes.message?.includes('Orca 左侧'))
  assert.equal(cliCalls.length, 0)
  assert.equal(host.callsOf('workspace.open').length, 1)

  host.respond('workspace.open', { opened: false })
  const unconfirmed = await worker.request('bots.openGroupChat', { targetType: 'group', groupId: 'demo-group-1' })
  assert.equal(unconfirmed.code, 'workspace_open_failed')
  host.respond('workspace.open', { opened: true })

  // 1c. workspace.open failure returns clear error and never falls back to member bot or proxy session
  failWorkspaceOpen = true
  const failedWsRes = await worker.request('bots.openGroupChat', {
    targetType: 'group',
    groupId: 'db:demo-group-1',
    groupName: '示例项目团队'
  })
  failWorkspaceOpen = false
  assert.equal(failedWsRes.ok, false)
  assert.equal(failedWsRes.code, 'workspace_open_failed')
  assert.ok(failedWsRes.message?.includes('Orca 左侧'))
  assert.ok(!failedWsRes.message?.includes('workspace not listed on desktop'))
  assert.equal(cliCalls.length, 0)

  // 2. Group route rejects non-group targetType and proxy session IDs
  const wrongGroupTarget = await worker.request('bots.openGroupChat', {
    targetType: 'bot' as unknown as 'group',
    groupId: 'db:demo-group-1'
  })
  assert.equal(wrongGroupTarget.ok, false)
  assert.equal(wrongGroupTarget.code, 'invalid_target_type')

  const proxyAsGroup = await worker.request('bots.openGroupChat', {
    targetType: 'group',
    groupId: 'bot-group-member-demo-designer'
  })
  assert.equal(proxyAsGroup.ok, false)
  assert.equal(proxyAsGroup.code, 'group_proxy_session_blocked')
  assert.equal(cliCalls.length, 0)

  // 3. Single-bot / chat route rejects targetType='group' and proxy session IDs
  const groupInChatRoute = await worker.request('bots.openChat', {
    targetType: 'group' as unknown as 'bot',
    botName: '示例项目团队设计师'
  })
  assert.equal(groupInChatRoute.ok, false)
  assert.equal(groupInChatRoute.code, 'invalid_target_type')

  const proxyInChatRoute = await worker.request('bots.openChat', {
    targetType: 'chat',
    botId: 'bot-designer',
    botName: '示例项目团队设计师',
    chatId: 'bot-group-member-demo-designer'
  })
  assert.equal(proxyInChatRoute.ok, false)
  assert.equal(proxyInChatRoute.code, 'group_proxy_session_blocked')
  assert.equal(cliCalls.length, 0)

  // 4. Bot with only a group proxy session refuses to open it as a single-bot chat
  const proxyOnlyBot = await worker.request('bots.openChat', {
    targetType: 'bot',
    botId: 'bot-proxy-only',
    botName: '仅代理会话Bot'
  })
  assert.equal(proxyOnlyBot.ok, false)
  assert.equal(proxyOnlyBot.code, 'no_active_chat')
  assert.equal(cliCalls.some((c) => c.includes('open')), false)

  // 5. A thrown workspace.open falls back to the exact Bot and skips proxies.
  failWorkspaceOpen = true
  const realHome = await worker.request('bots.openChat', {
    targetType: 'bot',
    botName: '示例项目团队设计师'
  })
  assert.equal(realHome.ok, true)
  assert.equal(realHome.targetType, 'bot')
  assert.equal(realHome.chatId, 'designer-home')
  assert.deepEqual(cliCalls.slice(-2), [
    ['bot', 'chats', '--bot', 'bot-designer', '--json'],
    ['bot', 'chats', 'open', 'designer-home', '--bot', 'bot-designer', '--focus', '--json']
  ])
  assert.ok(cliCalls.some((c) => c.includes('open') && c.includes('designer-home')))
  assert.equal(cliCalls.some((c) => c.includes('bot-group-member-')), false)

  await worker.deactivate()
})

test('Air replay restores 6 native groups, 18 links, 12 members, 12 solo and all 24 portraits in two fresh panel instances', async () => {
  const hosts: Environment[] = [
    { id: 'studio-id', name: 'Mac Studio', pairingRevision: 1 },
    { id: 'mini-id', name: 'Mac Mini', pairingRevision: 2 }
  ]
  const designs = 'B1 D1 E1 F1 G1 H1 H2 J1 L2 M1 O1 P3 R3 T1'.split(' ')
  const roster = Array.from({ length: 24 }, (_, i) => {
    const node = hosts[Number(i >= 19)]
    return { name: `成员${i}`, id: `bot-${i}`, server: { name: node.name, on: node.name } }
  })
  const groups = [[0, 1, 2, 3], [0, 4, 5], [4, 6, 7], [2, 8, 9], [0, 10], [3, 4, 11]]
    .map((members, i) => ({
      id: `g${i}`, name: `项目${i}`, hostId: 'local', folderWorkspaceId: `ws-${i}`,
      members: members.map((id, n) => ({ botId: roster[id].id, ...(n % 2 ? { hostId: 'local' } : {}) })),
      latest: { authorName: '示例', text: `进度${i}`, at: i }
    }))
  let now = Date.now()
  let online = true
  const catalogCalls: string[] = []
  const catalog = new PairedCatalog({
    lists: async target => {
      catalogCalls.push(target.id)
      if (!online && target.id === hosts[0].id) return {}
      return { groups: target.id === hosts[0].id ? groups : [],
        bots: roster.flatMap((bot, i) => bot.server.name !== target.name ? [] :
          [{ id: bot.id, avatar: 'mascot:' + designs[i % designs.length], unusedConfig: 'private-marker' }]) }
    }, avatar: async () => { throw new Error('no uploads') }
  }, 'air', () => now)
  let reads = 0
  const worker = await mountRoutingWorker(async args => {
    reads++
    if (args[0] === 'environment') return cliJson({ environments: hosts })
    if (args[0] === 'bot') return cliJson({ bots: online ? roster : roster.slice(19),
      unreachable: online ? [] : [{ name: hosts[0].name }] })
    const target = args.at(-1)
    assert.ok(!hosts.some(h => h.name === target))
    return cliJson({ worktrees: target === hosts[0].id ? groups.map(g => ({
      workspaceKind: 'folder-workspace', worktreeId: 'folder:' + g.folderWorkspaceId, hostId: 'local',
      environment: { id: target }, address: { environment: target, worktree: 'folder:' + g.folderWorkspaceId }
    })) : [] })
  }, { catalog, now: () => now, readMascotAssets: async ids => {
    assert.equal(ids.length, 14)
    return new Map(ids.map((id, i) => ['mascot:' + id, 'data:image/webp;base64,' +
      String.fromCharCode(65 + i).repeat(i === 0 ? 144_000 : 8100)]))
  } })
  try {
    const [snap, clone] = await Promise.all([worker.request('bots.snapshot', {}), worker.request('bots.snapshot', {})])
    assert.equal(clone.counts.all, 24)
    assert.deepEqual(catalogCalls.sort(), ['mini-id', 'studio-id'])
    assert.equal(snap.groups.length, 6)
    assert.equal(snap.groups.flatMap(g => g.bots).length, 18)
    assert.equal(new Set(snap.groups.flatMap(g => g.botIds)).size, 12)
    assert.equal(snap.soloBots.length, 12)
    assert.equal(snap.hosts.find(h => h.id === hosts[1].id)?.catalogStatus, 'empty')
    assert.equal(snap.groups[1].latestPreview, '进度1')
    assert.ok(snap.groups.every(g => g.host === hosts[0].id && g.canOpenGroupChat && g.bots.every(b => b.host === g.host)))
    assert.deepEqual(snap.avatarAssets, {})
    assert.ok(!JSON.stringify(snap).includes('private-marker'))
    const bots: BotItem[] = getAllBotsFromSnapshot(snap)
    assert.equal(bots.length, 24)
    assert.ok(bots.every(b => b.avatarKey?.startsWith('mascot:')))
    for (let instance = 0; instance < 2; instance++) {
      const cache: Record<string, string> = {}
      let requests = 0
      const fetch = createAvatarFetcher(cache, async (keys: string[]) => {
        requests++
        const answer = await worker.request('bots.avatarAssets', { keys })
        assert.ok(Buffer.byteLength(JSON.stringify(answer)) < 192 * 1024)
        return answer
      }, () => {})
      await Promise.all([fetch(snap), fetch(snap)])
      assert.equal(Object.keys(cache).length, 14)
      assert.equal(bots.filter(b => resolveBotAvatarUrl(b, snap, cache)).length, 24)
      assert.ok(Buffer.byteLength(JSON.stringify(cache)) > 241 * 1024)
      assert.ok(requests >= 2 && requests <= 4)
      const first = requests
      await fetch(snap)
      assert.equal(requests, first)
    }
    assert.deepEqual((await worker.request('bots.avatarAssets', { keys: ['../../etc', 'upload:other'] })).assets, {})
    assert.deepEqual((await worker.request('bots.avatarAssets', { keys: Array(9).fill('mascot:B1') })).assets, {})
    const room = snap.groups[0]
    const request = { groupId: room.id, host: room.host, folderWorkspaceId: room.folderWorkspaceId! }
    const before = reads
    assert.equal((await worker.request('bots.openGroupChat', request)).workspaceId, 'folder:ws-0')
    assert.equal(reads, before)
    assert.ok(!(await worker.request('bots.openGroupChat', { ...request, host: 'mini-id' })).ok)
    now += 61_000
    assert.ok(!(await worker.request('bots.openGroupChat', request)).ok)
    online = false
    const stale = await worker.request('bots.snapshot', { force: true })
    assert.equal(stale.counts.all, 24)
    assert.equal(stale.groups.length, 6)
    assert.ok(stale.groups.every(g => !g.canOpenGroupChat && g.bots.every(b => b.hostUnreachable)))
    assert.ok(!(await worker.request('bots.openGroupChat', request)).ok)
    assert.deepEqual(worker.host.callsOf('workspace.open'), [{ workspaceId: 'folder:ws-0' }])
  } finally { await worker.deactivate() }
})

test('Studio 9-group regression keeps 28 links, 17 unique members, 15 solo Bots and batched portraits after status-bar expansion', async () => {
  const peer = { id: 'mini', name: 'Mac Mini', pairingRevision: 1 }
  const designs = 'B1 D1 E1 F1 G1 H1 H2 J1 L2 M1 O1 P3 R3 T1 T2 U1'.split(' ')
  const roster = Array.from({ length: 32 }, (_, i) => ({
    id: 'bot-' + i, name: '样例成员' + i, ...(i < 26 ? {} : { server: { name: peer.name, on: peer.name } })
  }))
  const portraits = roster.map((bot, i) => ({ id: bot.id, name: bot.name, avatar: 'mascot:' + designs[i % 16] }))
  const members = [[0, 1, 2, 3], [0, 4, 5], [4, 6, 7], [2, 8, 9], [0, 10], [3, 4, 11],
    [0, 12, 13], [4, 14, 15], [0, 1, 2, 16]]
  const rooms = parseDbBotGroups(members.map((ids, i) => ({
    id: 'studio-' + i, record: JSON.stringify({
      name: '项目' + i, folderWorkspaceId: 'studio-room-' + i, members: ids.map(n => ({ botId: roster[n].id }))
    })
  })))
  let launches = 0
  const catalog = new PairedCatalog({
    lists: async () => ({ groups: [], bots: portraits.slice(26) }), avatar: async () => null
  })
  const worker = await mountRoutingWorker(async args => {
    if (args[0] === 'environment') return cliJson({ environments: [peer] })
    if (args[0] === 'bot') return cliJson({ bots: roster })
    return cliJson({ worktrees: [] })
  }, {
    catalog, readDbBotGroups: async () => rooms,
    readLocalBotMeta: async () => ({ byId: new Map(portraits.slice(0, 26).map(b => [b.id, b])), byName: new Map() }),
    readMascotAssets: async ids => new Map(ids.map(id => ['mascot:' + id, 'data:image/webp;base64,UklGRg=='])),
    findFloatApp: async () => '/fixture.app',
    launchFloatApp: async () => { launches++; return { ok: true } }
  })
  try {
    assert.ok(String(await worker.command('bot-command-center.refresh')).includes('共 32 个 Bot'))
    assert.equal(launches, 1)
    const snapshot = await worker.request('bots.snapshot', {})
    assert.equal(getGroups(snapshot).length, 9)
    assert.equal(snapshot.groups.flatMap(g => g.bots).length, 28)
    assert.equal(new Set(snapshot.groups.flatMap(g => g.botIds)).size, 17)
    assert.equal(snapshot.soloBots.length, 15)
    assert.equal(getMiniItems(snapshot, null, 32).filter(item => item.kind === 'bot').length, 32)
    const cache: Record<string, string> = {}
    const batches: number[] = []
    const fetch = createAvatarFetcher(cache, async (keys: string[]) => {
      batches.push(keys.length)
      return worker.request('bots.avatarAssets', { keys })
    }, () => {})
    await fetch(snapshot)
    assert.deepEqual(batches, [8, 8])
    const bots: BotItem[] = getAllBotsFromSnapshot(snapshot)
    assert.equal(bots.filter(bot => resolveBotAvatarUrl(bot, snapshot, cache)).length, 32)
    for (const room of snapshot.groups) {
      const result = await worker.request('bots.openGroupChat', { groupId: room.id })
      assert.equal(result.workspaceId, 'folder:' + room.folderWorkspaceId)
    }
    assert.equal(worker.host.callsOf('workspace.open').length, 9)
  } finally { await worker.deactivate() }
})

test('Studio does not fetch its own directory again, duplicate bare folder selectors are refused and a restricted peer keeps its roster', async () => {
  const called: string[] = []
  const peer = { id: 'peer', name: 'Mac Mini', pairingRevision: 2 }
  let restricted = false
  const catalog = new PairedCatalog({
    lists: async t => {
      called.push(t.id)
      return restricted ? { unsupported: true } : {
        groups: [{ id: 'same', name: '同名', members: [{ botId: 'same' }], folderWorkspaceId: 'shared' }],
        bots: [{ id: 'same', avatar: 'mascot:B1' }]
      }
    }, avatar: async () => null
  })
  const worker = await mountRoutingWorker(async args => {
    if (args[0] === 'environment') return cliJson({ environments: [{ id: 'local' }, peer] })
    if (args[0] === 'bot') return cliJson({ bots: [{ id: 'same', name: 'B' },
      { id: 'same', name: 'B', server: { name: peer.name, on: peer.name } }] })
    return cliJson({ worktrees: [{ worktreeId: 'folder:shared' }] })
  }, { catalog, readDbBotGroups: async () => parseDbBotGroups([{ id: 'same', record: JSON.stringify({
    name: '同名', members: [{ botId: 'same' }], folderWorkspaceId: 'shared'
  }) }]) })
  try {
    const snap = await worker.request('bots.snapshot', {})
    assert.deepEqual(called, ['peer'])
    assert.equal(snap.groups.length, 2)
    assert.deepEqual(snap.groups.map(g => g.bots[0].host), ['local', 'peer'])
    assert.equal(new Set(snap.groups.map(g => g.id)).size, 2)
    assert.ok(snap.groups.every(g => !g.canOpenGroupChat))
    for (const groupId of ['same', ...snap.groups.map(g => g.id)]) {
      assert.equal((await worker.request('bots.openGroupChat', { groupId })).ok, false)
    }
    assert.deepEqual(worker.host.callsOf('workspace.open'), [])
    restricted = true
    const stale = await worker.request('bots.snapshot', { force: true })
    assert.equal(stale.counts.all, 2)
    assert.equal(stale.hosts.find(h => h.id === 'peer')?.catalogStatus, 'unsupported')
    assert.equal(stale.groups.length, 2)
    const notice = stale.hosts.find(h => h.id === 'peer')?.catalogNotice
    assert.equal(notice, 'Mac Mini 群目录版本受限，当前显示上次同步的 1 个群组。请更新本机与该节点的 Orca 后刷新。')
    assert.ok(stale.warnings?.includes(notice!))
    assert.equal(stale.hosts.find(h => h.id === 'local')?.catalogNotice, undefined)
  } finally { await worker.deactivate() }
})

test('valid remote groups are stored, shown with a notice after a restart, and stay closed until a live read confirms them', async () => {
  const peer = { id: 'peer', name: 'Mac mini', pairingRevision: 1 }
  let mode: 'ok' | 'unsupported' | 'local' | 'error' = 'ok'
  const mount = (storage = {}) => mountRoutingWorker(async args => {
    if (args[0] === 'environment') return cliJson({ environments: [peer] })
    if (args[0] === 'bot') return cliJson({ bots: [{ id: 'm', name: '成员', server: { name: peer.name, on: peer.name } }] })
    return cliJson({ worktrees: args.includes('--environment') ? [{ worktreeId: 'folder:room', hostId: 'local' }] : [] })
  }, { catalog: new PairedCatalog({ lists: async () => {
    if (mode === 'error') throw new Error('private')
    if (mode === 'local') return { unsupported: true, local: true }
    return mode === 'unsupported' ? { unsupported: true } : {
      groups: [{ id: 'g', name: '精读项目', folderWorkspaceId: 'room', members: [{ botId: 'm' }] }], bots: [{ id: 'm', avatar: 'mascot:B1' }]
    }
  }, avatar: async () => null }) }, storage)
  const first = await mount()
  const live = await first.request('bots.snapshot', { force: true })
  assert.equal(live.hosts.find(h => h.id === 'peer')?.catalogStatus, 'ready')
  assert.ok(live.groups[0].canOpenGroupChat)
  // The room itself opens, never the home of one of its members.
  first.host.respond('workspace.open', { opened: true })
  await first.request('bots.openGroupChat', { groupId: live.groups[0].id })
  assert.ok(JSON.stringify(first.host.callsOf('workspace.open')).includes('folder:room'))
  const storage = first.host.data().storage
  await first.deactivate()
  assert.ok(storage['pairedCatalog.v1'])
  for (const [next, status, text] of [['unsupported', 'unsupported', '版本受限'],
    ['local', 'unsupported', '原因在本机'], ['error', 'unreachable', '读取失败']] as const) {
    mode = next
    const again = await mount({ 'pairedCatalog.v1': storage['pairedCatalog.v1'], 'ui.colorScheme': 'dark' })
    try {
      const snap = await again.request('bots.snapshot', {})
      assert.equal(snap.colorScheme, 'dark')
      assert.equal(snap.hosts.find(h => h.id === 'peer')?.catalogStatus, status)
      assert.deepEqual(snap.groups.map(g => [g.name, g.bots.length, !!g.canOpenGroupChat]), [['精读项目', 1, false]])
      assert.ok(snap.warnings?.some(w => w.includes(text) && w.includes('上次同步的 1 个群组') && !w.includes('private')))
      // A cause on this computer must not blame the peer's version, or the reverse.
      if (next === 'local') assert.ok(!snap.warnings?.some(w => w.includes('版本受限')))
      else assert.ok(!snap.warnings?.some(w => w.includes('原因在本机')))
      assert.equal((await again.request('bots.openGroupChat', { groupId: snap.groups[0].id })).ok, false)
      assert.deepEqual(again.host.callsOf('workspace.open'), [])
    } finally { await again.deactivate() }
  }
})

test('a first build shows in the status bar, and a missing compiler leaves a copyable command', async () => {
  let reject: (reason: Error) => void = () => {}
  const worker = await mountRoutingWorker(async args => cliJson(args[0] === 'bot' ? { bots: [localBot] } : { worktrees: [] }), {
    findFloatApp: async () => null,
    launchFloatApp: async () => ({ ok: true }),
    buildFloatApp: async options => {
      options?.progress?.(FIRST_BUILD + ' 编译约需 1–3 分钟，完成后自动打开。')
      return new Promise<string>((_, fail) => { reject = fail })
    }
  })
  const bar = () => (worker.host.callsOf('statusBar.update').at(-1) as { text: string; tooltip: string })
  const tick = () => new Promise(resolve => setTimeout(resolve, 10))
  try {
    await worker.request('bots.snapshot', {})
    await worker.request('bots.openFloatWindow')
    await tick()
    assert.equal(bar().text, '正在为本机首次构建小窗…')
    assert.equal((await worker.request('bots.floatWindowStatus')).phase, 'building')
    reject(new FloatBuildError('请运行 ' + INSTALL_TOOLS, INSTALL_TOOLS))
    await tick()
    const status = await worker.request('bots.floatWindowStatus')
    assert.deepEqual([status.phase, status.command], ['failed', 'xcode-select --install'])
    assert.equal(bar().text, '小窗待安装编译工具')
    assert.ok(bar().tooltip.includes('xcode-select --install'))
    // Everything in the sidebar keeps working without the window.
    assert.equal((await worker.request('bots.snapshot', { force: true })).counts.all, 1)
  } finally { await worker.deactivate() }
})

test('enumeration outages retain a read-only directory until recovery or confirmed removal; collisions cannot inherit an identity', async () => {
  const peer = { id: 'first', name: 'Mac Studio', pairingRevision: 1 }
  const conflict = { id: 'second', name: peer.id, pairingRevision: 1 }
  let stage = 'normal'
  let directoryReads = 0
  const catalog = new PairedCatalog({ lists: async t => {
    directoryReads++
    return t.id !== peer.id ? { groups: [], bots: [] } : {
      groups: [{ id: 'one', name: '项目', folderWorkspaceId: 'room', members: [{ botId: 'same' }] }],
      bots: [{ id: 'same', avatar: 'mascot:B1' }]
    }
  }, avatar: async () => null })
  const worker = await mountRoutingWorker(async args => {
    if (args[0] === 'environment') {
      if (stage === 'outage') throw new Error('timeout')
      return cliJson({ environments: stage === 'removed' ? [] : stage === 'collision' ? [peer, conflict] : [peer] })
    }
    if (args[0] === 'bot') {
      assert.equal(args[1], 'list')
      return cliJson({ bots: stage === 'removed' ? [] : [{ id: 'same', name: '同名助手',
        server: { on: stage === 'collision' ? peer.id : peer.name, name: peer.name } }] })
    }
    return cliJson({ worktrees: args.includes('--environment') ? [{ worktreeId: 'folder:room', hostId: 'local' }] : [] })
  }, { catalog })
  try {
    const refresh = () => worker.request('bots.snapshot', { force: true })
    const baseline = await refresh()
    assert.ok(baseline.groups[0].canOpenGroupChat)
    await worker.request('bots.saveCustomGroups', { groups: [] })
    assert.equal(directoryReads, 1)
    stage = 'outage'
    for (let i = 0; i < 2; i++) {
      const s = await refresh()
      assert.equal(s.groups[0].bots[0].host, peer.id)
      assert.equal(s.groups[0].catalogStatus, 'syncing')
      assert.ok(!s.groups[0].canOpenGroupChat)
      assert.equal(directoryReads, 1)
      assert.ok(!(await worker.request('bots.openGroupChat', { groupId: s.groups[0].id })).ok)
      assert.ok(!(await worker.request('bots.listChats', { host: peer.id, botName: '同名助手' })).ok)
    }
    stage = 'normal'
    assert.ok((await refresh()).groups[0].canOpenGroupChat)
    stage = 'collision'
    const snap = await refresh()
    assert.equal(snap.groups[0].bots.length, 0)
    assert.equal(snap.soloBots[0].avatarKey, null)
    assert.ok(snap.soloBots[0].routeUnavailable)
    assert.ok(!(await worker.request('bots.openChat', { host: snap.soloBots[0].host, botName: '同名助手' })).ok)
    assert.deepEqual(worker.host.callsOf('workspace.open'), [])
    stage = 'removed'
    assert.equal((await refresh()).groups.length, 0)
    stage = 'outage'
    assert.equal((await refresh()).groups.length, 0)
    for (const on of ['local', '', '--bad']) {
      assert.deepEqual(parseBotListJson(cliJson({ bots: [{ name: '伪本机', server: { on } }] })), [])
    }
  } finally { await worker.deactivate() }
})

test('bots.updatePinnedTarget persists in orca.storage, preserves offline keys, serializes updates and broadcasts', async () => {
  let online = true
  const worker = await mountRoutingWorker(async (args) => {
    if (args[0] === 'bot' && args[1] === 'list') {
      return cliJson({
        bots: [
          { id: 'b1', name: '甲助手', agent: 'codex', paused: false },
          { id: 'b2', name: '乙助手', agent: 'claude', paused: false },
          ...(online ? [{ id: 'r1', name: '远端助手', agent: 'codex', paused: false, server: { name: 'Mac Mini', on: 'mini-1' } }] : [])
        ],
        unreachable: online ? [] : ['mini-1']
      })
    }
    return cliJson({ worktrees: [] })
  }, {
    readDbBotGroups: async () => parseDbBotGroups([
      { id: 'g1', record: JSON.stringify({ name: '一组', folderWorkspaceId: 'ws-g1', members: ['b1'] }) },
      { id: 'g2', record: JSON.stringify({ name: '二组', folderWorkspaceId: 'ws-g2', members: [] }) }
    ])
  })

  try {
    const initial = await worker.request('bots.snapshot', { force: true })
    assert.deepEqual(initial.pinnedTargets, { groups: [], bots: [] })
    assert.deepEqual(initial.groups.map((g) => g.id), ['db:g1', 'db:g2'])

    // Pin g2 -> moves ahead of g1
    const pinG2 = await worker.request('bots.updatePinnedTarget', { kind: 'group', key: 'db:g2', action: 'pin' })
    assert.equal(pinG2.ok, true)
    assert.deepEqual(pinG2.pinnedTargets.groups, ['db:g2'])
    assert.deepEqual(pinG2.snapshot?.groups.map((g) => g.id), ['db:g2', 'db:g1'])

    // Pin remote bot & local bot in parallel (serialized cleanly)
    const [rPin, b2Pin] = await Promise.all([
      worker.request('bots.updatePinnedTarget', { kind: 'bot', key: 'mini-1::r1', action: 'pin' }),
      worker.request('bots.updatePinnedTarget', { kind: 'bot', key: 'local::b2', action: 'pin' })
    ])
    assert.equal(rPin.ok, true)
    assert.equal(b2Pin.ok, true)
    assert.deepEqual(b2Pin.pinnedTargets.bots, ['mini-1::r1', 'local::b2'], 'a new Bot never moves the others')

    // Drag local bot in front, name it, then moveTop puts remote bot first again
    const placed = await worker.request('bots.updatePinnedTarget', { kind: 'bot', key: 'local::b2', action: 'place', before: 'mini-1::r1' })
    assert.deepEqual(placed.pinnedTargets.bots, ['local::b2', 'mini-1::r1'])
    const named = await worker.request('bots.updatePinnedTarget', { kind: 'bot', key: 'local::b2', action: 'rename', name: '短名' })
    assert.deepEqual(named.snapshot?.pinnedTargets?.names, { 'local::b2': '短名' })
    const reread = await worker.request('bots.snapshot', { force: true })
    assert.deepEqual(reread.pinnedTargets, { groups: ['db:g2'], bots: ['local::b2', 'mini-1::r1'], names: { 'local::b2': '短名' } })
    await worker.request('bots.updatePinnedTarget', { kind: 'bot', key: 'local::b2', action: 'rename', name: ' ' })
    const moved = await worker.request('bots.updatePinnedTarget', { kind: 'bot', key: 'mini-1::r1', action: 'moveTop' })
    assert.deepEqual(moved.pinnedTargets.bots, ['mini-1::r1', 'local::b2'])

    // Peer goes offline: pinned remote key must NOT be dropped from storage or snapshot
    online = false
    const offlineSnap = await worker.request('bots.snapshot', { force: true })
    assert.deepEqual(offlineSnap.pinnedTargets, {
      groups: ['db:g2'],
      bots: ['mini-1::r1', 'local::b2']
    })

    // Unpin g2 -> restores natural group order [db:g1, db:g2]
    const unpinned = await worker.request('bots.updatePinnedTarget', { kind: 'group', key: 'db:g2', action: 'unpin' })
    assert.equal(unpinned.ok, true)
    assert.deepEqual(unpinned.pinnedTargets.groups, [])
    assert.deepEqual(unpinned.snapshot?.groups.map((g) => g.id), ['db:g1', 'db:g2'])

    // Invalid action / empty key rejected cleanly
    const bad = await worker.request('bots.updatePinnedTarget', { kind: 'bot', key: '   ', action: 'pin' })
    assert.equal(bad.ok, false)

    // Panel received bots.updated broadcasts
    assert.ok(worker.posts.some((p) => p.event === 'bots.updated'))
  } finally {
    await worker.deactivate()
  }
})
