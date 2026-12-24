// Automated tests for Bot Command Center worker & data parsing logic.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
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
import { activateWithDeps, deactivate, readLocalIdentities, type WorkerDeps } from './main'
import { createInitialPanelState, getAllBotsFromSnapshot, getVisibleSections } from './panel-core.js'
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

async function mountRoutingWorker(runOrcaCli: WorkerDeps['runOrcaCli'], overrides: Partial<WorkerDeps> = {}) {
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
    host: mockHost({ results: {
      'agents.list': { agents: [] },
      'statusBar.update': { ok: true },
      'workspace.open': { opened: true }
    } })
  })
}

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
    assert.equal(status().tooltip, failed.rosterError?.message)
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

test('logs a sanitized first stderr line on read_failed without exposing credentials', async () => {
  const secret = 'demo-placeholder-value'
  const marker = 'backend reported failure'
  const worker = await mountRoutingWorker(async () => {
    throw Object.assign(new Error('Command failed'), {
      code: 1,
      stderr: `Authorization: Bearer ${secret} ${marker}\nsecond line must not be logged\ntoken=${secret}`
    })
  })
  const snapshot = await worker.request('bots.snapshot', { force: true })
  assert.equal(snapshot.rosterError?.code, 'read_failed')
  assert.equal(JSON.stringify(snapshot).includes(secret), false)
  const log = worker.logs.find((line) => line.startsWith('bots read_failed:'))
  assert.ok(log, 'expected a read_failed log line')
  assert.ok(log!.includes(marker))
  assert.equal(log!.includes(secret), false)
  assert.equal(log!.includes('second line must not be logged'), false)
  assert.ok(log!.includes('***'))
  await worker.deactivate()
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
  assert.deepEqual(snapshot.unreachableHosts?.sort(), ['broken', 'empty-node', 'env-offline', 'slow'])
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
    assert.equal(byId(id)?.hostUnreachable, true)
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
    assert.equal((await worker.request('bots.openChat', pairedInput)).code, 'remote_host_unreachable')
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
        assert.deepEqual(worker.host.callsOf('storage.set'), [])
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
      assert.deepEqual(worker.host.callsOf('storage.set'), [])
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
    assert.deepEqual(Object.keys(worker.host.data().storage), ['customGroups'])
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
  assert.equal(snap.avatarAssets['mascot:P3'], 'data:image/webp;base64,UklGRg==')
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
  assert.equal(snap.groups.find((g) => g.id === 'db:remote-unsynced')?.canOpenGroupChat, false)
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
  assert.ok(missingWsRes.message?.includes('缺少关联的群聊工作区 ID'))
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
  assert.ok(failedWsRes.message?.includes('workspace not listed on desktop'))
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
