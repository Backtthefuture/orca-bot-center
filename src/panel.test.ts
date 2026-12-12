// Automated tests for panel filtering, rendering, and interactive state logic.
import { assert, test } from 'orca/testing'
import {
  buildListChatsPayload,
  buildOpenChatPayload,
  buildOpenGroupChatPayload,
  createInitialPanelState,
  getVisibleSections,
  renderChatsDrawerHtml,
  renderHostOptionsHtml,
  renderManagerHtml,
  renderSectionsHtml,
  renderStatusPillsHtml
} from './panel-core.js'

const SAMPLE_SNAPSHOT = {
  groups: [
    {
      id: 'db:group-vibedna',
      groupId: 'group-vibedna',
      name: 'VibeDNA团队',
      icon: '🎬',
      source: 'db',
      host: 'local',
      folder: 'group-vibedna',
      folderWorkspaceId: '542c5900-d412-4510-bf69-0e695224d626',
      canOpenGroupChat: true,
      latestAuthor: 'VibeDNA开发',
      latestPreview: '1.0.14 已经发布了',
      botIds: ['b1', 'b2'],
      counts: { all: 2, waiting: 1, working: 1, idle: 0, paused: 0 },
      bots: [
        {
          id: 'b1',
          name: 'VibeDNA产品设计师',
          shortName: 'VibeDN…',
          agent: 'antigravity',
          avatar: 'mascot:H2',
          avatarKey: 'mascot:H2',
          avatarColor: '#b3dbf4',
          emoji: '🎨',
          accentColor: 'rgba(91,140,255,0.2)',
          specialty: '负责产品规划与交互设计',
          paused: false,
          host: 'local',
          hostLabel: '本机',
          isRemote: false,
          chatsCount: 2,
          hasHomeChat: true,
          status: 'working',
          unread: false,
          lastActivityAt: 100,
          groupId: 'db:group-vibedna'
        },
        {
          id: 'b2',
          name: 'VibeDNA开发',
          shortName: 'VibeDN…',
          agent: 'claude',
          avatar: null,
          avatarKey: null,
          avatarColor: null,
          emoji: '⚡',
          accentColor: 'rgba(245,158,11,0.2)',
          specialty: '负责整个产品开发',
          paused: false,
          host: '100.115.4.16',
          hostLabel: '100.115.4.16',
          isRemote: true,
          chatsCount: 1,
          hasHomeChat: true,
          status: 'waiting',
          unread: true,
          lastActivityAt: 200,
          groupId: 'db:group-vibedna'
        }
      ]
    }
  ],
  soloBots: [
    {
      id: 'b3',
      name: '降噪App',
      shortName: '降噪App',
      agent: 'claude',
      avatar: 'mascot:P3',
      avatarKey: 'mascot:P3',
      avatarColor: '#b3dbf4',
      emoji: '🔇',
      accentColor: 'rgba(34,197,94,0.18)',
      specialty: 'AI 高质量信息聚合',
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
    { id: '100.115.4.16', label: '100.115.4.16', count: 1, isRemote: true }
  ],
  counts: { all: 3, waiting: 1, working: 1, idle: 1, paused: 0 },
  updatedAt: 1000,
  warnings: []
}

test('filters by status, host, and search across bot name, group name, and specialty', () => {
  const state = createInitialPanelState('grid')
  state.loading = false
  state.snapshot = SAMPLE_SNAPSHOT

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
  state.search = '信息聚合'
  const searchSections = getVisibleSections(SAMPLE_SNAPSHOT, state)
  assert.equal(searchSections.length, 1)
  assert.equal(searchSections[0].id, 'solo-bots')
  assert.equal(searchSections[0].bots[0].id, 'b3')
})

test('renders Plan A group header, 2-line grid names, list view, real avatars, chats drawer, and group manager', () => {
  const state = createInitialPanelState('grid')
  state.loading = false
  state.snapshot = SAMPLE_SNAPSHOT
  state.selectedGroupId = 'db:group-vibedna'
  state.collapsed = { 'db:group-vibedna': true }

  const sections = getVisibleSections(SAMPLE_SNAPSHOT, state)
  const gridHtml = renderSectionsHtml(sections, state)
  assert.ok(gridHtml.includes('group-block collapsed'))
  assert.ok(gridHtml.includes('group-header-a selected'))
  assert.ok(gridHtml.includes('class="group-collapse-btn" data-toggle-group="db:group-vibedna"'))
  assert.ok(gridHtml.includes('>▸</button>'))
  assert.ok(gridHtml.includes('class="group-open-area" data-open-group="db:group-vibedna" data-target-type="group"'))
  assert.ok(gridHtml.includes('group-stack-av'))
  assert.ok(gridHtml.includes('VibeDNA开发：1.0.14 已经发布了'))
  assert.ok(gridHtml.includes('进群聊 ↗'))
  assert.equal(gridHtml.includes('左侧栏打开'), false)
  assert.ok(gridHtml.includes('data-open-bot="b1" data-target-type="bot"'))
  assert.ok(gridHtml.includes('1 等你'))
  assert.ok(gridHtml.includes('1 运行'))
  assert.ok(gridHtml.includes('bot-grid'))
  assert.ok(gridHtml.includes('<div class="card-name"><span>VibeDNA产品设计师</span></div>'))
  assert.ok(gridHtml.includes('<div class="card-name"><span>VibeDNA开发</span></div>'))
  assert.equal(gridHtml.includes('VibeDN…'), false)
  assert.ok(gridHtml.includes('title="VibeDNA产品设计师：负责产品规划与交互设计"'))
  assert.ok(gridHtml.includes('class="avatar-img"'))
  assert.ok(gridHtml.includes('data:image/webp;base64,UklGRh4AAABXRUJQ'))
  assert.ok(gridHtml.includes('data-chats-bot="b3"'))
  assert.ok(gridHtml.includes('.16'))

  // Switch to compact list view — Plan A header stays consistent
  state.view = 'list'
  state.collapsed = {}
  const listHtml = renderSectionsHtml(sections, state)
  assert.ok(listHtml.includes('group-header-a selected'))
  assert.ok(listHtml.includes('>▾</button>'))
  assert.ok(listHtml.includes('data-open-group="db:group-vibedna"'))
  assert.ok(listHtml.includes('bot-list'))
  assert.ok(listHtml.includes('VibeDNA产品设计师'))
  assert.ok(listHtml.includes('AI 高质量信息聚合'))

  // Unsynced DB group without folderWorkspaceId renders sidebar hint instead of 进群聊
  const unsyncedHtml = renderSectionsHtml(
    [{ ...sections[0], canOpenGroupChat: false, folderWorkspaceId: null }],
    state
  )
  assert.ok(unsyncedHtml.includes('左侧栏打开'))
  assert.equal(unsyncedHtml.includes('进群聊 ↗'), false)

  // Status pills & host selector
  const pillsHtml = renderStatusPillsHtml(SAMPLE_SNAPSHOT.counts, 'waiting')
  assert.ok(pillsHtml.includes('全部 3'))
  assert.ok(pillsHtml.includes('pill active" data-status="waiting"'))

  const hostsHtml = renderHostOptionsHtml(SAMPLE_SNAPSHOT.hosts, '100.115.4.16')
  assert.ok(hostsHtml.includes('100.115.4.16 (1)'))

  // Chats drawer filters out group-member proxy sessions and tags normal chats with targetType='chat'
  state.expandedChatsBot = SAMPLE_SNAPSHOT.soloBots[0]
  state.expandedChats = [
    { id: 'bot-group-member-leaked-1', title: 'VibeDNA团队', home: false, closed: false, lastActivityAt: 199, lastAsked: null, lastSaid: '内部代理' },
    { id: 'c-home', title: 'Home', home: true, closed: false, lastActivityAt: 99, lastAsked: null, lastSaid: '已完成处理' }
  ]
  const drawerHtml = renderChatsDrawerHtml(state)
  assert.ok(drawerHtml.includes('降噪App'))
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
  assert.ok(mgrHtml.includes('VibeDNA团队'))
  assert.ok(mgrHtml.includes('常用群组'))
  assert.ok(mgrHtml.includes('member-chip assigned'))
})

test('builds strict JSON-safe RPC payloads with explicit targetType isolation', () => {
  const openHome = buildOpenChatPayload({ id: 'b1', name: '咔哒兽', host: 'local' }, undefined)
  assert.equal('chatId' in openHome, false)
  assert.deepEqual(openHome, { targetType: 'bot', botName: '咔哒兽', botId: 'b1', host: 'local' })

  const openSpecific = buildOpenChatPayload({ id: 'b2', name: '黄叔精读', host: '100.115.4.16' }, 'chat-123')
  assert.deepEqual(openSpecific, {
    targetType: 'chat',
    botName: '黄叔精读',
    botId: 'b2',
    host: '100.115.4.16',
    chatId: 'chat-123'
  })

  const listPayload = buildListChatsPayload({ name: '降噪App', host: 'local' })
  assert.equal('includeAll' in listPayload, false)
  assert.deepEqual(listPayload, { botName: '降噪App', host: 'local' })

  const groupPayload = buildOpenGroupChatPayload({
    ...SAMPLE_SNAPSHOT.groups[0],
    memberSessions: [{ botId: 'b1', sessionId: 'bot-group-member-1' }]
  })
  assert.equal('memberSessions' in groupPayload, false)
  assert.equal('fallbackBotName' in groupPayload, false)
  assert.deepEqual(groupPayload, {
    targetType: 'group',
    groupId: 'db:group-vibedna',
    groupName: 'VibeDNA团队',
    host: 'local',
    folderWorkspaceId: '542c5900-d412-4510-bf69-0e695224d626'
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
