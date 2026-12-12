// Automated tests for Bot Command Center worker & data parsing logic.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  buildBotsSnapshot,
  formatStatusBarSummary,
  inferBotStatus,
  parseBotChatsJson,
  parseBotListJson,
  parseBotListText,
  parseDbBotGroups
} from './data'
import { activateWithDeps, deactivate, type WorkerDeps } from './main'

test('parses bot list JSON and text fallback', () => {
  const jsonPayload = JSON.stringify({
    ok: true,
    result: {
      bots: [
        {
          id: 'bot-1',
          name: 'VibeDNA开发',
          agent: 'claude',
          paused: false,
          specialty: '负责 VibeDNA 产品开发',
          chats: { count: 3, home: true }
        },
        {
          id: 'bot-2',
          name: '黄叔精读',
          agent: 'claude',
          paused: true,
          specialty: '内容流水线',
          server: { name: '100.115.4.16', on: '100.115.4.16' }
        }
      ]
    }
  })

  const fromJson = parseBotListJson(jsonPayload)
  assert.equal(fromJson.length, 2)
  assert.equal(fromJson[0].host, 'local')
  assert.equal(fromJson[0].chatsCount, 3)
  assert.equal(fromJson[1].host, '100.115.4.16')
  assert.equal(fromJson[1].paused, true)

  const textPayload = [
    '"bot:降噪App" (claude)  id address: bot:id-jz',
    '  For: "AI 信息聚合 App"',
    '  Chats: 8 (Home plus 7 others)',
    '',
    '"bot:内容Bot-Mini" (claude, paused)  id address: bot:id-mini',
    '  On: "100.115.4.16"; send with --on 100.115.4.16 --to "bot:内容Bot-Mini"',
    '  For: "内容策略"'
  ].join('\n')

  const fromText = parseBotListText(textPayload)
  assert.equal(fromText.length, 2)
  assert.equal(fromText[0].id, 'id-jz')
  assert.equal(fromText[0].chatsCount, 8)
  assert.equal(fromText[1].paused, true)
  assert.equal(fromText[1].host, '100.115.4.16')
})

test('infers bot status from worktrees and live agent signals', () => {
  const bot = {
    id: 'b1',
    name: '降噪App',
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
      bot: '降噪App',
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
  const pausedRes = inferBotStatus({ ...bot, paused: true }, wtWorking, [{ title: '降噪App', state: 'blocked' }])
  assert.equal(pausedRes.status, 'paused')
})

test('builds two-tier snapshot with custom groups taking precedence over db groups', () => {
  const rawBots = [
    {
      id: 'id-design',
      name: 'VibeDNA产品设计师',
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
      name: 'VibeDNA开发',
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
      name: '咔哒兽',
      agent: 'claude',
      paused: false,
      specialty: '英语学习 App',
      host: '100.115.4.16',
      hostLabel: '100.115.4.16',
      chatsCount: 1,
      hasHomeChat: true
    }
  ]

  const dbGroups = parseDbBotGroups(
    [
      {
        id: '9f54385a-af1c-4de2-9e77-1c058885e8c6',
        record: JSON.stringify({
          id: '9f54385a-af1c-4de2-9e77-1c058885e8c6',
          name: 'VibeDNA群组',
          hostId: 'local',
          folder: 'group-vibedna',
          folderWorkspaceId: '542c5900-d412-4510-bf69-0e695224d626',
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
        group_id: '9f54385a-af1c-4de2-9e77-1c058885e8c6',
        latest: JSON.stringify({
          authorName: 'VibeDNA开发',
          text: '1.0.14 已经发布了',
          at: 1796985302385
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
    liveSignals: [{ title: 'VibeDNA开发', state: 'waiting' }],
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
  assert.equal(snapshot.groups[1].id, 'db:9f54385a-af1c-4de2-9e77-1c058885e8c6')
  assert.equal(snapshot.groups[1].canOpenGroupChat, true)
  assert.equal(snapshot.groups[1].folderWorkspaceId, '542c5900-d412-4510-bf69-0e695224d626')
  assert.equal(snapshot.groups[1].latestAuthor, 'VibeDNA开发')
  assert.equal(snapshot.groups[1].latestPreview, '1.0.14 已经发布了')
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
            id: 'bot-group-member-cd567c25-34ff-4080-abf1-94218d248b24',
            title: 'VibeDNA团队',
            home: false,
            closed: false,
            lastActivityAt: 999,
            lastAsked: 'You are responding in the shared group "VibeDNA团队" as "VibeDNA产品设计师".'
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
      byId: new Map([['bot-a', { id: 'bot-a', name: '降噪App', avatar: 'mascot:P3' }]]),
      byName: new Map()
    }),
    readMascotAssets: async () => new Map([['mascot:P3', 'data:image/webp;base64,UklGRg==']]),
    readDbBotGroups: async () => [
      {
        id: 'db:group-1',
        rawId: 'group-1',
        name: 'VibeDNA团队',
        icon: '👥',
        host: 'local',
        folder: 'group-vibedna',
        folderWorkspaceId: '542c5900-d412-4510-bf69-0e695224d626',
        memberKeys: ['bot-a'],
        memberSessions: [{ botId: 'bot-a', sessionId: 'bot-group-member-a1' }],
        latestPreview: '最新版本已就绪',
        latestAuthor: '降噪App',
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
                name: '降噪App',
                agent: 'claude',
                paused: false,
                specialty: '信息聚合',
                chats: { count: 2, home: true }
              },
              {
                id: 'bot-b',
                name: '黄叔精读',
                agent: 'claude',
                paused: false,
                specialty: '精读流水线',
                server: { name: '100.115.4.16', on: '100.115.4.16' }
              }
            ]
          }
        })
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return JSON.stringify({
          ok: true,
          result: {
            worktrees: [
              {
                worktreeId: 'folder:jz',
                bot: '降噪App',
                hostId: 'local',
                agents: [{ state: 'working' }]
              }
            ]
          }
        })
      }
      if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open') {
        return JSON.stringify({ ok: true })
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
    groupName: 'VibeDNA团队'
  })
  assert.equal(openedGroup.ok, true)
  assert.equal(openedGroup.targetType, 'group')
  assert.equal(openedGroup.workspaceId, 'folder:542c5900-d412-4510-bf69-0e695224d626')
  assert.equal(cliCalls.length, callsBeforeGroup)
  const openWorkspaceCalls = host.callsOf('workspace.open')
  assert.equal(openWorkspaceCalls.length, 1)
  assert.deepEqual(openWorkspaceCalls[0], { workspaceId: 'folder:542c5900-d412-4510-bf69-0e695224d626' })

  // Save custom group
  const saved = await worker.request('bots.saveCustomGroups', {
    groups: [{ id: 'group-1', name: '核心产品群组', icon: '⚡', botIds: ['bot-a'] }]
  })
  assert.equal(saved.ok, true)
  assert.equal(saved.snapshot.groups.length, 1)
  assert.equal(saved.snapshot.groups[0].name, '核心产品群组')
  assert.equal(saved.snapshot.groups[0].canOpenGroupChat, false)
  assert.equal(saved.snapshot.soloBots.length, 1)
  assert.ok(worker.posts.some((p) => p.event === 'bots.updated'))

  // Custom group refuses to open as shared group chat
  const customGroupRes = await worker.request('bots.openGroupChat', {
    targetType: 'group',
    groupId: 'group-1',
    groupName: '核心产品群组'
  })
  assert.equal(customGroupRes.ok, false)
  assert.equal(customGroupRes.code, 'custom_group_not_chat')
  assert.equal(host.callsOf('workspace.open').length, 1)

  // List chats & open remote home chat with explicit targetType
  const listed = await worker.request('bots.listChats', { botName: '黄叔精读', host: '100.115.4.16' })
  assert.equal(listed.ok, true)
  assert.equal(listed.chats.length, 1)

  const opened = await worker.request('bots.openChat', {
    targetType: 'bot',
    botName: '黄叔精读',
    host: '100.115.4.16'
  })
  assert.equal(opened.ok, true)
  assert.equal(opened.targetType, 'bot')
  assert.equal(opened.chatId, 'chat-home-1')
  assert.ok(
    cliCalls.some(
      (c) => c.includes('open') && c.includes('chat-home-1') && c.includes('--environment') && c.includes('100.115.4.16')
    )
  )

  // Trigger refresh command and agent status event
  const cmdMsg = await worker.command('bot-command-center.refresh')
  assert.equal(typeof cmdMsg, 'string')
  await worker.emit('agent.status.changed', {
    workspaceId: 'folder:jz',
    paneKey: 'pane-1',
    title: '降噪App',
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
        id: 'db:9f54385a-af1c-4de2-9e77-1c058885e8c6',
        rawId: '9f54385a-af1c-4de2-9e77-1c058885e8c6',
        name: 'VibeDNA团队',
        icon: '👥',
        host: 'local',
        folder: 'group-vibedna',
        folderWorkspaceId: '542c5900-d412-4510-bf69-0e695224d626',
        memberKeys: ['bot-designer'],
        memberSessions: [{ botId: 'bot-designer', sessionId: 'bot-group-member-cd567c25' }],
        latestPreview: '发版完成',
        latestAuthor: 'VibeDNA开发',
        lastActivityAt: 1700000000000
      },
      {
        id: 'db:remote-unsynced',
        rawId: 'remote-unsynced',
        name: '未同步远端群组',
        icon: '🌐',
        host: '100.115.4.16',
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
                name: 'VibeDNA产品设计师',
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
        return JSON.stringify({ ok: true })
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
                  title: 'VibeDNA团队',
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
                id: 'bot-group-member-cd567c25',
                title: 'VibeDNA团队',
                home: false,
                closed: false,
                lastActivityAt: 2000
              },
              {
                id: 'c3561c41-home',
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
  assert.equal(snap.groups.find((g) => g.id === 'db:9f54385a-af1c-4de2-9e77-1c058885e8c6')?.canOpenGroupChat, true)
  assert.equal(snap.groups.find((g) => g.id === 'db:remote-unsynced')?.canOpenGroupChat, false)
  cliCalls.length = 0

  // 1a. Group route opens real shared workspace via workspace.open and never invokes bot chats open CLI
  const groupRes = await worker.request('bots.openGroupChat', {
    targetType: 'group',
    groupId: 'db:9f54385a-af1c-4de2-9e77-1c058885e8c6',
    groupName: 'VibeDNA团队',
    folderWorkspaceId: '542c5900-d412-4510-bf69-0e695224d626'
  })
  assert.equal(groupRes.ok, true)
  assert.equal(groupRes.workspaceId, 'folder:542c5900-d412-4510-bf69-0e695224d626')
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
    groupId: 'db:9f54385a-af1c-4de2-9e77-1c058885e8c6',
    groupName: 'VibeDNA团队'
  })
  failWorkspaceOpen = false
  assert.equal(failedWsRes.ok, false)
  assert.equal(failedWsRes.code, 'workspace_open_failed')
  assert.ok(failedWsRes.message?.includes('workspace not listed on desktop'))
  assert.equal(cliCalls.length, 0)

  // 2. Group route rejects non-group targetType and proxy session IDs
  const wrongGroupTarget = await worker.request('bots.openGroupChat', {
    targetType: 'bot' as unknown as 'group',
    groupId: 'db:9f54385a-af1c-4de2-9e77-1c058885e8c6'
  })
  assert.equal(wrongGroupTarget.ok, false)
  assert.equal(wrongGroupTarget.code, 'invalid_target_type')

  const proxyAsGroup = await worker.request('bots.openGroupChat', {
    targetType: 'group',
    groupId: 'bot-group-member-cd567c25'
  })
  assert.equal(proxyAsGroup.ok, false)
  assert.equal(proxyAsGroup.code, 'group_proxy_session_blocked')
  assert.equal(cliCalls.length, 0)

  // 3. Single-bot / chat route rejects targetType='group' and proxy session IDs
  const groupInChatRoute = await worker.request('bots.openChat', {
    targetType: 'group' as unknown as 'bot',
    botName: 'VibeDNA产品设计师'
  })
  assert.equal(groupInChatRoute.ok, false)
  assert.equal(groupInChatRoute.code, 'invalid_target_type')

  const proxyInChatRoute = await worker.request('bots.openChat', {
    targetType: 'chat',
    botName: 'VibeDNA产品设计师',
    chatId: 'bot-group-member-cd567c25'
  })
  assert.equal(proxyInChatRoute.ok, false)
  assert.equal(proxyInChatRoute.code, 'group_proxy_session_blocked')
  assert.equal(cliCalls.length, 0)

  // 4. Bot with only a group proxy session refuses to open it as a single-bot chat
  const proxyOnlyBot = await worker.request('bots.openChat', {
    targetType: 'bot',
    botName: '仅代理会话Bot'
  })
  assert.equal(proxyOnlyBot.ok, false)
  assert.equal(proxyOnlyBot.code, 'no_active_chat')
  assert.equal(cliCalls.some((c) => c.includes('open')), false)

  // 5. Real single-bot open skips proxy sessions and opens Home Chat
  const realHome = await worker.request('bots.openChat', {
    targetType: 'bot',
    botName: 'VibeDNA产品设计师'
  })
  assert.equal(realHome.ok, true)
  assert.equal(realHome.targetType, 'bot')
  assert.equal(realHome.chatId, 'c3561c41-home')
  assert.ok(cliCalls.some((c) => c.includes('open') && c.includes('c3561c41-home')))
  assert.equal(cliCalls.some((c) => c.includes('bot-group-member-')), false)

  await worker.deactivate()
})
