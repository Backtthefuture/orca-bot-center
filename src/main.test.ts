// Automated tests for Bot Command Center worker & data parsing logic.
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
import { activateWithDeps, deactivate, type WorkerDeps } from './main'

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
const pairedInput = {
  targetType: 'bot' as const, botId: pairedBot.id, botName: pairedBot.name, host: pairedHost
}

function cliJson(result: unknown): string {
  return JSON.stringify({ ok: true, result })
}

async function mountRoutingWorker(runOrcaCli: WorkerDeps['runOrcaCli']) {
  return mountWorker({
    default: (orca: OrcaWorkerApi) => activateWithDeps(orca, {
      enablePolling: false,
      remoteTimeoutMs: 50,
      readLocalBotMeta: async () => ({ byId: new Map(), byName: new Map() }),
      readMascotAssets: async () => new Map(),
      readDbBotGroups: async () => [],
      runOrcaCli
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
    assert.deepEqual(opens.at(-1), ['bot', 'chats', 'open', 'home', '--bot', local.name, '--focus', '--json'])
  }
  assert.equal(worker.host.callsOf('workspace.open').length, 0)
  await worker.deactivate()
})

for (const targetType of ['bot', 'chat'] as const) {
  test(`revalidates a local ${targetType} after 4263 ms but blocks timeout and identity mismatch`, async () => {
    const local = { id: 'local-id', name: '示例本地' }
    const chatId = targetType === 'bot' ? 'home' : 'history'
    const input = {
      targetType, host: 'local', botId: local.id, botName: local.name,
      ...(targetType === 'chat' ? { chatId } : {})
    }
    let elapsedMs = 4263
    let rosterId = local.id
    const limits: (number | undefined)[] = []
    const calls: string[][] = []
    const worker = await mountRoutingWorker(async (args, limit) => {
      calls.push(args)
      if (args[1] === 'list') {
        limits.push(limit)
        // Model the CLI deadline without sleeping or invoking a real command.
        if (limit !== undefined && elapsedMs > limit) throw Object.assign(new Error('timeout'), { killed: true })
        return cliJson({ bots: [{ ...local, id: rosterId }] })
      }
      if (args[2] === 'open') return cliJson({ focused: true, chatId: args[3] })
      return cliJson({ chats: [{ id: 'home', home: true }, { id: 'history' }] })
    })
    const result = await worker.request('bots.openChat', input)
    assert.deepEqual(result, { ok: true, targetType, chatId })
    assert.deepEqual(calls, [
      ['bot', 'list', '--json'],
      ['bot', 'chats', '--bot', local.name, '--json'],
      ['bot', 'chats', 'open', chatId, '--bot', local.name, '--focus', '--json']
    ])

    calls.length = 0
    elapsedMs = 8001
    const timeout = await worker.request('bots.openChat', input)
    assert.equal(timeout.ok, false)
    assert.equal(timeout.code, 'open_failed')
    elapsedMs = 4263
    rosterId = 'replacement'
    const mismatch = await worker.request('bots.openChat', input)
    assert.equal(mismatch.ok, false)
    assert.equal(mismatch.code, 'missing_bot')
    assert.deepEqual(limits, [8000, 8000, 8000])
    assert.deepEqual(calls, [['bot', 'list', '--json'], ['bot', 'list', '--json']])
    assert.equal(worker.host.callsOf('workspace.open').length, 0)
    await worker.deactivate()
  })
}

test('keeps the 2 second roster deadline for remote history and never falls back on timeout', async () => {
  const calls: { args: string[]; limit?: number }[] = []
  const worker = await mountRoutingWorker(async (args, limit) => {
    calls.push({ args, limit })
    throw Object.assign(new Error('timeout'), { killed: true })
  })
  const result = await worker.request('bots.openChat', { ...pairedInput, targetType: 'chat', chatId: 'history' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'open_failed')
  assert.deepEqual(calls, [{ args: ['bot', 'list', '--json'], limit: 2000 }])
  assert.equal(worker.host.callsOf('workspace.open').length, 0)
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

test('retries a transient roster read only on the requested node, within one budget, and opens once', async () => {
  const native = { id: pairedBot.id, name: pairedBot.name }
  for (const fault of ['timeout', 'exception', 'reset', 'incomplete']) {
    const calls: string[][] = []
    const limits: number[] = []
    let finishLate: ((raw: string) => void) | undefined
    const worker = await mountRoutingWorker(async (args, limit) => {
      calls.push(args)
      if (args[1] === 'ps') return cliJson({ worktrees: [pairedHome] })
      limits.push(limit ?? 0)
      if (calls.length === 1) {
        if (fault === 'timeout') return new Promise<string>((resolve) => {
          const watchdog = setTimeout(() => resolve(cliJson({ bots: [] })), 250)
          finishLate = (raw) => { clearTimeout(watchdog); resolve(raw) }
        })
        if (fault === 'exception') throw new Error('temporary read failure')
        if (fault === 'reset') throw Object.assign(new Error('reset'), { code: 'ECONNRESET' })
        return '{"ok":true,"result":'
      }
      // The same Bot on its own server has no server.on. Ignore forwarded peers.
      return cliJson({ bots: [native, { ...pairedBot, server: { on: 'elsewhere' } }] })
    })
    const result = await worker.request('bots.openChat', { ...pairedInput, folderWorkspaceId: 'paired-home' })
    finishLate?.(cliJson({ bots: [pairedBot] }))
    await Promise.resolve()
    assert.deepEqual(result, { ok: true, targetType: 'bot', workspaceId: 'folder:paired-home' })
    assert.deepEqual(calls, [
      ['bot', 'list', '--json'],
      ['bot', 'list', '--json', '--environment', pairedHost],
      ['worktree', 'ps', '--json', '--environment', pairedHost]
    ])
    assert.ok(limits.every((ms) => ms > 0) && limits[0] + limits[1] <= 50)
    assert.deepEqual(worker.host.callsOf('workspace.open'), [{ workspaceId: 'folder:paired-home' }])
    await worker.deactivate()
  }
})

test('never replaces a failed fresh roster with cached identity or retries a negative answer', async () => {
  const native = { name: pairedBot.name, id: pairedBot.id }
  const cases = [
    { first: 'throw', next: 'throw', code: 'open_failed', reads: 2 },
    { first: 'throw', next: 'hang', code: 'open_failed', reads: 2 },
    { first: 'throw', next: cliJson({ bots: [], unreachable: [pairedHost] }), code: 'remote_host_unreachable', reads: 2 },
    { first: 'throw', next: cliJson({ bots: [{ name: pairedBot.name }] }), code: 'missing_bot', reads: 2 },
    { first: 'throw', next: cliJson({ bots: [{ ...native, id: 'replaced' }] }), code: 'missing_bot', reads: 2 },
    { first: 'throw', next: cliJson({ bots: [{ ...native, server: { on: 'other' } }] }), code: 'missing_bot', reads: 2 },
    { first: 'throw', next: cliJson({ bots: [{ ...native, client: { name: 'other' } }] }), code: 'missing_bot', reads: 2 },
    { first: 'throw', next: cliJson({ bots: [native, native] }), code: 'missing_bot', reads: 2 },
    { first: cliJson({ bots: [], unreachable: [pairedHost] }), code: 'remote_host_unreachable', reads: 1 },
    { first: cliJson({ bots: [{ ...pairedBot, id: 'different' }] }), code: 'missing_bot', reads: 1 },
    { first: cliJson({ bots: [] }), code: 'missing_bot', reads: 1 },
    { first: '{"ok":false}', code: 'open_failed', reads: 1 },
    { first: 'cli-denied', code: 'open_failed', reads: 1 },
    { first: 'denied', code: 'open_failed', reads: 1 }
  ]
  for (const scenario of cases) {
    let warmup = true
    const calls: string[][] = []
    const worker = await mountRoutingWorker(async (args) => {
      if (warmup) return args[1] === 'list' ? cliJson({ bots: [pairedBot] })
        : cliJson({ worktrees: args.includes('--environment') ? [pairedHome] : [] })
      calls.push(args)
      const reply = calls.length === 1 ? scenario.first : scenario.next
      if (reply === 'throw') throw new Error('temporary read failure')
      if (reply === 'hang') return new Promise<string>((resolve) => {
        setTimeout(() => resolve(cliJson({ bots: [native] })), 150)
      })
      if (reply === 'cli-denied') throw Object.assign(new Error('refused'), { stdout: '{"ok":false}' })
      if (reply === 'denied') throw Object.assign(new Error('denied'), { code: 'EACCES' })
      return reply ?? cliJson({ bots: [native] })
    })
    const snap = await worker.request('bots.snapshot', { force: true })
    assert.equal(snap.soloBots[0].folderWorkspaceId, 'paired-home')
    warmup = false
    const result = await worker.request('bots.openChat', { ...pairedInput, folderWorkspaceId: 'paired-home' })
    assert.equal(result.code, scenario.code)
    assert.equal(calls.length, scenario.reads)
    assert.ok(calls.every((args) => args[0] === 'bot' && args[1] === 'list'))
    assert.equal(worker.host.callsOf('workspace.open').length, 0)
    await worker.deactivate()
  }
})

test('revalidates Bot identity and workspace on click, refusing stale and forged panel data', async () => {
  let roster = [pairedBot]
  let homes = [pairedHome]
  const worker = await mountRoutingWorker(async (args) => {
    if (args[1] === 'list') return cliJson({ bots: roster })
    if (args[1] === 'ps') return cliJson({ worktrees: args.includes('--environment') ? homes : [] })
    throw new Error('Unexpected chat fallback')
  })
  const snapshot = await worker.request('bots.snapshot', { force: true })
  const oldId = snapshot.soloBots[0].folderWorkspaceId
  assert.equal(oldId, 'paired-home')
  homes = [{ ...pairedHome, worktreeId: 'folder:replacement', address: undefined }]
  for (const folderWorkspaceId of [oldId!, 'folder:another-bot', 'folder:folder:replacement', '']) {
    const result = await worker.request('bots.openChat', { ...pairedInput, folderWorkspaceId })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'workspace_mismatch')
    assert.ok(result.message?.includes('刷新'))
  }
  for (const change of [{ botId: 'other-id' }, { botName: 'other-name' }, { host: 'other' }, { host: 'local' }]) {
    const result = await worker.request('bots.openChat', { ...pairedInput, ...change })
    assert.equal(result.code, 'missing_bot')
  }
  roster = [{ ...pairedBot, id: 'new-bot' }, pairedBot]
  assert.equal((await worker.request('bots.openChat', pairedInput)).code, 'missing_bot')
  roster = [pairedBot]
  homes = [{ ...pairedHome, botHome: false }]
  const missing = await worker.request('bots.openChat', { ...pairedInput, folderWorkspaceId: 'paired-home' })
  assert.equal(missing.code, 'missing_workspace_id')
  assert.ok(missing.message?.includes('主工作区 ID'))
  assert.equal(worker.host.callsOf('workspace.open').length, 0)
  homes = [pairedHome]
  const result = await worker.request('bots.openChat', { ...pairedInput, folderWorkspaceId: 'folder:paired-home' })
  assert.deepEqual(result, { ok: true, targetType: 'bot', workspaceId: 'folder:paired-home' })
  assert.deepEqual(worker.host.callsOf('workspace.open'), [{ workspaceId: 'folder:paired-home' }])
  await worker.deactivate()
})

test('reports unreachable nodes even with no Bot rows and rejects failed or malformed ps replies', async () => {
  let offline = true
  let output = ''
  let requests = 0
  const worker = await mountRoutingWorker(async (args) => {
    if (args[1] === 'list') {
      return offline ? cliJson({ bots: [], unreachable: [{ name: pairedHost }] }) : cliJson({ bots: [pairedBot] })
    }
    requests++
    return output
  })
  const failed = await worker.request('bots.openChat', pairedInput)
  assert.equal(failed.code, 'remote_host_unreachable')
  assert.ok(failed.message?.includes('离线或不可达'))
  assert.equal(requests, 0)
  offline = false
  for (output of ['bad JSON', '{"ok":false,"result":{"worktrees":[]}}', '{}']) {
    const res = await worker.request('bots.openChat', pairedInput)
    assert.equal(res.code, 'remote_host_unreachable')
  }
  assert.equal(requests, 3)
  assert.equal(worker.host.callsOf('workspace.open').length, 0)
  await worker.deactivate()
})

test('never opens from a truncated or unverified Bot list and keeps malformed remote records isolated', async () => {
  let roster = cliJson({ bots: [pairedBot] })
  let page = cliJson({ worktrees: [pairedHome], truncated: true, totalCount: 400 })
  const worker = await mountRoutingWorker(async (args) => {
    if (args[1] === 'list') return roster
    return args.includes('--environment') ? page : cliJson({ worktrees: [] })
  })
  const truncated = await worker.request('bots.openChat', pairedInput)
  assert.equal(truncated.code, 'missing_workspace_id')
  page = cliJson({ worktrees: [null, { ...pairedHome, agents: [null, { state: 1 }] }] })
  const snapshot = await worker.request('bots.snapshot', { force: true })
  assert.equal(snapshot.soloBots[0].folderWorkspaceId, 'paired-home')
  roster = '{"ok":false}'
  const unavailable = await worker.request('bots.openChat', { ...pairedInput, folderWorkspaceId: 'paired-home' })
  assert.equal(unavailable.code, 'open_failed')
  assert.ok(unavailable.message?.includes('无法核实'))
  assert.equal(worker.host.callsOf('workspace.open').length, 0)
  await worker.deactivate()
})

test('retries a truncated node page and requires the desktop to confirm workspace.open', async () => {
  const commands: string[][] = []
  const worker = await mountRoutingWorker(async (args) => {
    commands.push(args)
    if (args[1] === 'list') return cliJson({ bots: [pairedBot] })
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
    if (args[1] === 'list') return cliJson({ bots: [pairedBot, { id: 'local-bot', name: '本机助手' }] })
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
  const local = { targetType: 'bot' as const, botName: '本机助手', botId: 'local-bot', host: 'local' }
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
    ['bot', 'chats', 'open', 'home', '--bot', local.botName, '--focus', '--json'],
    ['bot', 'chats', 'open', 'history', '--bot', pairedBot.name, '--focus', '--json', '--environment', pairedHost]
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

test('builds two-tier snapshot with custom groups taking precedence over db groups', () => {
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
  assert.deepEqual(snapshot.groups[1].botIds, ['id-dev'])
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
  assert.equal(saved.snapshot.groups.length, 1)
  assert.equal(saved.snapshot.groups[0].name, '示例自定义组')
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
  assert.deepEqual(cliCalls.slice(beforeClick), [
    ['bot', 'list', '--json'],
    ['worktree', 'ps', '--json', '--environment', pairedHost]
  ])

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
        return JSON.stringify({ ok: true, result: { worktrees: [] } })
      }
      if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open') {
        return JSON.stringify({ ok: true, result: { focused: true } })
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        const botName = args[args.indexOf('--bot') + 1]
        if (botName === '仅代理会话Bot') {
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

  // 5. Real single-bot open skips proxy sessions and opens Home Chat
  const realHome = await worker.request('bots.openChat', {
    targetType: 'bot',
    botName: '示例项目团队设计师'
  })
  assert.equal(realHome.ok, true)
  assert.equal(realHome.targetType, 'bot')
  assert.equal(realHome.chatId, 'designer-home')
  assert.ok(cliCalls.some((c) => c.includes('open') && c.includes('designer-home')))
  assert.equal(cliCalls.some((c) => c.includes('bot-group-member-')), false)

  await worker.deactivate()
})
