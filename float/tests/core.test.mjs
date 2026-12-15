import assert from 'node:assert/strict'
import test from 'node:test'
import {
  acceptAvatarAssets,
  beginOpen,
  displayWorkspaceId,
  finishOpen,
  resolveAvatarUrl,
  updateWorkspaceFocus,
  botStatusLabel,
  botStatusTone,
  buildOpenBotRequest,
  buildOpenGroupRequest,
  computeMiniWindowHeight,
  createInitialState,
  cycleThemePref,
  getAllBots,
  getGroups,
  getMiniItems,
  getNodeSummary,
  getOtherBots,
  getWaitingBots,
  isBotActive,
  isGroupActive,
  isGroupCollapsed,
  resolveEffectiveTheme,
  searchTargets
} from '../web/core.mjs'

const SAMPLE_SNAPSHOT = {
  groups: [
    {
      id: 'db:g-demo',
      groupId: 'g-demo',
      name: 'Demo开发小组',
      source: 'db',
      host: 'local',
      folderWorkspaceId: 'ws-group-demo',
      canOpenGroupChat: true,
      bots: [
        {
          id: 'bot-dev',
          name: 'Demo开发',
          host: 'local',
          hostLabel: '本机',
          isRemote: false,
          status: 'waiting',
          unread: true,
          lastActivityAt: 2000,
          folderWorkspaceId: 'ws-bot-dev',
          activeSessionTitle: '首页改版上线确认'
        },
        {
          id: 'bot-design',
          name: 'Demo产品设计师',
          host: 'local',
          hostLabel: '本机',
          isRemote: false,
          status: 'idle',
          unread: false,
          lastActivityAt: 1000,
          folderWorkspaceId: 'ws-bot-design'
        }
      ]
    },
    {
      id: 'custom:local-group',
      name: '自定义分组',
      source: 'custom',
      host: 'local',
      canOpenGroupChat: false,
      bots: []
    }
  ],
  soloBots: [
    {
      id: 'bot-skin',
      name: 'Orca皮肤设计师',
      host: 'local',
      hostLabel: '本机',
      isRemote: false,
      status: 'waiting',
      unread: true,
      lastActivityAt: 1800,
      folderWorkspaceId: 'ws-bot-skin'
    },
    {
      id: 'bot-remote-ok',
      name: '阅读助手',
      host: '192.0.2.42',
      hostLabel: '192.0.2.42',
      isRemote: true,
      hostUnreachable: false,
      status: 'working',
      unread: true,
      lastActivityAt: 1500,
      folderWorkspaceId: 'ws-remote-read'
    },
    {
      id: 'bot-remote-nosync',
      name: '未同步助手',
      host: '192.0.2.42',
      hostLabel: '192.0.2.42',
      isRemote: true,
      hostUnreachable: false,
      status: 'idle',
      folderWorkspaceId: null
    },
    {
      id: 'bot-remote-off',
      name: '离线节点助手',
      host: 'Offline Node',
      hostLabel: 'Offline Node',
      isRemote: true,
      hostUnreachable: true,
      status: 'idle',
      folderWorkspaceId: 'ws-stale'
    }
  ],
  hosts: [
    { id: 'local', label: '本机', count: 3, isRemote: false },
    { id: '192.0.2.42', label: '192.0.2.42', count: 2, isRemote: true },
    { id: 'Offline Node', label: 'Offline Node', count: 0, isRemote: true, unreachable: true }
  ],
  unreachableHosts: ['Offline Node'],
  counts: { all: 6, waiting: 2, working: 1, idle: 3, paused: 0 }
}

test('theme follows macOS system appearance by default and cycles cleanly', () => {
  assert.equal(resolveEffectiveTheme('system', 'dark'), 'dark')
  assert.equal(resolveEffectiveTheme('system', 'light'), 'light')
  assert.equal(resolveEffectiveTheme('light', 'dark'), 'light')
  assert.equal(resolveEffectiveTheme('dark', 'light'), 'dark')
  assert.equal(cycleThemePref('system'), 'light')
  assert.equal(cycleThemePref('light'), 'dark')
  assert.equal(cycleThemePref('dark'), 'system')
})

test('waiting section aggregates waiting bots across groups and solo bots; other bots excludes waiting solo bots', () => {
  const waiting = getWaitingBots(SAMPLE_SNAPSHOT)
  assert.deepEqual(waiting.map((b) => b.name), ['Demo开发', 'Orca皮肤设计师'])

  const groups = getGroups(SAMPLE_SNAPSHOT)
  assert.deepEqual(groups.map((g) => g.name), ['Demo开发小组', '自定义分组'])

  const others = getOtherBots(SAMPLE_SNAPSHOT)
  assert.equal(others.some((b) => b.name === 'Orca皮肤设计师'), false)
  assert.equal(others[0].name, '阅读助手')
})

test('active workspace detection strips folder: prefix cleanly for groups and bots', () => {
  const group = SAMPLE_SNAPSHOT.groups[0]
  const bot = SAMPLE_SNAPSHOT.soloBots[1]
  assert.equal(isGroupActive(group, 'folder:ws-group-demo'), true)
  assert.equal(isGroupActive(group, 'ws-group-demo'), true)
  assert.equal(isGroupActive(group, 'folder:other'), false)
  assert.equal(isBotActive(bot, 'folder:ws-remote-read'), true)
  assert.equal(isBotActive(bot, 'folder:ws-group-demo'), false)
})

test('groups default to collapsed and respect saved toggle overrides', () => {
  const st = createInitialState({ collapsedGroups: { 'db:g-demo': false } })
  assert.equal(isGroupCollapsed(st, 'db:g-demo'), false)
  assert.equal(isGroupCollapsed(st, 'db:other-group'), true)
})

test('mini strip places real bot groups first followed by prioritized bots and computes bounded height', () => {
  const mini = getMiniItems(SAMPLE_SNAPSHOT, 'folder:ws-group-demo', 5)
  assert.equal(mini[0].kind, 'group')
  assert.equal(mini[0].label, 'Demo开发小组')
  assert.equal(mini[0].active, true)
  assert.equal(mini.some((x) => x.kind === 'group' && x.label === '自定义分组'), false)
  assert.equal(mini[1].kind, 'bot')
  assert.equal(mini[1].label, 'Demo开发')
  assert.ok(computeMiniWindowHeight(1) >= 216)
  assert.equal(computeMiniWindowHeight(2), 234)
  assert.equal(computeMiniWindowHeight(8), 504)
  assert.equal(computeMiniWindowHeight(12), computeMiniWindowHeight(8))
  assert.ok(computeMiniWindowHeight(20) <= 520)
})

test('node summary separates online and unreachable offline nodes explicitly', () => {
  const summary = getNodeSummary(SAMPLE_SNAPSHOT)
  assert.equal(summary.onlineCount, 2)
  assert.equal(summary.offlineCount, 1)
  assert.deepEqual(summary.offlineHosts.map((h) => h.label), ['Offline Node'])
  assert.equal(summary.waitingCount, 2)
  assert.equal(summary.workingCount, 1)
})

test('quick search matches group names, member names, remote host IPs, and session context', () => {
  const byGroupExact = searchTargets(SAMPLE_SNAPSHOT, 'Demo开发小组')
  assert.equal(byGroupExact[0].kind, 'group')
  assert.equal(byGroupExact[0].title, 'Demo开发小组')

  const byPrefix = searchTargets(SAMPLE_SNAPSHOT, 'Demo')
  assert.ok(byPrefix.some((r) => r.kind === 'group' && r.title === 'Demo开发小组'))
  assert.ok(byPrefix.some((r) => r.kind === 'bot' && r.title === 'Demo开发'))

  const byNode = searchTargets(SAMPLE_SNAPSHOT, '192.0.2.42')
  assert.ok(byNode.some((r) => r.title === '阅读助手'))

  const bySession = searchTargets(SAMPLE_SNAPSHOT, '首页改版')
  assert.equal(bySession[0].title, 'Demo开发')
})

test('three room memberships survive JSON copies while waiting, mini, standalone, summary and search deduplicate', () => {
  const [waiting, design] = SAMPLE_SNAPSHOT.groups[0].bots
  const working = SAMPLE_SNAPSHOT.soloBots[1]
  const groups = ['甲组', '乙组', '丙组'].map((name, i) => ({
    id: `db:room-${i}`, name, source: 'db', host: 'local', folderWorkspaceId: `room-${i}`,
    bots: [{ ...waiting }, { ...working }, ...(i === 0 ? [design, waiting] : [])]
  }))
  const solo = { ...design, id: 'other', name: '独立成员' }
  const snapshot = {
    groups, soloBots: [waiting, working, solo],
    counts: { all: 10, working: 3, waiting: 3 }
  }
  assert.deepEqual(getGroups(snapshot).map((g) => g.bots.length).sort(), [2, 2, 3])
  assert.equal(getAllBots(snapshot).length, 4)
  assert.deepEqual(getWaitingBots(snapshot).map((b) => b.id), [waiting.id])
  assert.deepEqual(getOtherBots(snapshot).map((b) => b.id), ['other'])
  const summary = getNodeSummary(snapshot)
  assert.deepEqual([summary.totalBots, summary.workingCount, summary.waitingCount], [4, 1, 1])
  const mini = getMiniItems(snapshot, waiting.folderWorkspaceId)
  assert.equal(mini.filter((item) => item.kind === 'bot').length, 4)
  assert.equal(mini.filter((item) => item.active).length, 1)
  assert.equal(mini.filter((item) => item.kind === 'group').length, 3)
  for (const query of [...groups.map((g) => g.name), waiting.name, '组', '']) {
    const matches = searchTargets(snapshot, query).filter((r) => r.kind === 'bot' && r.bot.id === waiting.id)
    assert.equal(matches.length, 1)
    for (const group of groups) assert.ok(matches[0].subtitle.includes(group.name))
  }
  for (const group of getGroups(snapshot)) {
    assert.equal(buildOpenGroupRequest(group).payload.folderWorkspaceId, group.folderWorkspaceId)
    assert.deepEqual(buildOpenBotRequest(group.bots[0]), buildOpenBotRequest(waiting))
    assert.deepEqual(buildOpenBotRequest(group.bots[1]), buildOpenBotRequest(working))
  }
})

test('compact membership arrays and explicit member IDs work independently and keep identical IDs on other hosts separate', () => {
  const example = SAMPLE_SNAPSHOT.groups[0].bots[0]
  const a = { ...example, groupIds: ['db:one', 'db:two'], groupNames: ['分组一', '分组二'] }
  const b = { ...example, host: 'peer', isRemote: true, folderWorkspaceId: 'peer-home' }
  const snapshot = {
    groups: [{ id: 'db:one', name: '分组一', bots: [] }, { id: 'db:two', name: '分组二' },
      { id: 'db:three', name: '分组三', botIds: ['linked'] }],
    soloBots: [a, b, { ...example, id: 'linked' }]
  }
  assert.equal(getAllBots(snapshot).length, 3)
  assert.equal(getNodeSummary(snapshot).waitingCount, 3)
  assert.deepEqual(getGroups(snapshot).flatMap((g) => g.bots).map((x) => x.host), ['local', 'local', 'local'])
  const found = searchTargets(snapshot, '分组二').filter((r) => r.kind === 'bot')
  assert.equal(found.length, 1)
  assert.equal(found[0].bot.host, 'local')
  assert.ok(found[0].subtitle.includes('分组一'))
  assert.equal(searchTargets(snapshot, '分组三').find((r) => r.kind === 'bot').bot.id, 'linked')
})

test('groupNames can extend one legacy membership but do not guess between same-named rooms', () => {
  const bot = { ...SAMPLE_SNAPSHOT.groups[0].bots[0], groupId: 'db:1', groupNames: ['甲组', '乙组', '重名'] }
  const snapshot = {
    groups: ['甲组', '乙组', '重名', '重名'].map((name, i) => ({
      id: `db:${i + 1}`, name, bots: i ? [] : [bot]
    })),
    soloBots: [bot]
  }
  assert.deepEqual(getGroups(snapshot).filter((g) => g.bots.length).map((g) => g.id).sort(), ['db:1', 'db:2'])
  assert.equal(getAllBots(snapshot).length, 1)
  assert.equal(getOtherBots(snapshot).length, 0)
  assert.equal(searchTargets(snapshot, '乙组').filter((r) => r.kind === 'bot').length, 1)
})

test('jump request builders enforce strict group routing, local/remote isolation, and offline refusal', () => {
  // Real DB group
  const okGroup = buildOpenGroupRequest(SAMPLE_SNAPSHOT.groups[0])
  assert.equal(okGroup.ok, true)
  assert.deepEqual(okGroup.payload, {
    targetType: 'group',
    groupId: 'db:g-demo',
    groupName: 'Demo开发小组',
    host: 'local',
    folderWorkspaceId: 'ws-group-demo'
  })

  // Custom group refused cleanly
  const badGroup = buildOpenGroupRequest(SAMPLE_SNAPSHOT.groups[1])
  assert.equal(badGroup.ok, false)
  assert.ok(badGroup.message.includes('自定义分组'))

  // Local Bot uses the worker's own verified Home ID.
  const localBot = buildOpenBotRequest(SAMPLE_SNAPSHOT.soloBots[0])
  assert.equal(localBot.ok, true)
  assert.deepEqual(localBot.payload, {
    targetType: 'bot',
    botName: 'Orca皮肤设计师',
    botId: 'bot-skin',
    host: 'local'
  })

  // Remote bot includes verified host + folderWorkspaceId
  const remoteBot = buildOpenBotRequest(SAMPLE_SNAPSHOT.soloBots[1])
  assert.equal(remoteBot.ok, true)
  assert.deepEqual(remoteBot.payload, {
    targetType: 'bot',
    botName: '阅读助手',
    botId: 'bot-remote-ok',
    host: '192.0.2.42',
    folderWorkspaceId: 'ws-remote-read'
  })

  // Unsynced remote Bot reaches node-only verification without an untrusted ID.
  const unsynced = buildOpenBotRequest(SAMPLE_SNAPSHOT.soloBots[2])
  assert.equal(unsynced.ok, true)
  assert.equal(unsynced.payload.host, '192.0.2.42')
  assert.equal('folderWorkspaceId' in unsynced.payload, false)
  assert.equal(buildOpenBotRequest({ ...SAMPLE_SNAPSHOT.soloBots[2], host: '' }).ok, false)

  // Offline remote bot refuses with explicit node offline notice
  const offline = buildOpenBotRequest(SAMPLE_SNAPSHOT.soloBots[3])
  assert.equal(offline.ok, false)
  assert.ok(offline.message.includes('离线'))
  assert.equal(botStatusLabel(SAMPLE_SNAPSHOT.soloBots[3]), '节点离线')
  assert.equal(botStatusTone(SAMPLE_SNAPSHOT.soloBots[3]), 'bad')
})

test('optimistic Bot and group focus ignores double clicks and late success or failure receipts', () => {
  const state = createInitialState()
  state.activeWorkspaceId = 'folder:original'
  const first = beginOpen(state, 'bot::local::1', 'ws-bot-skin')
  assert.equal(first, 1)
  assert.equal(displayWorkspaceId(state), 'folder:ws-bot-skin')
  assert.equal(state.activeWorkspaceId, 'folder:original')
  assert.equal(beginOpen(state, 'bot::local::1', 'ws-bot-skin'), null)
  const second = beginOpen(state, 'group::db:team', 'folder:ws-group-demo')
  assert.equal(second, 2)
  assert.equal(beginOpen(state, 'group::db:team', 'folder:ws-group-demo'), null)
  assert.equal(finishOpen(state, { openRequestSeq: first, ok: false, message: 'old error' }), false)
  assert.equal(finishOpen(state, { ok: false }), false)
  assert.equal(state.busyTargetKey, 'group::db:team')
  assert.equal(state.inlineNotice, null)
  assert.equal(isGroupActive(SAMPLE_SNAPSHOT.groups[0], displayWorkspaceId(state)), true)
  assert.equal(finishOpen(state, {
    openRequestSeq: second, ok: true, workspaceId: 'folder:ws-group-demo', activeWorkspaceId: 'folder:original'
  }), true)
  assert.equal(state.busyTargetKey, null)
  assert.equal(state.pendingActiveWorkspaceId, null)
  assert.equal(finishOpen(state, { openRequestSeq: first, ok: true, workspaceId: 'folder:wrong' }), false)
  assert.equal(finishOpen(state, { openRequestSeq: second, ok: false }), false)
  assert.equal(displayWorkspaceId(state), 'folder:ws-group-demo')
})

test('a failed jump rolls back to confirmed focus and an unknown Home never invents a highlight', () => {
  const state = createInitialState()
  state.activeWorkspaceId = 'folder:original'
  const seq = beginOpen(state, 'bot::remote::1', 'remote-1')
  assert.equal(displayWorkspaceId(state), 'folder:remote-1')
  assert.equal(finishOpen(state, { openRequestSeq: seq, ok: false, message: '不可达', activeWorkspaceId: 'folder:stale' }), true)
  assert.equal(displayWorkspaceId(state), 'folder:original')
  assert.deepEqual(state.inlineNotice, { isError: true, message: '不可达' })
  assert.equal(state.busyTargetKey, null)
  const next = beginOpen(state, 'bot::remote::2', null)
  assert.equal(state.inlineNotice, null)
  assert.equal(displayWorkspaceId(state), 'folder:original')
  assert.equal(finishOpen(state, { openRequestSeq: next, ok: true, workspaceId: 'folder:verified' }), true)
  assert.equal(displayWorkspaceId(state), 'folder:verified')
})

test('avatar deltas reuse a validated cache, request recovery on mismatch and forget removed images', () => {
  const state = createInitialState()
  const bot = { avatarKey: 'mascot:dev' }
  const url = 'data:image/webp;base64,UklGRg=='
  const full = { avatarAssets: { 'mascot:dev': url }, avatarAssetsHash: 'first' }
  const delta = { avatarAssetsHash: 'first' }
  assert.equal(acceptAvatarAssets(state, delta), false)
  assert.equal(acceptAvatarAssets(state, full), true)
  assert.equal(acceptAvatarAssets(state, delta), true)
  assert.equal(resolveAvatarUrl(bot, delta, state.avatarCache), url)
  assert.equal(acceptAvatarAssets(state, { avatarAssetsHash: 'second' }), false)
  assert.equal(acceptAvatarAssets(state, { avatarAssetsHash: 'second', avatarAssets: {} }), true)
  assert.equal(resolveAvatarUrl(bot, {}, state.avatarCache), null)
  assert.equal(acceptAvatarAssets(state, { avatarAssets: full.avatarAssets }), true)
  assert.equal(resolveAvatarUrl(bot, {}, state.avatarCache), url)
})

test('a real remote receipt survives null local context until another workspace takes focus or the node disappears', () => {
  const state = createInitialState()
  state.snapshot = SAMPLE_SNAPSHOT
  const remote = SAMPLE_SNAPSHOT.soloBots[1]
  const ws = 'folder:' + remote.folderWorkspaceId
  const focusRemote = () => {
    const seq = beginOpen(state, 'bot::192.0.2.42::bot-remote-ok', remote.folderWorkspaceId)
    assert.equal(finishOpen(state, { openRequestSeq: seq, ok: true, workspaceId: ws }), true)
    updateWorkspaceFocus(state, null)
    assert.equal(state.activeWorkspaceId, null)
    assert.equal(displayWorkspaceId(state), ws)
  }
  focusRemote()
  updateWorkspaceFocus(state, 'folder:ws-bot-dev')
  assert.equal(displayWorkspaceId(state), 'folder:ws-bot-dev')
  updateWorkspaceFocus(state, null)
  assert.equal(displayWorkspaceId(state), null)
  focusRemote()
  state.snapshot = { ...SAMPLE_SNAPSHOT, soloBots: [] }
  updateWorkspaceFocus(state, null)
  assert.equal(displayWorkspaceId(state), null)
})
