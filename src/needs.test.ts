// Questions waiting for the owner: parsing, caching, own marks and exact jumps.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { buildBotsSnapshot, formatStatusBarSummary, latestExchange, type RawBotEntry } from './data'
import { activateWithDeps, deactivate } from './main'
import { NEEDS_TTL_MS, NeedsStore, normalizeSeen, parseNeeds, plainLine, RECENT_MS } from './needs'
import type { BotsSnapshot } from './protocol'

const now = 1_800_000_000_000
const alpha = { host: 'local', id: 'a', name: '甲' }
const beta = { host: 'mini', id: 'b', name: '乙' }

function item(uid: string, extra: Record<string, unknown> = {}) {
  return { uid, status: 'needs_you', title: '事项 ' + uid, owner: { botId: 'a' }, chat: { id: 'chat-' + uid, kind: 'chat' },
    question: { eventId: 'e-' + uid, asked: { at: now - 1000 }, gist: '背景 ' + uid,
      decisions: [{ question: '选哪个 ' + uid + '？', replies: [{ label: '甲案' }, { label: '乙案' }] }] },
    lastActivityAt: now, ...extra }
}
const reply = (botId: string, items: unknown[]) => JSON.stringify({ ok: true, result: { botId, items } })

test('items become one-line questions, and anything not addressed to the owner now is left out', () => {
  const parsed = parseNeeds(reply('a', [item('1'), item('2', { status: 'done' }), item('3', { snoozedUntil: now + 1 }),
    item('4', { owner: { botId: 'other' } }), item('5', { question: { text: '**看** [文档](https://x.test)\n\n- 然后\n- 决定' }, chat: { kind: 'home', id: 'chat:h' } })]),
  alpha, now)!
  assert.deepEqual(parsed.map(n => n.key), ['["local","1"]', '["local","5"]'])
  assert.equal(parsed[0].question, '选哪个 1？')
  assert.deepEqual(parsed[0].options, ['甲案', '乙案'])
  assert.equal(parsed[1].question, '看 文档 然后 决定')
  assert.deepEqual([parsed[1].home, parsed[1].chatId, parsed[1].askedAt], [true, 'h', now])
  assert.equal(parseNeeds(reply('other', []), alpha, now), null, 'another Bot answered')
  assert.equal(parseNeeds('{"ok":false,"error":{}}', alpha, now), null)
  assert.equal(parseNeeds('oops', alpha, now), null)
  assert.deepEqual(parseNeeds(reply('a', []), alpha, now), [])
  assert.equal([...plainLine('好'.repeat(50), 10)].length, 10)
})

test('a failed read keeps the last answer and says so, and a dead node is not asked once per Bot', async () => {
  let up = true
  const calls: string[][] = []
  const store = new NeedsStore(async args => {
    calls.push(args)
    if (args.includes('mini') && !up) throw new Error('unreachable')
    return reply(args[4], [item('x', { owner: { botId: args[4] } })])
  }, () => now)
  const crowd = Array.from({ length: 12 }, (_, i) => ({ host: 'mini', id: 'm' + i, name: 'm' + i }))
  const targets = [alpha, ...crowd]
  assert.equal(store.view(targets, {}, new Set()), undefined, 'unread is not "nothing waiting"')
  assert.equal(await store.refresh(targets), true)
  assert.equal(store.view(targets, {}, new Set())!.total, 13)
  assert.ok(calls.every(args => args.includes('needs-you') && args.includes('list')), 'reads only')
  up = false
  calls.length = 0
  await store.refresh(targets)
  assert.ok(calls.filter(args => args.includes('mini')).length <= 6)
  const view = store.view(targets, {}, new Set())!
  assert.deepEqual([view.total, view.failedHosts], [13, ['mini']])
  calls.length = 0
  await store.refresh(targets, undefined, new Set(['mini']))
  assert.equal(calls.length, 1, 'a known offline node is not contacted')
  assert.equal(store.view(targets, {}, new Set(['mini']))!.items.filter(n => n.stale).length, 12)
  await store.refresh([alpha])
  assert.equal(store.view([alpha, ...crowd], {}, new Set())!.total, 1, 'a removed Bot leaves nothing behind')
})

test('a targeted read during a full pass still happens, and the timer belongs to full passes', async () => {
  let time = now
  const calls: string[] = []
  const store = new NeedsStore(async args => { calls.push(args[4]); return reply(args[4], []) }, () => time)
  const full = store.refresh([alpha, beta])
  const one = store.refresh([alpha, beta], new Set(['a']))
  await Promise.all([full, one])
  assert.deepEqual(calls.sort(), ['a', 'a', 'b'])
  assert.equal(store.due, false)
  time += NEEDS_TTL_MS
  await store.refresh([alpha, beta], new Set(['a']))
  assert.equal(store.due, true)
})

test('marks follow the question, not the item, and stay bounded', async () => {
  let event = 'e1'
  const store = new NeedsStore(async () => reply('a', [item('1', { question: { eventId: event, gist: '?' } })]), () => now)
  await store.refresh([alpha])
  const seen = { '["local","1"]': 'e1' }
  assert.equal(store.view([alpha], seen, new Set())!.items[0].seen, true)
  event = 'e2'
  await store.refresh([alpha])
  assert.equal(store.view([alpha], seen, new Set())!.items[0].seen, undefined)
  assert.deepEqual(normalizeSeen({ a: 'x', b: 1 }), { a: 'x' })
  assert.deepEqual(normalizeSeen(['x']), {})
  assert.equal(Object.keys(normalizeSeen(Object.fromEntries(Array.from({ length: 900 }, (_, i) => ['k' + i, 'v'])))).length, 500)
})

test('previews use the Bot\'s own latest chat and skip rooms and machine mail', () => {
  const bot: RawBotEntry = { id: 'a', name: '甲', agent: 'claude', paused: false, specialty: '', host: 'local', hostLabel: '本机', chatsCount: 1, hasHomeChat: true }
  const row = { bot: '甲', hostId: 'local' }
  assert.deepEqual(latestExchange(bot, [{ ...row, agents: [
    { updatedAt: 1, prompt: '旧问题', lastAssistantMessage: '旧回答' },
    { updatedAt: 3, orcaSessionId: 'bot-group-member-1', prompt: '群里的话', lastAssistantMessage: '群里的回答' },
    { updatedAt: 2, prompt: '──── From: other', botLatestRequest: { text: '帮我看看' }, lastAssistantMessage: '**看完了**' }
  ] }]), { lastAsked: '帮我看看', lastSaid: '看完了' })
  assert.deepEqual(latestExchange(bot, [{ ...row, agents: [{ updatedAt: 2, prompt: '[Orca: resume', lastAssistantMessage: '好' }] }]), { lastSaid: '好' })
  assert.deepEqual(latestExchange({ ...bot, id: 'z', name: '丙' }, [{ ...row, agents: [{ prompt: '问' }] }]), {})
  assert.equal(RECENT_MS, 86_400_000)
  const counts = { all: 3, waiting: 1, working: 1, idle: 1, paused: 0 }
  assert.equal(formatStatusBarSummary(counts, 2).text, '3 件等你 · 1 运行')
  assert.equal(buildBotsSnapshot({ rawBots: [bot], localMetaById: new Map(), localMetaByName: new Map(), worktrees: [], liveSignals: [],
    dbGroups: [], customGroups: [] }).needs, undefined)
})

async function mount(options: { chats?: unknown[]; storage?: Record<string, JsonValue> } = {}) {
  const calls: string[][] = []
  const env = { id: 'env-1', name: '100.64.0.9', pairingRevision: 1 }
  const run = async (args: string[]) => {
    calls.push(args)
    const at = args.join(' ')
    if (at.startsWith('bot item list')) {
      const id = args[4]
      return reply(id, id === 'a' ? [item('chat'), item('room', { chat: { kind: 'chat', id: 'bot-group-member-9' } })]
        : [item('far', { owner: { botId: 'b' } })])
    }
    if (at.startsWith('bot chats open')) return JSON.stringify({ ok: true, result: { focused: true, chatId: args[3] } })
    if (at.startsWith('bot chats')) return JSON.stringify({ ok: true, result: { chats: options.chats ?? [] } })
    if (at.startsWith('bot list')) return JSON.stringify({ ok: true, result: { bots: at.includes('--environment')
      ? [{ id: 'b', name: '乙' }] : [{ id: 'a', name: '甲' }, { id: 'b', name: '乙', server: { on: 'env-1', name: env.name } }] } })
    if (at.startsWith('worktree ps')) return JSON.stringify({ ok: true, result: { worktrees: at.includes('--environment')
      ? [{ worktreeId: 'folder:hb', bot: '乙', hostId: 'local', botHome: true, environment: { id: 'env-1' } }]
      : [{ worktreeId: 'folder:ha', bot: '甲', hostId: 'local', botHome: true }] } })
    throw new Error('unexpected ' + at)
  }
  const worker = await mountWorker({
    default: (orca: OrcaWorkerApi) => activateWithDeps(orca, {
      enablePolling: false, remoteTimeoutMs: 200, runOrcaCli: run, needs: new NeedsStore(run, () => now), now: () => now,
      readLocalBotMeta: async () => ({ byId: new Map(), byName: new Map() }), readMascotAssets: async () => new Map(),
      readLocalIdentities: async () => [{ id: 'a', name: '甲' }],
      readDbBotGroups: async () => [{ id: 'db:g', rawId: 'g', name: '群', icon: '', host: 'local', folder: null, folderWorkspaceId: 'room',
        memberKeys: ['a'], memberSessions: [{ botId: 'a', sessionId: 'bot-group-member-9' }], latestPreview: null, latestAuthor: null, lastActivityAt: null }]
    }), deactivate
  }, { host: mockHost({ storage: options.storage ?? {}, results: { 'agents.list': { agents: [] }, 'statusBar.update': { ok: true }, 'workspace.open': { opened: true } } }) })
  await worker.request('bots.snapshot', { force: true })
  let snapshot!: BotsSnapshot
  for (let i = 0; i < 50 && !snapshot?.needs; i++) {
    await new Promise(resolve => setTimeout(resolve, 5))
    snapshot = await worker.request('bots.snapshot', undefined) as BotsSnapshot
  }
  return { worker, calls, snapshot }
}

test('questions arrive after the roster, lead to their room, and reach the status bar without touching any item', async () => {
  const { worker, calls, snapshot } = await mount()
  try {
    const items = Object.fromEntries(snapshot.needs!.items.map(n => [n.key, n]))
    assert.equal(snapshot.needs!.total, 3)
    assert.equal(items['["local","room"]'].groupId, 'db:g')
    assert.equal(items['["local","room"]'].chatId, null, 'an internal member session never leaves the worker')
    assert.equal(items['["env-1","far"]'].host, 'env-1')
    assert.equal((worker.host.callsOf('statusBar.update').at(-1) as { text: string }).text, '3 件等你')
    const key = '["local","chat"]'
    assert.deepEqual(await worker.request('bots.markNeedSeen', { key, seen: true }), { ok: true })
    const after = await worker.request('bots.snapshot', undefined) as BotsSnapshot
    assert.equal(after.needs!.items.find(n => n.key === key)!.seen, true)
    const bar = () => (worker.host.callsOf('statusBar.update').at(-1) as { text: string }).text
    assert.equal(bar(), '2 件等你')
    const keys = after.needs!.items.map(n => n.key)
    assert.deepEqual(await worker.request('bots.markNeedSeen', { keys: [...keys, 'gone'], seen: true }), { ok: true })
    assert.ok((await worker.request('bots.snapshot', undefined) as BotsSnapshot).needs!.items.every(n => n.seen))
    assert.equal(bar(), '2 个 Bot')
    assert.equal(Object.keys(worker.host.data().storage['needsSeen.v1'] as object).length, 3)
    assert.deepEqual(await worker.request('bots.markNeedSeen', { keys, seen: false }), { ok: true })
    assert.equal(bar(), '3 件等你')
    assert.equal((await worker.request('bots.markNeedSeen', { keys: [], seen: true }) as { ok: boolean }).ok, false)
    assert.equal((await worker.request('bots.markNeedSeen', { key: 'gone', seen: true }) as { ok: boolean }).ok, false)
    assert.ok(!calls.some(args => args[1] === 'item' && args[2] !== 'list'), 'no item is ever written')
  } finally { await worker.deactivate() }
})

test('an open chat is focused exactly, a closed one falls back out loud, and other failures never fall back', async () => {
  const input = { targetType: 'chat' as const, botName: '甲', botId: 'a', host: 'local', chatId: 'chat-chat', fallback: 'bot' as const }
  const open = await mount({ chats: [{ id: 'chat-chat', title: 't' }, { id: 'home', home: true }] })
  try {
    const result = await open.worker.request('bots.openChat', input) as { ok: boolean; chatId?: string }
    assert.deepEqual([result.ok, result.chatId], [true, 'chat-chat'])
    assert.equal(open.worker.host.callsOf('workspace.open').length, 0)
    const wrong = await open.worker.request('bots.openChat', { ...input, botId: 'someone-else' }) as { ok: boolean }
    assert.equal(wrong.ok, false)
    assert.equal(open.worker.host.callsOf('workspace.open').length, 0)
    const far = await open.worker.request('bots.openChat', { ...input, botName: '乙', botId: 'b', host: 'env-1', chatId: 'x' }) as { ok: boolean; workspaceId?: string; message?: string }
    assert.deepEqual([far.ok, far.workspaceId], [true, 'folder:hb'])
    assert.match(far.message!, /另一个会话/)
  } finally { await open.worker.deactivate() }
  const closed = await mount({ chats: [{ id: 'chat-chat', title: 't', closed: true }] })
  try {
    const result = await closed.worker.request('bots.openChat', input) as { ok: boolean; workspaceId?: string; message?: string }
    assert.deepEqual([result.ok, result.workspaceId], [true, 'folder:ha'])
    assert.match(result.message!, /已关闭/)
  } finally { await closed.worker.deactivate() }
})

test('a node keeps its pairing identity under a readable name, and the name can be taken back', async () => {
  const { worker } = await mount()
  try {
    // The mock has no paired catalog, so the host ID is the CLI selector.
    const named = await worker.request('bots.setHostAlias', { host: 'env-1', alias: '  Mini  ' }) as { ok: boolean; snapshot: BotsSnapshot }
    assert.equal(named.ok, true)
    assert.equal(named.snapshot.hosts.find(h => h.id === 'env-1')!.label, 'Mini')
    assert.equal(named.snapshot.soloBots.find(b => b.id === 'b')!.hostLabel, 'Mini')
    const opened = await worker.request('bots.openChat', { targetType: 'bot', botName: '乙', botId: 'b', host: 'env-1' }) as { ok: boolean }
    assert.equal(opened.ok, true, 'routing never uses the display name')
    assert.equal((await worker.request('bots.setHostAlias', { host: 'local', alias: 'x' }) as { ok: boolean }).ok, false)
    assert.equal((await worker.request('bots.setHostAlias', { host: 'nobody', alias: 'x' }) as { ok: boolean }).ok, false)
    const cleared = await worker.request('bots.setHostAlias', { host: 'env-1', alias: '' }) as { snapshot: BotsSnapshot }
    assert.equal(cleared.snapshot.hosts.find(h => h.id === 'env-1')!.label, '100.64.0.9')
  } finally { await worker.deactivate() }
})
