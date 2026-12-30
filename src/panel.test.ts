// Automated tests for panel filtering, rendering, and interactive state logic.
import { assert, test } from 'orca/testing'
import {
  botOpenError,
  buildListChatsPayload,
  buildOpenChatPayload,
  buildOpenGroupChatPayload,
  createAvatarFetcher,
  createInitialPanelState,
  draftMemberships,
  viewPreference,
  findPanelBot,
  getAllBotsFromSnapshot,
  getVisibleSections,
  renderChatsDrawerHtml,
  renderHostOptionsHtml,
  renderManagerHtml,
  renderSectionsHtml,
  renderStatusPillsHtml,
  selectPanelWorkspace,
  toggleDraftMembership
} from './panel-core.js'

const SAMPLE_SNAPSHOT = {
  groups: [
    {
      id: 'db:group-demo',
      groupId: 'group-demo',
      name: '示例项目团队',
      icon: '🎬',
      source: 'db',
      host: 'local',
      folder: 'group-demo',
      folderWorkspaceId: 'demo-group-workspace',
      canOpenGroupChat: true,
      latestAuthor: '示例项目团队开发者',
      latestPreview: '示例任务已完成',
      botIds: ['b1', 'b2'],
      counts: { all: 2, waiting: 1, working: 1, idle: 0, paused: 0 },
      bots: [
        {
          id: 'b1',
          name: '示例项目团队设计师',
          shortName: '示例项目团队…',
          agent: 'antigravity',
          avatar: 'mascot:H2',
          avatarKey: 'mascot:H2',
          avatarColor: '#b3dbf4',
          emoji: '🎨',
          accentColor: 'rgba(91,140,255,0.2)',
          specialty: '设计示例页面',
          paused: false,
          host: 'local',
          hostLabel: '本机',
          isRemote: false,
          chatsCount: 2,
          hasHomeChat: true,
          status: 'working',
          unread: false,
          lastActivityAt: 100,
          groupId: 'db:group-demo'
        },
        {
          id: 'b2',
          name: '示例项目团队开发者',
          shortName: '示例项目团队…',
          agent: 'claude',
          avatar: null,
          avatarKey: null,
          avatarColor: null,
          emoji: '⚡',
          accentColor: 'rgba(245,158,11,0.2)',
          specialty: '开发示例组件',
          paused: false,
          host: '192.0.2.42',
          hostLabel: '192.0.2.42',
          isRemote: true,
          folderWorkspaceId: 'paired-home',
          hostUnreachable: false,
          chatsCount: 1,
          hasHomeChat: true,
          status: 'waiting',
          unread: true,
          lastActivityAt: 200,
          groupId: 'db:group-demo'
        }
      ]
    }
  ],
  soloBots: [
    {
      id: 'b3',
      name: '示例音频助手',
      shortName: '示例音频助手',
      agent: 'claude',
      avatar: 'mascot:P3',
      avatarKey: 'mascot:P3',
      avatarColor: '#b3dbf4',
      emoji: '🔇',
      accentColor: 'rgba(34,197,94,0.18)',
      specialty: '整理音频样本',
      paused: false,
      host: 'local',
      hostLabel: '本机',
      isRemote: false,
      chatsCount: 8,
      hasHomeChat: true,
      status: 'idle',
      unread: false,
      lastActivityAt: 50,
      groupId: null
    }
  ],
  customGroups: [{ id: 'group-custom', name: '常用群组', icon: '📌', botIds: ['b3'] }],
  avatarAssets: {
    'mascot:H2': 'data:image/webp;base64,UklGRh4AAABXRUJQ',
    'mascot:P3': 'data:image/webp;base64,UklGRh4AAABXRUJQ'
  },
  hosts: [
    { id: 'local', label: '本机', count: 2, isRemote: false },
    { id: '192.0.2.42', label: '192.0.2.42', count: 1, isRemote: true }
  ],
  counts: { all: 3, waiting: 1, working: 1, idle: 1, paused: 0 },
  updatedAt: 1000,
  warnings: []
}

test('distinguishes missing CLI, read error, empty list, offline nodes and active filters without showing raw warnings', () => {
  const state = { ...createInitialPanelState(), loading: false }
  const empty = { counts: { all: 0 }, warnings: ['/private/example/hidden'] }
  assert.ok(renderSectionsHtml([], { ...state, snapshot: empty }).includes('暂无 Bot'))
  for (const message of ['未找到可用的 Orca CLI，请刷新。', '读取 Bot 列表失败，请刷新。']) {
    const html = renderSectionsHtml([], { ...state, snapshot: { ...empty, rosterError: { message } } })
    assert.ok(html.includes(message))
    assert.equal(html.includes('hidden'), false)
    assert.equal(html.includes('没有匹配'), false)
  }
  const offline = { ...empty, unreachableHosts: ['test-node'] }
  assert.ok(renderSectionsHtml([], { ...state, snapshot: offline }).includes('离线或不可达'))
  const filtered = { ...state, snapshot: SAMPLE_SNAPSHOT, search: 'no results' }
  assert.ok(renderSectionsHtml(getVisibleSections(SAMPLE_SNAPSHOT, filtered), filtered).includes('没有匹配的 Bot'))
  assert.ok(renderStatusPillsHtml(null, 'all').includes('全部 —'))
  assert.ok(renderStatusPillsHtml(empty.counts, 'all').includes('全部 0'))
})

test('filters by status, host, and search across bot name, group name, and specialty', () => {
  const state = { ...createInitialPanelState('grid'), loading: false, snapshot: SAMPLE_SNAPSHOT }

  // Default shows 2 sections (group + solo)
  assert.equal(getVisibleSections(SAMPLE_SNAPSHOT, state).length, 2)

  // Filter by status = waiting
  state.statusFilter = 'waiting'
  const waitingSections = getVisibleSections(SAMPLE_SNAPSHOT, state)
  assert.equal(waitingSections.length, 1)
  assert.equal(waitingSections[0].bots.length, 1)
  assert.equal(waitingSections[0].bots[0].id, 'b2')

  // Filter by host = local
  state.statusFilter = 'all'
  state.hostFilter = 'local'
  const localSections = getVisibleSections(SAMPLE_SNAPSHOT, state)
  assert.equal(localSections.length, 2)
  assert.equal(localSections[0].bots.length, 1)
  assert.equal(localSections[1].bots.length, 1)

  // Search by specialty keyword
  state.hostFilter = 'all'
  state.search = '音频样本'
  const searchSections = getVisibleSections(SAMPLE_SNAPSHOT, state)
  assert.equal(searchSections.length, 1)
  assert.equal(searchSections[0].id, 'solo-bots')
  assert.equal(searchSections[0].bots[0].id, 'b3')
})

test('renders Plan A group header, 2-line grid names, list view, real avatars, chats drawer, and group manager', () => {
  const state = {
    ...createInitialPanelState('grid'),
    loading: false,
    snapshot: SAMPLE_SNAPSHOT,
    selectedGroupId: 'db:group-demo'
  }
  state.collapsed = { 'db:group-demo': true }

  const sections = getVisibleSections(SAMPLE_SNAPSHOT, state)
  const gridHtml = renderSectionsHtml(sections, state)
  assert.ok(gridHtml.includes('group-block collapsed'))
  assert.ok(gridHtml.includes('group-header-a selected'))
  assert.ok(gridHtml.includes('class="group-collapse-btn" data-toggle-group="db:group-demo"'))
  assert.ok(gridHtml.includes('>▸</button>'))
  assert.ok(gridHtml.includes('class="group-open-area" data-open-group="db:group-demo" data-target-type="group"'))
  assert.ok(gridHtml.includes('group-stack-av'))
  assert.ok(gridHtml.includes('示例项目团队开发者：示例任务已完成'))
  assert.ok(gridHtml.includes('群工作区 ↗'))
  assert.equal(gridHtml.includes('左侧栏打开'), false)
  assert.ok(gridHtml.includes('data-open-bot="b1" data-target-type="bot"'))
  assert.ok(gridHtml.includes('1 等你'))
  assert.ok(gridHtml.includes('1 运行'))
  assert.ok(gridHtml.includes('bot-grid'))
  assert.ok(gridHtml.includes('<div class="card-name"><span>示例项目团队设计师</span></div>'))
  assert.ok(gridHtml.includes('<div class="card-name"><span>示例项目团队开发者</span></div>'))
  assert.equal(gridHtml.includes('示例项目团队…'), false)
  assert.ok(gridHtml.includes('title="示例项目团队设计师：设计示例页面"'))
  assert.ok(gridHtml.includes('class="avatar-img"'))
  assert.ok(gridHtml.includes('data:image/webp;base64,UklGRh4AAABXRUJQ'))
  assert.ok(gridHtml.includes('data-chats-bot="b3"'))
  assert.ok(gridHtml.includes('>.42</span>'))

  // Switch to compact list view — Plan A header stays consistent
  state.view = 'list'
  state.collapsed = {}
  const listHtml = renderSectionsHtml(sections, state)
  assert.ok(listHtml.includes('group-header-a selected'))
  assert.ok(listHtml.includes('>▾</button>'))
  assert.ok(listHtml.includes('data-open-group="db:group-demo"'))
  assert.ok(listHtml.includes('bot-list'))
  assert.ok(listHtml.includes('示例项目团队设计师'))
  assert.ok(listHtml.includes('整理音频样本'))

  // Unsynced DB group without folderWorkspaceId renders sidebar hint instead of 进群聊
  const unsyncedHtml = renderSectionsHtml(
    [{ ...sections[0], canOpenGroupChat: false, folderWorkspaceId: null }],
    state
  )
  assert.ok(unsyncedHtml.includes('左侧栏打开'))
  assert.ok(!unsyncedHtml.includes('data-open-group='))
  assert.equal(unsyncedHtml.includes('群工作区 ↗'), false)

  // Status pills & host selector
  const pillsHtml = renderStatusPillsHtml(SAMPLE_SNAPSHOT.counts, 'waiting')
  assert.ok(pillsHtml.includes('全部 3'))
  assert.ok(pillsHtml.includes('pill active" data-status="waiting"'))

  const hostsHtml = renderHostOptionsHtml(SAMPLE_SNAPSHOT.hosts, '192.0.2.42')
  assert.ok(hostsHtml.includes('192.0.2.42 (1)'))

  // Chats drawer filters out group-member proxy sessions and tags normal chats with targetType='chat'
  const expandedChats = [
    { id: 'bot-group-member-leaked-1', title: '示例项目团队', home: false, closed: false, lastActivityAt: 199, lastAsked: null, lastSaid: '内部代理' },
    { id: 'c-home', title: 'Home', home: true, closed: false, lastActivityAt: 99, lastAsked: null, lastSaid: '已完成处理' }
  ]
  const drawerHtml = renderChatsDrawerHtml({ ...state, expandedChatsBot: SAMPLE_SNAPSHOT.soloBots[0], expandedChats })
  assert.ok(drawerHtml.includes('示例音频助手'))
  assert.ok(drawerHtml.includes('data-open-chat-id="c-home" data-target-type="chat"'))
  assert.equal(drawerHtml.includes('bot-group-member-leaked-1'), false)
  assert.ok(drawerHtml.includes('已完成处理'))

  // Group manager (shows both Orca DB groups and custom groups)
  const mgrHtml = renderManagerHtml(
    SAMPLE_SNAPSHOT.customGroups,
    [...SAMPLE_SNAPSHOT.groups[0].bots, ...SAMPLE_SNAPSHOT.soloBots],
    SAMPLE_SNAPSHOT,
    state.avatarCache
  )
  assert.ok(mgrHtml.includes('Orca 已有群组'))
  assert.ok(mgrHtml.includes('「群组设置」中添加 Bot'))
  assert.ok(mgrHtml.includes('data-open-group="db:group-demo" data-target-type="group"'))
  assert.ok(mgrHtml.includes('Orca 群聊成员保持不变'))
  assert.ok(mgrHtml.includes('示例项目团队'))
  assert.ok(mgrHtml.includes('常用群组'))
  assert.ok(mgrHtml.includes('member-chip assigned'))
})

test('targets the exact node and only forwards the home folder for a paired Bot card', () => {
  const remote = SAMPLE_SNAPSHOT.groups[0].bots[1]
  const local = { ...remote, host: 'local', hostLabel: '本机', isRemote: false }
  const snapshot = { soloBots: [local, remote] }
  assert.equal(findPanelBot(snapshot, remote.id, remote.host), remote)
  assert.equal(findPanelBot(snapshot, remote.id, 'local'), local)
  assert.equal(findPanelBot(snapshot, remote.id, 'unknown'), null)
  assert.equal(findPanelBot({ soloBots: [remote, remote] }, remote.id, remote.host), null)
  assert.deepEqual(buildOpenChatPayload(remote), {
    targetType: 'bot', botId: 'b2', botName: remote.name, host: remote.host, folderWorkspaceId: 'paired-home'
  })
  assert.equal('folderWorkspaceId' in buildOpenChatPayload(local), false)
  assert.equal('folderWorkspaceId' in buildOpenChatPayload(remote, 'history'), false)
  assert.equal('folderWorkspaceId' in buildListChatsPayload(remote), false)
  assert.equal(botOpenError(remote), '')
  assert.equal(botOpenError(local), '')
  assert.ok(botOpenError({ ...remote, host: '' }).includes('缺少远端节点信息'))
  assert.ok(botOpenError(remote, 'chat:bot-group-member-internal').includes('拦截'))
})

test('shows clear offline and missing-workspace hints in both views and for empty offline nodes', () => {
  const remote = SAMPLE_SNAPSHOT.groups[0].bots[1]
  const offline = { ...remote, hostUnreachable: true, hostLabel: 'Node <1>' }
  const missing = { ...remote, id: 'missing', folderWorkspaceId: null }
  assert.ok(botOpenError(offline).includes('离线或不可达'))
  assert.equal(botOpenError(missing), '') // Let the worker verify the node on demand.
  assert.equal(botOpenError(missing, 'active-chat'), '')
  assert.equal('folderWorkspaceId' in buildOpenChatPayload(missing), false)
  const host = { id: 'node-2', label: 'Node <2>', isRemote: true, unreachable: true, count: 0 }
  const snapshot = { soloBots: [offline, missing], hosts: [host] }
  for (const view of ['grid', 'list']) {
    const state = { ...createInitialPanelState(view), snapshot, loading: false }
    const html = renderSectionsHtml(getVisibleSections(snapshot, state), state)
    assert.ok(html.includes('data-bot-host="192.0.2.42"'))
    assert.ok(html.includes('节点离线'))
    assert.ok(html.includes('待同步'))
    assert.ok(html.includes('Node &lt;1&gt; 离线或不可达'))
    assert.ok(html.includes('缺少主工作区 ID'))
    state.hostFilter = host.id
    assert.ok(renderSectionsHtml([], state).includes('Node &lt;2&gt; 离线或不可达'))
  }
  assert.ok(renderHostOptionsHtml([host], host.id).includes('Node &lt;2&gt; (0) · 离线'))
})

test('shared cards in grid and list select together, search once, and keep every room clickable', () => {
  const original = SAMPLE_SNAPSHOT.groups[0]
  const shared = { ...original.bots[0], folderWorkspaceId: 'shared-home' }
  const groups = ['甲组', '乙组', '丙组'].map((name, i) => ({
    ...original, id: `db:team-${i}`, groupId: `team-${i}`, name, folderWorkspaceId: `room-${i}`,
    bots: [{ ...shared }, ...(i === 1 ? [original.bots[1]] : [])]
  }))
  const snapshot = { ...SAMPLE_SNAPSHOT, groups, soloBots: [...SAMPLE_SNAPSHOT.soloBots, { ...shared }] }
  assert.equal(getAllBotsFromSnapshot(snapshot).length, 3)
  assert.equal(findPanelBot(snapshot, shared.id, shared.host)?.name, shared.name)
  assert.equal(findPanelBot({ ...snapshot, soloBots: [{ ...shared, folderWorkspaceId: 'wrong' }] }, shared.id, shared.host), null)
  for (const view of ['list', 'grid']) {
    const state = { ...createInitialPanelState(view), snapshot, loading: false, collapsed: { 'db:team-0': true } }
    selectPanelWorkspace(state, 'folder:shared-home')
    const sections = getVisibleSections(snapshot, state)
    assert.deepEqual(sections.map((s) => s.bots.length), [1, 2, 1, 1])
    assert.deepEqual(sections.map((s) => s.workingCount), [1, 1, 1, 0])
    const html = renderSectionsHtml(sections, state)
    assert.equal(html.match(/data-open-bot="b1"/g)?.length, 3)
    assert.equal(html.match(/bot-(?:card|row) selected/g)?.length, 3)
    assert.equal(html.match(/group-block collapsed/g)?.length, 1)
    for (const group of groups) {
      assert.deepEqual(buildOpenGroupChatPayload(group), {
        targetType: 'group', groupId: group.id, groupName: group.name,
        host: group.host, folderWorkspaceId: group.folderWorkspaceId
      })
      assert.deepEqual(buildOpenChatPayload(group.bots[0]), buildOpenChatPayload(shared))
      state.search = group.name
      const result = getVisibleSections(snapshot, state)
      assert.equal(result.length, 1)
      assert.equal(result[0].id, group.id)
      const markup = renderSectionsHtml(result, state)
      assert.equal(markup.match(/data-open-bot="b1"/g)?.length, 1)
      assert.ok(markup.includes('甲组、乙组、丙组'))
      assert.equal(markup.includes('group-block collapsed'), false)
    }
    state.search = shared.name
    const results = getVisibleSections(snapshot, state)
    const resultHtml = renderSectionsHtml(results, state)
    assert.equal(resultHtml.match(/data-open-group=/g)?.length, 3)
    assert.equal(resultHtml.match(/data-open-bot="b1"/g)?.length, 1)
    assert.ok(resultHtml.includes('class="group-count">2</span>'))
    assert.ok(resultHtml.includes('1 等你'))
    selectPanelWorkspace(state, 'folder:room-1')
    const inGroup = renderSectionsHtml(results, state)
    assert.equal(inGroup.match(/group-header-a selected/g)?.length, 1)
    assert.equal(inGroup.includes('bot-card selected') || inGroup.includes('bot-row selected'), false)
    assert.equal(state.selectedGroupId, groups[1].id)
  }
})

test('custom assignments are independent and the manager has one choice per host and Bot', () => {
  const draft = ['p', 'q'].map((id) => ({ id, name: id, icon: '', botIds: [] as string[] }))
  toggleDraftMembership(draft, 'p', 'b1')
  const before = renderManagerHtml(draft, getAllBotsFromSnapshot(SAMPLE_SNAPSHOT), SAMPLE_SNAPSHOT, {})
  assert.equal(before.match(/data-mgr-toggle-bot="\[&quot;local&quot;,&quot;b1&quot;\]" aria-pressed="true"/g)?.length, 1)
  assert.equal(before.match(/data-mgr-toggle-bot="\[&quot;local&quot;,&quot;b1&quot;\]" aria-pressed="false"/g)?.length, 1)
  toggleDraftMembership(draft, 'q', 'b1')
  assert.deepEqual(draft.map((g) => g.botIds), [['b1'], ['b1']])
  const html = renderManagerHtml(draft, getAllBotsFromSnapshot(SAMPLE_SNAPSHOT), SAMPLE_SNAPSHOT, {})
  assert.equal(html.match(/data-mgr-toggle-bot="\[&quot;local&quot;,&quot;b1&quot;\]"/g)?.length, 2)
  toggleDraftMembership(draft, 'q', 'b1')
  assert.deepEqual(draft.map((g) => g.botIds), [['b1'], []])
})

test('manager opens only the correct synced room and never offers native membership writes', () => {
  const base = SAMPLE_SNAPSHOT.groups[0]
  const groups = ['a', 'b', 'c'].map((id) => ({
    ...base, id: `db:${id}`, groupId: id, name: `Team ${id}`,
    canOpenGroupChat: id !== 'c', folderWorkspaceId: id === 'c' ? null : `room-${id}`
  }))
  const html = renderManagerHtml([], [], { groups }, {})
  assert.equal(html.match(/data-open-group=/g)?.length, 2)
  assert.ok(html.includes('data-open-group="db:a"'))
  assert.ok(html.includes('data-open-group="db:b"'))
  assert.ok(!html.includes('data-open-group="db:c"'))
  assert.ok(html.includes('左侧栏打开'))
  assert.ok(!html.includes('data-mgr-toggle-bot'))
})

test('builds strict JSON-safe RPC payloads with explicit targetType isolation', () => {
  const openHome = buildOpenChatPayload({ id: 'b1', name: '示例学习助手', host: 'local' }, undefined)
  assert.equal('chatId' in openHome, false)
  assert.deepEqual(openHome, { targetType: 'bot', botName: '示例学习助手', botId: 'b1', host: 'local' })

  const openSpecific = buildOpenChatPayload({ id: 'b2', name: '示例阅读助手', host: '192.0.2.42' }, 'chat-123')
  assert.deepEqual(openSpecific, {
    targetType: 'chat',
    botName: '示例阅读助手',
    botId: 'b2',
    host: '192.0.2.42',
    chatId: 'chat-123'
  })

  const listPayload = buildListChatsPayload({ name: '示例音频助手', host: 'local' })
  assert.equal('includeAll' in listPayload, false)
  assert.deepEqual(listPayload, { botName: '示例音频助手', host: 'local' })

  const groupPayload = buildOpenGroupChatPayload({
    ...SAMPLE_SNAPSHOT.groups[0],
    memberSessions: [{ botId: 'b1', sessionId: 'bot-group-member-1' }]
  })
  assert.equal('memberSessions' in groupPayload, false)
  assert.equal('fallbackBotName' in groupPayload, false)
  assert.deepEqual(groupPayload, {
    targetType: 'group',
    groupId: 'db:group-demo',
    groupName: '示例项目团队',
    host: 'local',
    folderWorkspaceId: 'demo-group-workspace'
  })
  assert.equal(
    Object.values(groupPayload).some((v) => v === undefined),
    false
  )

  const minimalGroupPayload = buildOpenGroupChatPayload({
    id: 'db:remote-unsynced',
    name: undefined,
    host: undefined,
    folderWorkspaceId: undefined
  })
  assert.deepEqual(minimalGroupPayload, {
    targetType: 'group',
    groupId: 'db:remote-unsynced'
  })
  assert.equal('groupName' in minimalGroupPayload, false)
  assert.equal('host' in minimalGroupPayload, false)
  assert.equal('folderWorkspaceId' in minimalGroupPayload, false)
})

test('first paint and invalid settings use list, but an existing ui.viewMode always wins', () => {
  assert.equal(createInitialPanelState().view, 'list')
  assert.equal(createInitialPanelState('invalid').view, 'list')
  assert.equal(viewPreference(null, undefined), 'list')
  assert.equal(viewPreference('grid', 'list'), 'grid')
  assert.equal(viewPreference('list', 'grid'), 'list')
  assert.equal(viewPreference(undefined, 'grid'), 'grid')
})

test('missing images use a bounded batch, no retry loop after an error, invalidation permits recovery and old keys are evicted', async () => {
  const cache: Record<string, string> = {}
  let requests = 0
  const loader = createAvatarFetcher(cache, async (keys: string[]) => {
    requests++
    if (requests === 1) throw Error('not ready')
    if (requests === 2) return { deferred: keys, assets: {} }
    return { assets: { x: 'data:image/png;base64,AAAA', y: 'https://untrusted' } }
  }, () => {})
  const snap = { soloBots: [{ id: 'x', avatarKey: 'x' }, { id: 'y', avatarKey: 'y' }], updatedAt: 1 }
  await loader(snap)
  await loader(snap)
  assert.equal(requests, 1)
  await loader({ ...snap, updatedAt: 2 })
  assert.equal(requests, 2)
  await loader({ ...snap, updatedAt: 3 })
  assert.deepEqual(cache, { x: 'data:image/png;base64,AAAA' })
  await loader({ soloBots: [], updatedAt: 4 })
  assert.deepEqual(cache, {})
  assert.equal(requests, 3)
})

test('node badges, search, drawer, independent collapse and selection use host-qualified rooms and block unsafe duplicate folders', () => {
  const hosts = [{ id: 'one', label: 'Mac Studio' }, { id: 'two', label: 'Mac Mini' }]
  const groups = hosts.map(({ id, label }) => ({
    id: 'db:same', groupId: 'same', name: '同名', host: id, hostLabel: label, folderWorkspaceId: 'folder-' + id,
    source: 'db', canOpenGroupChat: true, catalogStatus: 'ready', freshUntil: Date.now() + 60_000,
    bots: [{ id: 'bot', name: '成员', host: id, hostLabel: label, isRemote: true, status: 'working' }]
  }))
  const snapshot = { hosts, groups }
  const roomKeys = hosts.map(h => JSON.stringify(['room', h.id, 'same']))
  const state = { ...createInitialPanelState(), snapshot, loading: false, collapsed: { [roomKeys[0]]: true } }
  const parts = getVisibleSections(snapshot, state)
  assert.deepEqual(parts.map(s => s.id), roomKeys)
  const html = renderSectionsHtml(parts, state)
  assert.equal(html.match(/group-block collapsed/g)?.length, 1)
  assert.equal(html.match(/data-open-group=/g)?.length, 2)
  assert.ok(html.includes('>Studio</span>') && html.includes('>Mini</span>'))
  assert.ok(!html.includes('>Mac St</span>') && html.includes('title="Mac Studio"'))
  assert.equal(getVisibleSections(snapshot, { ...state, search: 'Mac Studio' }).length, 1)
  selectPanelWorkspace(state, 'folder:folder-two')
  assert.equal(state.selectedGroupId, roomKeys[1])
  selectPanelWorkspace(state, null)
  assert.equal(state.selectedGroupId, roomKeys[1])
  const drawer = renderManagerHtml([{ id: 'test', name: 'Test', botIds: [] }], getAllBotsFromSnapshot(snapshot), snapshot, {})
  assert.ok(drawer.includes('成员 · Studio') && drawer.includes('成员 · Mini'))
  const unsafe = { ...state, snapshot: { hosts, groups: groups.map(g => ({ ...g, folderWorkspaceId: 'duplicate' })) } }
  selectPanelWorkspace(unsafe, 'folder:duplicate')
  assert.equal(unsafe.selectedGroupId, null)
  const blocked = renderSectionsHtml(getVisibleSections(unsafe.snapshot, unsafe), unsafe)
  assert.ok(!blocked.includes('data-open-group=') && blocked.includes('Orca 左侧'))
  const offline = renderHostOptionsHtml(['empty', 'syncing', 'unreachable', 'unsupported'].map(catalogStatus =>
    ({ catalogStatus, label: '测试', id: catalogStatus })), 'all')
  for (const status of ['无群', '等待同步', '不可达', '版本受限']) assert.ok(offline.includes(status))
})

test('a custom draft upgrades a unique old ID without mutating saved data or selecting a namesake', () => {
  const original = { id: 'custom', botIds: ['one', 'same', 'missing'] }
  const soloBots = [{ host: 'local', id: 'one' }, { host: 'a', id: 'same' }, { host: 'b', id: 'same' }]
  const draft = draftMemberships({ customGroups: [original], soloBots })
  assert.deepEqual(draft[0].botIds, ['["local","one"]', 'same', 'missing'])
  assert.deepEqual(original.botIds, ['one', 'same', 'missing'])
})

test('an empty first paint cannot swallow a populated snapshot delivered in the same turn', async () => {
  const cache: Record<string, string> = {}
  let count = 0
  const fetch = createAvatarFetcher(cache, async () => {
    count++
    return { assets: { fresh: 'data:image/webp;base64,AAAA' } }
  }, () => {})
  await Promise.all([fetch({ updatedAt: 1 }), fetch({ updatedAt: 2, soloBots: [{ id: 'b', avatarKey: 'fresh' }] })])
  assert.equal(count, 1)
  assert.equal(cache.fresh, 'data:image/webp;base64,AAAA')
})

test('pinned groups and bots sort in fixed pin order in both list and grid views with pin marks, dividers and shared-bot isolation', () => {
  const shared = { ...SAMPLE_SNAPSHOT.groups[0].bots[0], id: 'shared', name: '共享设计师', status: 'idle' }
  const workingBot = { ...SAMPLE_SNAPSHOT.groups[0].bots[1], id: 'worker', name: '工作中开发', status: 'working' }
  const soloA = { ...SAMPLE_SNAPSHOT.soloBots[0], id: 'solo-a', name: '独立甲', status: 'working' }
  const soloB = { ...SAMPLE_SNAPSHOT.soloBots[0], id: 'solo-b', name: '独立乙', status: 'idle' }
  const soloC = { ...SAMPLE_SNAPSHOT.soloBots[0], id: 'solo-c', name: '独立丙', status: 'idle' }
  const groups = [
    { ...SAMPLE_SNAPSHOT.groups[0], id: 'db:g1', groupId: 'g1', name: '群一', folderWorkspaceId: 'w1', bots: [workingBot, shared] },
    { ...SAMPLE_SNAPSHOT.groups[0], id: 'db:g2', groupId: 'g2', name: '群二', folderWorkspaceId: 'w2', bots: [workingBot, shared] },
    { id: 'custom:c1', name: '自定义组', icon: '📌', source: 'custom', host: 'local', botIds: ['shared'], bots: [shared] }
  ]
  const snapshot = {
    ...SAMPLE_SNAPSHOT,
    groups,
    soloBots: [soloA, soloB, soloC],
    pinnedTargets: {
      groups: ['custom:c1', 'db:g2'],
      bots: ['local::solo-c', 'local::shared', 'local::solo-b']
    }
  }

  for (const view of ['list', 'grid']) {
    const state = { ...createInitialPanelState(view), snapshot, loading: false }
    const sections = getVisibleSections(snapshot, state)
    // Groups ordered strictly by pinnedTargets.groups -> unpinned
    assert.deepEqual(sections.map((s) => s.id), ['custom:c1', 'db:g2', 'db:g1', 'solo-bots'])
    assert.deepEqual(sections.slice(0, 3).map((s) => s.pinned), [true, true, false])
    // Inside db:g2 and db:g1, pinned idle shared bot comes ahead of unpinned working bot
    assert.deepEqual(sections[1].bots.map((b: { id: string }) => b.id), ['shared', 'worker'])
    assert.deepEqual(sections[2].bots.map((b: { id: string }) => b.id), ['shared', 'worker'])
    // Inside solo-bots, pinned bots stay in exact pin order (solo-c then solo-b), ahead of working solo-a
    assert.deepEqual(sections[3].bots.map((b: { id: string }) => b.id), ['solo-c', 'solo-b', 'solo-a'])

    const html = renderSectionsHtml(sections, state)
    assert.ok(html.includes('pin-mark'))
    assert.ok(html.includes('pinned-divider'))
    assert.ok(html.includes('data-ctx-group="custom:c1"'))
    assert.ok(html.includes('data-ctx-group="db:g2"'))
    // Solo header must not carry data-ctx-group
    assert.equal(html.includes('data-ctx-group="solo-bots"'), false)
    if (view === 'grid') {
      assert.ok(html.includes('card-pin-mark'))
      assert.ok(html.includes('pinned-divider grid-divider'))
    }
  }
})
