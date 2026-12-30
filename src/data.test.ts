import { assert, test } from 'orca/testing'
import {
  applyPinnedTargetAction,
  buildBotsSnapshot,
  normalizePinnedTargets,
  parseDbBotGroups,
  parseMascotId,
  type RawBotEntry
} from './data'

function bot(id: string, name: string, host = 'local'): RawBotEntry {
  return { id, name, host, hostLabel: host, agent: 'codex', specialty: '', paused: false,
    chatsCount: 1, hasHomeChat: true }
}

test('three rooms and two custom sections share one Bot without losing a room or changing global totals', () => {
  const shared = bot('shared', '设计')
  const other = bot('other', '运营')
  const dbGroups = parseDbBotGroups(['one', 'two', 'three'].map((id, i) => ({
    id, record: JSON.stringify({
      name: `项目${i}`, folderWorkspaceId: `room-${id}`,
      members: [{ botId: 'shared', sessionId: `bot-group-member-${id}` }, 'bot:设计', ...(i === 2 ? ['other'] : [])],
      botIds: ['shared']
    })
  })), [{ group_id: 'two', latest: JSON.stringify({ text: '新消息', at: 1 }) }])
  const snapshot = buildBotsSnapshot({
    rawBots: [shared, { ...shared }, other, bot('solo', '未分组')], dbGroups,
    customGroups: ['收藏', '常用'].map((name) => ({ id: name, name, icon: '', botIds: ['shared'] })),
    localMetaById: new Map([['shared', { avatar: 'mascot:demo' }]]), localMetaByName: new Map(),
    avatarAssets: { 'mascot:demo': 'data:image/webp;base64,AQ==' },
    worktrees: [], liveSignals: [{ title: shared.name, state: 'working' }, { title: other.name, state: 'waiting' }]
  })
  assert.deepEqual(snapshot.counts, { all: 3, waiting: 1, working: 1, idle: 1, paused: 0 })
  assert.equal(snapshot.hosts[0].count, 3)
  assert.deepEqual(snapshot.soloBots.map((b) => b.id), ['solo'])
  assert.deepEqual(snapshot.soloBots[0].groupIds, [])
  assert.deepEqual(snapshot.groups.map((g) => g.counts.all), [1, 1, 1, 1, 2])
  assert.deepEqual(snapshot.groups.map((g) => g.counts.waiting), [0, 0, 0, 0, 1])
  assert.deepEqual(snapshot.groups.map((g) => g.counts.working), [1, 1, 1, 1, 1])
  assert.deepEqual(snapshot.groups[4].botIds, ['other', 'shared'])
  assert.equal(snapshot.groups[3].latestPreview, '新消息')
  for (const group of snapshot.groups) {
    const member = group.bots.find((b) => b.id === shared.id)!
    assert.equal(member, snapshot.groups[0].bots[0])
    assert.equal(member.avatarKey, 'mascot:demo')
    assert.deepEqual(member.groupIds, snapshot.groups.map((g) => g.id))
    assert.deepEqual(member.groupNames, snapshot.groups.map((g) => g.name))
    if (group.source === 'db') assert.equal(group.memberSessions?.[0].sessionId, `bot-group-member-${group.groupId}`)
  }
})

test('member identity is scoped to the node and a stale UUID never claims a namesake', () => {
  const local = bot('same-id', '同名')
  const remote = bot(local.id, local.name, 'peer')
  const records = [
    { members: [{ botId: local.id, name: '另一个名字' }] },
    { remoteMembers: [{ botId: remote.id, hostId: 'peer' }] },
    { members: ['同名'], remoteMembers: [remote.id] },
    { members: [{ botId: 'stale', name: local.name }], remoteMembers: [{ botId: remote.id, host: 'missing' }] }
  ]
  const snapshot = buildBotsSnapshot({
    rawBots: [local, remote, bot('solo', '另一个名字')],
    dbGroups: parseDbBotGroups(records.map((record, i) => ({ id: String(i), record: JSON.stringify(record) }))),
    localMetaById: new Map([[local.id, { avatar: 'mascot:local' }]]), localMetaByName: new Map(), customGroups: [],
    worktrees: [
      { sourceHost: 'local', bot: local.name, worktreeId: 'folder:here' },
      { sourceHost: 'peer', bot: remote.name, worktreeId: 'folder:there', agents: [{ state: 'working' }] }
    ], liveSignals: [{ title: local.name, state: 'waiting', workspaceId: 'folder:here' }]
  })
  const [here, there, both, stale] = snapshot.groups
  assert.deepEqual(here.bots.map((b) => b.host), ['local'])
  assert.deepEqual(there.bots.map((b) => b.host), ['peer'])
  assert.equal(there.bots[0].avatar, null)
  assert.deepEqual(both.bots.map((b) => b.host), ['local'])
  assert.equal(both.unresolvedMembers, 1) // unqualified remote IDs are not common host identities
  assert.equal(both.counts.working, 0)
  assert.equal(both.counts.waiting, 1)
  assert.equal(stale.bots.length, 0)
  assert.deepEqual(snapshot.soloBots.map((b) => b.id), ['solo'])
  assert.equal(snapshot.counts.all, 3)
})

test('qualified custom choices preserve the selected host and inline images stay out of repeated rows', () => {
  const snapshot = buildBotsSnapshot({
    rawBots: [bot('b', '本机助手'), bot('b', '远端助手', 'peer')],
    customGroups: ['甲', '乙'].map((name) => ({ id: name, name, icon: '', botIds: [JSON.stringify(['local', 'b'])] })),
    localMetaById: new Map([['b', { avatar: 'data:image/png;base64,AAAA' }]]),
    localMetaByName: new Map(), dbGroups: [], worktrees: [], liveSignals: []
  })
  assert.deepEqual(snapshot.groups.map((g) => g.bots.map((b) => b.host)), [['local'], ['local']])
  assert.deepEqual(snapshot.soloBots.map((b) => b.host), ['peer'])
  assert.equal(snapshot.avatarAssets['custom:b'], 'data:image/png;base64,AAAA')
  assert.equal(JSON.stringify(snapshot.groups).includes('data:image/'), false)
})

test('the source host owns implicit and explicit local members, custom groups keep scoped selection and same-named rooms coexist', () => {
  const record = JSON.stringify({ id: 'shared', name: '同名群', hostId: 'local',
    members: [{ botId: 'id' }, { botId: 'explicit', hostId: 'local', sessionId: 'bot-group-member-x' }],
    folderWorkspaceId: 'room' })
  const groups = ['local', 'studio', 'mini'].flatMap(host => parseDbBotGroups([{ id: 'shared', record }],
    [{ group_id: 'shared', latest: JSON.stringify({ text: 'from-' + host }) }], host))
  const snapshot = buildBotsSnapshot({
    rawBots: ['local', 'studio', 'mini'].flatMap(host => [bot('id', '相同', host), bot('explicit', '另一个', host)]),
    localMetaById: new Map(), localMetaByName: new Map(),
    customGroups: [{ id: 'custom', name: '常用', icon: '', botIds: ['id', JSON.stringify(['studio', 'explicit'])] }],
    dbGroups: groups, worktrees: [], liveSignals: []
  })
  assert.deepEqual(snapshot.groups[0].botIds, ['explicit'])
  assert.equal(snapshot.groups[0].bots[0].host, 'studio')
  assert.equal(snapshot.groups[1].id, 'db:shared')
  assert.equal(snapshot.groups[2].memberSessions?.[0].host, 'studio')
  assert.equal(new Set(snapshot.groups.map(g => g.id)).size, 4)
  for (const g of snapshot.groups.slice(1)) {
    assert.deepEqual(g.bots.map(m => m.host), [g.host, g.host])
    assert.equal(g.latestPreview, 'from-' + g.host)
    assert.equal(g.canOpenGroupChat, false)
  }
})

test('mascot keys name the base portrait only and reject layers, paths and URLs', () => {
  assert.equal(parseMascotId('mascot:B1'), 'B1')
  for (const key of ['mascot:B1-rim', 'mascot:B1-cut-layer', 'mascot:../../B1', 'mascot:B1.webp', 'https://example.invalid']) {
    assert.equal(parseMascotId(key), null)
  }
})

test('pinnedTargets normalizes, deduplicates, applies pin/unpin/moveTop and retains offline keys without loss', () => {
  assert.deepEqual(normalizePinnedTargets(null), { groups: [], bots: [] })
  assert.deepEqual(
    normalizePinnedTargets({
      groups: [' db:a ', '', 'db:a', 123, 'db:b'],
      bots: ['local::b1', '  ', 'local::b1', 'peer::b2']
    }),
    { groups: ['db:a', 'db:b'], bots: ['local::b1', 'peer::b2'] }
  )

  let state = normalizePinnedTargets(undefined)
  state = applyPinnedTargetAction(state, { kind: 'group', key: 'db:g1', action: 'pin' })
  state = applyPinnedTargetAction(state, { kind: 'group', key: 'db:g2', action: 'pin' })
  assert.deepEqual(state.groups, ['db:g2', 'db:g1'])
  // Re-pinning an existing key preserves its current position
  state = applyPinnedTargetAction(state, { kind: 'group', key: 'db:g1', action: 'pin' })
  assert.deepEqual(state.groups, ['db:g2', 'db:g1'])
  // moveTop moves an existing key to index 0
  state = applyPinnedTargetAction(state, { kind: 'group', key: 'db:g1', action: 'moveTop' })
  assert.deepEqual(state.groups, ['db:g1', 'db:g2'])
  // unpin removes only that key
  state = applyPinnedTargetAction(state, { kind: 'group', key: 'db:g1', action: 'unpin' })
  assert.deepEqual(state.groups, ['db:g2'])

  // Snapshot preserves offline/missing pinned keys verbatim and sorts present items by pinned order
  const offlineGroupKey = JSON.stringify(['room', 'offline-node', 'g-offline'])
  const offlineBotKey = 'offline-node::ghost-bot'
  const dbGroups = parseDbBotGroups([
    { id: 'alpha', record: JSON.stringify({ name: '甲组', members: ['b1', 'b2'] }) },
    { id: 'beta', record: JSON.stringify({ name: '乙组', members: [] }) }
  ])
  const snapshot = buildBotsSnapshot({
    rawBots: [
      bot('b1', '工作中Bot'),
      bot('b2', '空闲Bot'),
      bot('s1', '独立工作Bot'),
      bot('s2', '独立空闲Bot')
    ],
    localMetaById: new Map(),
    localMetaByName: new Map(),
    worktrees: [],
    liveSignals: [
      { title: '工作中Bot', state: 'working' },
      { title: '独立工作Bot', state: 'working' }
    ],
    dbGroups,
    customGroups: [],
    pinnedTargets: {
      groups: [offlineGroupKey, 'db:beta'],
      bots: [offlineBotKey, 'local::s2', 'local::b2']
    }
  })
  assert.deepEqual(snapshot.pinnedTargets, {
    groups: [offlineGroupKey, 'db:beta'],
    bots: [offlineBotKey, 'local::s2', 'local::b2']
  })
  assert.deepEqual(snapshot.groups.map((g) => g.id), ['db:beta', 'db:alpha'])
  // Idle pinned bot stays ahead of working unpinned bot inside group & solo
  assert.deepEqual(snapshot.groups[1].bots.map((b) => b.id), ['b2', 'b1'])
  assert.deepEqual(snapshot.soloBots.map((b) => b.id), ['s2', 's1'])
})

test('the wall keeps every other Bot in place and stores clean short names', () => {
  const apply = (state: ReturnType<typeof normalizePinnedTargets>, action: 'pin' | 'unpin' | 'place' | 'rename', key: string, extra = {}) =>
    applyPinnedTargetAction(state, { kind: 'bot', key, action, ...extra })
  let state = normalizePinnedTargets({ groups: ['db:g'], bots: ['a', 'b', 'c'] })
  state = apply(state, 'pin', 'd')
  assert.deepEqual(state.bots, ['a', 'b', 'c', 'd'])
  state = apply(state, 'place', 'd', { before: 'b' })
  assert.deepEqual(state.bots, ['a', 'd', 'b', 'c'])
  state = apply(state, 'place', 'a', { before: null })
  assert.deepEqual(state.bots, ['d', 'b', 'c', 'a'])
  assert.deepEqual(apply(state, 'place', 'b', { before: 'b' }).bots, state.bots, 'dropped on itself')
  assert.deepEqual(apply(state, 'place', 'e', { before: 'gone' }).bots, [...state.bots, 'e'], 'the target left meanwhile')
  state = apply(state, 'rename', 'b', { name: '  夏威夷\n游记  ' })
  assert.deepEqual(state.names, { b: '夏威夷 游记' })
  assert.equal(apply(state, 'rename', 'b', { name: '一二三四五六七八九十甲乙丙' }).names?.b, '一二三四五六七八九十甲乙')
  assert.deepEqual(apply(state, 'unpin', 'b').names, { b: '夏威夷 游记' }, 'the name is there when it comes back')
  state = apply(state, 'rename', 'b', { name: '' })
  assert.deepEqual(state, { groups: ['db:g'], bots: ['d', 'b', 'c', 'a'] })
  assert.deepEqual(normalizePinnedTargets({ names: ['x'] }), { groups: [], bots: [] })
})
