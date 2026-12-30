// Pure UI state, categorization, filtering, and jump payload logic for Bot 指挥台 v1.3 常驻小窗.
// Shared between WKWebView (web/app.js) and Node unit tests (tests/core.test.mjs).

import {
  botKey,
  canOpenRoom,
  comparePinnedOrder,
  getPinnedTargets,
  isBotPinned,
  isGroupPinned,
  membershipIndex,
  pinnedBotIndex,
  pinnedGroupIndex,
  roomHint,
  roomKey
} from './membership.mjs'
import { defaultHit, escapeHtml, matchesQuery, nameScore, needsQueue } from './desk.mjs'
export {
  escapeHtml,
  botKey,
  getPinnedTargets,
  isBotPinned,
  isGroupPinned,
  pinnedBotIndex,
  pinnedGroupIndex
}

export const STATUS_LABELS = {
  waiting: '待确认',
  working: '工作中',
  idle: '空闲',
  paused: '已暂停'
}

export const STATUS_PRIORITY = {
  waiting: 3,
  working: 2,
  idle: 1,
  paused: 0
}

export const GROUP_PROXY_PREFIX = 'bot-group-member-'

export function normalizeWorkspaceId(id) {
  if (typeof id !== 'string') return ''
  return id.trim().replace(/^folder:/, '')
}

export function resolveEffectiveTheme(themePref, systemTheme) {
  if (themePref === 'dark' || themePref === 'light') return themePref
  return systemTheme === 'light' ? 'light' : 'dark'
}

export function cycleThemePref(currentPref) {
  if (currentPref === 'system') return 'light'
  if (currentPref === 'light') return 'dark'
  return 'system'
}

export function themePrefLabel(themePref, effectiveTheme) {
  if (themePref === 'system') {
    return `跟随 Orca（${effectiveTheme === 'light' ? '宣纸白' : '深海夜'}）`
  }
  return themePref === 'light' ? '宣纸白（手动）' : '深海夜（手动）'
}

// Native and web transitions share the same three modes. The temporary return
// pill belongs to the dock and must never become a fourth saved mode.
export function windowState(current = {}, config = {}) {
  const mode = ['float', 'mini', 'dock-left'].includes(config.mode) ? config.mode
    : ['mini', 'dock-left'].includes(current.mode) ? current.mode : 'float'
  const lastExpandedMode = mode === 'mini'
    ? ((config.lastExpandedMode ?? current.lastExpandedMode) === 'dock-left' ? 'dock-left' : 'float')
    : mode
  const peekingNative = mode === 'dock-left' && (config.peekingNative ??
    (config.mode === undefined && current.peekingNative)) === true
  return { mode, lastExpandedMode, peekingNative }
}

export function wingState(config = {}) {
  const sideBySide = config.sideBySide === true
  const needsSpaceOnLeft = !sideBySide && config.needsSpaceOnLeft === true
  const localAxTrusted = config.localAxTrusted === true
  const bridgeAxTrusted = config.bridgeAxTrusted === true
  // Older native clients only send axTrusted. The current host sends the
  // breakdown too, which lets either engine dismiss the guide immediately.
  const effectiveAxTrusted = localAxTrusted || bridgeAxTrusted ||
    config.effectiveAxTrusted === true || config.axTrusted === true
  return {
    // A drawer slides over the edge of a small or full screen. Its own pin
    // keeps it open; the free window's "always on top" is a separate choice.
    drawer: config.drawer === true, drawerPinned: config.drawer === true && config.drawerPinned === true,
    sideBySide, needsSpaceOnLeft, localAxTrusted, bridgeAxTrusted, effectiveAxTrusted,
    axTrusted: effectiveAxTrusted, permissionAttempted: config.permissionAttempted === true,
    showPermissionGuide: needsSpaceOnLeft && !effectiveAxTrusted,
    showLayoutRetry: needsSpaceOnLeft && effectiveAxTrusted
  }
}

export function wingCommand(action) {
  switch (action) {
    case 'native-sidebar': return 'sidebar.left.toggle'
    case 'orca-tasks': return 'view.tasks'
    case 'orca-search': return 'sidebar.search.toggle'
    default: return null
  }
}

export function createInitialState(overrides = {}) {
  return {
    ...windowState({}, overrides),
    ...wingState(overrides),
    pinned: overrides.pinned !== undefined ? Boolean(overrides.pinned) : true,
    themePref: ['system', 'dark', 'light'].includes(overrides.themePref) ? overrides.themePref : 'system',
    systemTheme: overrides.systemTheme === 'light' ? 'light' : 'dark',
    snapshot: null,
    activeWorkspaceId: null,
    collapsedGroups: overrides.collapsedGroups && typeof overrides.collapsedGroups === 'object'
      ? { ...overrides.collapsedGroups }
      : {},
    searchOpen: false,
    searchQuery: '',
    searchIndex: -1,
    tab: 'home',
    wallMode: null,
    wallEdit: null,
    wallPoint: null,
    wallDrag: null,
    site: 'all',
    peekKey: null,
    olderOpen: false,
    nodesPopoverOpen: false,
    bridgeStatus: 'connecting',
    bridgeError: null,
    avatarCache: {},
    avatarAssetsHash: null,
    openRequestSeq: 0,
    pendingActiveWorkspaceId: null,
    confirmedRemoteWorkspaceId: null,
    busyTargetKey: null,
    inlineNotice: null
  }
}

export function acceptAvatarAssets(state, snapshot) {
  const hash = snapshot?.avatarAssetsHash
  if (snapshot?.avatarAssets && typeof snapshot.avatarAssets === 'object') {
    // A full set replaces the old one, including removals.
    state.avatarCache = snapshot.avatarAssets
    state.avatarAssetsHash = hash || null
    return true
  }
  return !hash || hash === state.avatarAssetsHash
}

export function displayWorkspaceId(state) {
  return state.pendingActiveWorkspaceId ?? state.activeWorkspaceId ?? state.confirmedRemoteWorkspaceId
}

export function updateWorkspaceFocus(state, workspaceId) {
  // Orca currently reports context: null for a paired folder. Do not let
  // that erase an explicit workspace.open receipt from this window. A real
  // local focus event or a stale/removed remote Home supersedes the receipt.
  state.activeWorkspaceId = workspaceId ?? null
  const remote = state.confirmedRemoteWorkspaceId
  if (remote && (workspaceId || (!getAllBots(state.snapshot).some(bot =>
    bot.isRemote && !bot.hostUnreachable && isBotActive(bot, remote)
  ) && !getGroups(state.snapshot).some(g => g.host && g.host !== 'local' && canOpenRoom(g) && isGroupActive(g, remote))))) {
    state.confirmedRemoteWorkspaceId = null
  }
}

export function beginOpen(state, targetKey, folderWorkspaceId) {
  if (state.busyTargetKey === targetKey) return null
  state.busyTargetKey = targetKey
  const id = normalizeWorkspaceId(folderWorkspaceId)
  state.pendingActiveWorkspaceId = id ? `folder:${id}` : null
  state.inlineNotice = null
  return ++state.openRequestSeq
}

export function finishOpen(state, message) {
  if (!state.busyTargetKey || message.openRequestSeq !== state.openRequestSeq) return false
  const key = state.busyTargetKey
  state.busyTargetKey = null
  state.pendingActiveWorkspaceId = null
  if (message.ok) {
    // workspace.changed can arrive before or after this response. The
    // workspace.open receipt names the actual target even when health lags.
    state.activeWorkspaceId = message.workspaceId || message.activeWorkspaceId || state.activeWorkspaceId
    const remoteTarget = getAllBots(state.snapshot).some(bot => bot.isRemote && `bot::${botKey(bot)}` === key) ||
      getGroups(state.snapshot).some(g => g.host && g.host !== 'local' && canOpenRoom(g) && `group::${g.id}` === key)
    state.confirmedRemoteWorkspaceId = remoteTarget && message.workspaceId || null
    state.inlineNotice = null
  } else {
    state.inlineNotice = { message: message.message || '跳转失败，请确认 Orca 正在运行后重试。', isError: true }
  }
  return true
}

export function isGroupCollapsed(state, groupId) {
  if (!groupId) return true
  if (Object.prototype.hasOwnProperty.call(state.collapsedGroups, groupId)) {
    return Boolean(state.collapsedGroups[groupId])
  }
  // Collapsed by default so the floating window stays compact like the v1.3 design.
  return true
}

export function isGroupActive(group, activeWorkspaceId) {
  const active = normalizeWorkspaceId(activeWorkspaceId)
  const target = !group?.ambiguousWorkspace && canOpenRoom(group) && normalizeWorkspaceId(group?.folderWorkspaceId)
  return Boolean(active && target && active === target)
}

export function isBotActive(bot, activeWorkspaceId) {
  const active = normalizeWorkspaceId(activeWorkspaceId)
  const target = !bot?.ambiguousWorkspace && normalizeWorkspaceId(bot?.folderWorkspaceId)
  return Boolean(active && target && active === target)
}

export function resolveAvatarUrl(bot, snapshot, avatarCache = {}) {
  if (!bot) return null
  if (typeof bot.avatarUrl === 'string' && bot.avatarUrl.startsWith('data:image/')) {
    return bot.avatarUrl
  }
  const key = bot.avatarKey
  if (!key) return null
  const fromSnap = snapshot?.avatarAssets?.[key]
  if (typeof fromSnap === 'string' && fromSnap.startsWith('data:image/')) {
    return fromSnap
  }
  const fromCache = avatarCache?.[key]
  if (typeof fromCache === 'string' && fromCache.startsWith('data:image/')) {
    return fromCache
  }
  return null
}

export function getAllBots(snapshot) {
  // Callers may sort the result without changing the cached index.
  return [...membershipIndex(snapshot).bots]
}

export function sortBotsForDisplay(bots, snapshot = null) {
  return [...bots].sort((a, b) => {
    const pinDiff = comparePinnedOrder(pinnedBotIndex(snapshot, a), pinnedBotIndex(snapshot, b))
    if (pinDiff !== 0) return pinDiff
    const pDiff = (STATUS_PRIORITY[b.status] ?? 0) - (STATUS_PRIORITY[a.status] ?? 0)
    if (pDiff !== 0) return pDiff
    if (Boolean(a.isRemote) !== Boolean(b.isRemote)) return a.isRemote ? 1 : -1
    if (Boolean(a.unread) !== Boolean(b.unread)) return a.unread ? -1 : 1
    return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN')
  })
}

export function getWaitingBots(snapshot) {
  return getAllBots(snapshot)
    .filter((b) => b.status === 'waiting')
    .sort((a, b) => {
      const timeDiff = (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)
      if (timeDiff !== 0) return timeDiff
      if (Boolean(a.isRemote) !== Boolean(b.isRemote)) return a.isRemote ? 1 : -1
      return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN')
    })
}

export function getGroups(snapshot) {
  const { groups } = membershipIndex(snapshot)
  return [...groups]
    .map((g) => ({
      ...g,
      bots: sortBotsForDisplay(g.bots || [], snapshot)
    }))
    .sort((a, b) => {
      const pinDiff = comparePinnedOrder(pinnedGroupIndex(snapshot, a), pinnedGroupIndex(snapshot, b))
      if (pinDiff !== 0) return pinDiff
      const aDb = a.source === 'db' ? 1 : 0
      const bDb = b.source === 'db' ? 1 : 0
      if (aDb !== bDb) return bDb - aDb
      return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN')
    })
}

export function getOtherBots(snapshot) {
  return sortBotsForDisplay(membershipIndex(snapshot).soloBots.filter((b) => b.status !== 'waiting'), snapshot)
}

export function getMiniItems(snapshot, activeWorkspaceId = null, maxBots = 10) {
  if (!snapshot) return []
  const items = []

  // Real Orca Bot Groups first (pinned groups in pin order -> unpinned groups)
  for (const group of getGroups(snapshot)) {
    if (canOpenRoom(group)) {
      items.push({
        kind: 'group',
        id: group.id,
        label: group.name,
        active: isGroupActive(group, activeWorkspaceId),
        pinned: isGroupPinned(snapshot, group),
        group
      })
    }
  }

  // Prioritized Bots: waiting -> pinned bots (in pin order) -> remaining by original priority
  const bots = getAllBots(snapshot).sort((a, b) => {
    const aWaiting = a.status === 'waiting' ? 1 : 0
    const bWaiting = b.status === 'waiting' ? 1 : 0
    if (aWaiting !== bWaiting) return bWaiting - aWaiting
    const pinDiff = comparePinnedOrder(pinnedBotIndex(snapshot, a), pinnedBotIndex(snapshot, b))
    if (pinDiff !== 0) return pinDiff
    const pDiff = (STATUS_PRIORITY[b.status] ?? 0) - (STATUS_PRIORITY[a.status] ?? 0)
    if (pDiff !== 0) return pDiff
    const aActive = isBotActive(a, activeWorkspaceId) ? 1 : 0
    const bActive = isBotActive(b, activeWorkspaceId) ? 1 : 0
    if (aActive !== bActive) return bActive - aActive
    if (Boolean(a.unread) !== Boolean(b.unread)) return a.unread ? -1 : 1
    if (Boolean(a.isRemote) !== Boolean(b.isRemote)) return a.isRemote ? 1 : -1
    const timeDiff = (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)
    if (timeDiff !== 0) return timeDiff
    return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN')
  })

  for (const bot of bots.slice(0, maxBots)) {
    items.push({
      kind: 'bot',
      id: botKey(bot),
      label: bot.name,
      active: isBotActive(bot, activeWorkspaceId),
      pinned: isBotPinned(snapshot, bot),
      bot
    })
  }

  return items
}

export function getNodeSummary(snapshot) {
  const hosts = Array.isArray(snapshot?.hosts) ? snapshot.hosts : []
  const unreachableSet = new Set(
    (snapshot?.unreachableHosts || []).map((h) => String(h).trim()).filter(Boolean)
  )

  const onlineHosts = []
  const offlineHosts = []
  const seenOffline = new Set()

  for (const h of hosts) {
    const isOff = Boolean(h.unreachable) || unreachableSet.has(h.id)
    if (isOff) {
      offlineHosts.push({ ...h, unreachable: true })
      seenOffline.add(h.id)
      seenOffline.add(h.label)
    } else {
      onlineHosts.push({ ...h, unreachable: false })
    }
  }

  for (const name of unreachableSet) {
    if (!seenOffline.has(name)) {
      offlineHosts.push({ id: name, label: name, count: 0, isRemote: true, unreachable: true })
    }
  }

  const { bots } = membershipIndex(snapshot)
  const waitingCount = bots.filter((b) => b.status === 'waiting').length
  const workingCount = bots.filter((b) => b.status === 'working').length
  const totalBots = bots.length

  return {
    onlineHosts,
    offlineHosts,
    onlineCount: onlineHosts.length,
    offlineCount: offlineHosts.length,
    waitingCount,
    workingCount,
    totalBots
  }
}

export function botStatusLabel(bot) {
  if (!bot) return ''
  if (bot.hostUnreachable) return '节点离线'
  if (bot.isRemote && !bot.folderWorkspaceId) return '待同步'
  return STATUS_LABELS[bot.status] || bot.status
}

export function botStatusTone(bot) {
  if (!bot) return 'mut'
  if (bot.hostUnreachable) return 'bad'
  if (bot.status === 'waiting') return 'warn'
  if (bot.status === 'working') return 'ok'
  return 'mut'
}

// What a stopped or busy Bot is on. Only one that has really stopped waits for the owner.
export function activityLine(bot) {
  if (bot.activeSessionTitle) return bot.activeSessionTitle
  if (bot.status === 'waiting') return '等待你的回应'
  return bot.status === 'working' ? plainLine(bot.lastAsked) : ''
}

/** One line of a chat, without the markers Orca leaves for pictures. */
export function plainLine(text) {
  return String(text ?? '').replace(/\[Image[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim()
}

export function botSubtitle(bot, options = {}) {
  const parts = []
  const context = options.showWaitingContext ? activityLine(bot) : ''
  if (context) {
    parts.push(context)
  } else if (options.showGroupName && bot.groupNames?.length) {
    parts.push(bot.groupNames.join('、'))
  }
  if (bot.isRemote) {
    parts.push(`远端 · ${bot.hostLabel || bot.host}`)
  }
  return parts.join(' · ')
}

export function searchTargets(snapshot, rawQuery) {
  if (!snapshot) return []
  const query = String(rawQuery || '').trim().toLowerCase()
  const results = []
  const nodeNames = new Map((snapshot.hosts || []).map(h => [h.id, h.nodeName || '']))

  for (const group of getGroups(snapshot)) {
    const members = (group.bots || []).map((b) => b.name)
    const context = `${group.name} ${group.hostLabel || ''} ${group.hostShort || ''} ${nodeNames.get(group.host) || ''} 群聊 群组 group`
    const direct = matchesQuery(query, context, [group.name])
    if (direct || matchesQuery(query, `${context} ${members.join(' ')}`, [group.name, ...members])) {
      const pinIdx = pinnedGroupIndex(snapshot, group)
      const pinned = pinIdx >= 0
      const score = query
        ? (nameScore(query, group.name) || (direct ? 45 : 20)) + (pinned ? 4 : 0)
        : pinned ? (1000 - pinIdx) : 60
      results.push({
        kind: 'group',
        key: `group::${group.id}`,
        title: group.name,
        subtitle: (group.source === 'db' ? `${group.hostLabel} · ${members.length} 位成员` : `自定义分组 · ${members.length} 位成员`) +
          (query && !direct ? ' · 群里有匹配的成员' : ''),
        badge: group.source === 'db' ? canOpenRoom(group) ? '群工作区 ↗' : '左侧栏打开' : '分组',
        tone: 'cyan',
        pinned,
        score,
        group
      })
    }
  }

  for (const bot of getAllBots(snapshot)) {
    const nodeTokens = bot.isRemote ? `远端 remote ${bot.hostLabel || bot.host}` : '本机 local'
    const memberships = bot.groupNames.join('、')
    const context = `${memberships} ${nodeTokens} ${nodeNames.get(bot.host) || ''} ${bot.specialty || ''} ${bot.activeSessionTitle || ''}`
    if (matchesQuery(query, context, [bot.name, ...bot.groupNames])) {
      const pinIdx = pinnedBotIndex(snapshot, bot)
      const pinned = pinIdx >= 0
      const own = nameScore(query, bot.name)
      const statusBoost = (STATUS_PRIORITY[bot.status] ?? 0) * 6
      const score = query
        ? (own ? own + 5 : 40) + statusBoost + (pinned ? 4 : 0)
        : pinned ? (900 - pinIdx) : (50 + statusBoost + (bot.isRemote ? 0 : 3))
      const subParts = []
      if (memberships) subParts.push(memberships)
      subParts.push(bot.isRemote ? `远端 · ${bot.hostLabel || bot.host}` : '本机')
      if (bot.activeSessionTitle) subParts.push(bot.activeSessionTitle)
      results.push({
        kind: 'bot',
        key: `bot::${botKey(bot)}`,
        title: bot.name,
        subtitle: subParts.join(' · '),
        badge: botStatusLabel(bot),
        tone: botStatusTone(bot),
        pinned,
        score,
        bot
      })
    }
  }

  results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return String(a.title || '').localeCompare(String(b.title || ''), 'zh-CN')
  })
  return results
}

export function initialSearchIndex(matches, query) {
  return defaultHit(matches, query)
}

// Everything the overview needs, in reading order. Nothing is listed twice in
// a row: a Bot at work or waiting leaves the "frequent" list below it.
export function overview(snapshot, now = Date.now()) {
  const waiting = getWaitingBots(snapshot)
  const working = getAllBots(snapshot).filter(b => b.status === 'working')
  const busy = new Set([...waiting, ...working].map(botKey))
  return {
    waiting,
    working: sortBotsForDisplay(working, snapshot),
    groups: getGroups(snapshot),
    pinned: sortBotsForDisplay(getAllBots(snapshot).filter(b => isBotPinned(snapshot, b) && !busy.has(botKey(b))), snapshot),
    queue: needsQueue(snapshot, { now })
  }
}

// Bots whose rooms could not be read yet are not "independent".
export function membershipPending(bot) {
  return Boolean(bot?.catalogStatus && !['ready', 'empty'].includes(bot.catalogStatus))
}

export function buildOpenNeedRequest(target) {
  if (!target) return { ok: false, message: '没有找到提问的 Bot 或群组，请刷新后重试。' }
  if (target.kind === 'group') return buildOpenGroupRequest(target.group)
  if (target.kind === 'lost') {
    return { ok: false, message: `这件事是在群聊「${target.roomName}」里提的，现在找不到这个群，可能已删除。需要的话请直接找「${target.botName}」。` }
  }
  const request = buildOpenBotRequest(target.bot)
  if (!request.ok || !target.chatId) return request
  return { ok: true, payload: { ...request.payload, targetType: 'chat', chatId: target.chatId, fallback: 'bot' } }
}

export function buildOpenGroupRequest(group) {
  if (!group) {
    return { ok: false, message: '未找到目标群组，请刷新后重试。' }
  }
  if (group.source === 'custom') {
    return { ok: false, message: `「${group.name}」是自定义分组，没有对应的 Orca 共享群聊。` }
  }
  const folderWorkspaceId = typeof group.folderWorkspaceId === 'string' ? group.folderWorkspaceId.trim() : ''
  if (!canOpenRoom(group)) return { ok: false, message: roomHint(group) }
  return {
    ok: true,
    payload: {
      targetType: 'group',
      groupId: roomKey(group),
      groupName: group.name,
      host: group.host || 'local',
      folderWorkspaceId
    }
  }
}

export function buildOpenBotRequest(bot) {
  if (!bot) {
    return { ok: false, message: '未找到目标 Bot，请刷新后重试。' }
  }
  const host = typeof bot.host === 'string' && bot.host.trim() ? bot.host.trim() : 'local'
  if (bot.routeUnavailable) return { ok: false, message: '配对身份尚未确认，请刷新节点列表后重试。' }
  if (bot.isRemote && host === 'local') {
    return { ok: false, message: '缺少远端节点信息，请刷新 Bot 列表后重试。' }
  }
  if (bot.hostUnreachable) {
    return { ok: false, message: `远端节点 ${bot.hostLabel || host} 当前离线或不可达，请检查连接后刷新。` }
  }
  const payload = { targetType: 'bot', botName: bot.name, botId: bot.id, host }
  // Missing Home data is recoverable. The worker can query just this node.
  if (host !== 'local' && typeof bot.folderWorkspaceId === 'string' && bot.folderWorkspaceId.trim()) {
    payload.folderWorkspaceId = bot.folderWorkspaceId.trim()
  }
  return { ok: true, payload }
}

export function computeMiniWindowHeight(itemCount) {
  // 149px for the handle, separators, search, close, gaps and padding.
  // Fit whole rows above the fixed controls, then scroll the avatar list.
  const rows = Math.min(8, Math.max(1, itemCount))
  return Math.max(216, 149 + rows * 40 + (rows - 1) * 5)
}
