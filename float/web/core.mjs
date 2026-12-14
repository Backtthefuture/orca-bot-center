// Pure UI state, categorization, filtering, and jump payload logic for Bot 指挥台 v1.3 常驻小窗.
// Shared between WKWebView (web/app.js) and Node unit tests (tests/core.test.mjs).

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

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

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
    return `跟随系统（${effectiveTheme === 'light' ? '宣纸白' : '深海夜'}）`
  }
  return themePref === 'light' ? '宣纸白（手动）' : '深海夜（手动）'
}

export function createInitialState(overrides = {}) {
  return {
    mode: overrides.mode === 'mini' ? 'mini' : 'float',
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
    searchIndex: 0,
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
  if (remote && (workspaceId || !getAllBots(state.snapshot).some((bot) =>
    bot.isRemote && !bot.hostUnreachable && isBotActive(bot, remote)
  ))) state.confirmedRemoteWorkspaceId = null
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
    state.confirmedRemoteWorkspaceId = message.workspaceId && getAllBots(state.snapshot).some((bot) =>
      bot.isRemote && `bot::${botKey(bot)}` === key
    ) ? message.workspaceId : null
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
  const target = normalizeWorkspaceId(group?.folderWorkspaceId)
  return Boolean(active && target && active === target)
}

export function isBotActive(bot, activeWorkspaceId) {
  const active = normalizeWorkspaceId(activeWorkspaceId)
  const target = normalizeWorkspaceId(bot?.folderWorkspaceId)
  return Boolean(active && target && active === target)
}

export function botKey(bot) {
  return `${bot?.host || 'local'}::${bot?.id || bot?.name || ''}`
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
  if (!snapshot) return []
  const out = []
  const seen = new Set()
  for (const group of snapshot.groups || []) {
    for (const bot of group.bots || []) {
      const key = botKey(bot)
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ ...bot, _groupName: group.name, _groupId: group.id })
    }
  }
  for (const bot of snapshot.soloBots || []) {
    const key = botKey(bot)
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ ...bot, _groupName: null, _groupId: null })
  }
  return out
}

export function sortBotsForDisplay(bots) {
  return [...bots].sort((a, b) => {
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
  const groups = Array.isArray(snapshot?.groups) ? snapshot.groups : []
  return [...groups].sort((a, b) => {
    const aDb = a.source === 'db' ? 1 : 0
    const bDb = b.source === 'db' ? 1 : 0
    if (aDb !== bDb) return bDb - aDb
    return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN')
  })
}

export function getOtherBots(snapshot) {
  const solo = Array.isArray(snapshot?.soloBots) ? snapshot.soloBots : []
  return sortBotsForDisplay(solo.filter((b) => b.status !== 'waiting'))
}

export function getMiniItems(snapshot, activeWorkspaceId = null, maxBots = 10) {
  if (!snapshot) return []
  const items = []

  // Real Orca Bot Groups first
  for (const group of getGroups(snapshot)) {
    if (group.source === 'db' && group.canOpenGroupChat !== false) {
      items.push({
        kind: 'group',
        id: group.id,
        label: group.name,
        active: isGroupActive(group, activeWorkspaceId),
        group
      })
    }
  }

  // Prioritized Bots (waiting -> working -> active -> unread -> local non-paused -> remote non-paused -> paused)
  const bots = getAllBots(snapshot).sort((a, b) => {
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
    const isOff = Boolean(h.unreachable) || unreachableSet.has(h.id) || unreachableSet.has(h.label)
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

  const waitingCount = snapshot?.counts?.waiting ?? getWaitingBots(snapshot).length
  const workingCount = snapshot?.counts?.working ?? 0
  const totalBots = snapshot?.counts?.all ?? getAllBots(snapshot).length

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

export function botSubtitle(bot, options = {}) {
  const parts = []
  if (options.showWaitingContext && bot.activeSessionTitle) {
    parts.push(bot.activeSessionTitle)
  } else if (options.showGroupName && bot._groupName) {
    parts.push(bot._groupName)
  }
  if (bot.isRemote) {
    parts.push(`远端 · ${bot.hostLabel || bot.host}`)
  } else if (options.showWaitingContext && !bot.activeSessionTitle) {
    parts.push('等待你的回应')
  }
  return parts.join(' · ')
}

export function searchTargets(snapshot, rawQuery) {
  if (!snapshot) return []
  const query = String(rawQuery || '').trim().toLowerCase()
  const results = []

  for (const group of getGroups(snapshot)) {
    const memberNames = (group.bots || []).map((b) => b.name).join(' ')
    const haystack = `${group.name} 群聊 群组 group ${memberNames}`.toLowerCase()
    if (!query || haystack.includes(query)) {
      const nameLower = String(group.name || '').toLowerCase()
      const score = query
        ? (nameLower === query ? 100 : nameLower.startsWith(query) ? 85 : nameLower.includes(query) ? 70 : 45)
        : 60
      results.push({
        kind: 'group',
        key: `group::${group.id}`,
        title: group.name,
        subtitle: group.source === 'db' ? `共享群聊 · ${(group.bots || []).length} 位成员` : `自定义分组 · ${(group.bots || []).length} 位成员`,
        badge: group.source === 'db' ? '进群聊 ↗' : '分组',
        tone: 'cyan',
        score,
        group
      })
    }
  }

  for (const bot of getAllBots(snapshot)) {
    const nodeTokens = bot.isRemote ? `远端 remote ${bot.hostLabel || bot.host}` : '本机 local'
    const haystack = `${bot.name} ${bot._groupName || ''} ${nodeTokens} ${bot.specialty || ''} ${bot.activeSessionTitle || ''}`.toLowerCase()
    if (!query || haystack.includes(query)) {
      const nameLower = String(bot.name || '').toLowerCase()
      const statusBoost = (STATUS_PRIORITY[bot.status] ?? 0) * 6
      const score = query
        ? (nameLower === query ? 105 : nameLower.startsWith(query) ? 90 : nameLower.includes(query) ? 75 : 40) + statusBoost
        : 50 + statusBoost + (bot.isRemote ? 0 : 3)
      const subParts = []
      if (bot._groupName) subParts.push(bot._groupName)
      subParts.push(bot.isRemote ? `远端 · ${bot.hostLabel || bot.host}` : '本机')
      if (bot.activeSessionTitle) subParts.push(bot.activeSessionTitle)
      results.push({
        kind: 'bot',
        key: `bot::${botKey(bot)}`,
        title: bot.name,
        subtitle: subParts.join(' · '),
        badge: botStatusLabel(bot),
        tone: botStatusTone(bot),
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

export function buildOpenGroupRequest(group) {
  if (!group) {
    return { ok: false, message: '未找到目标群组，请刷新后重试。' }
  }
  if (group.source === 'custom') {
    return { ok: false, message: `「${group.name}」是自定义分组，没有对应的 Orca 共享群聊。` }
  }
  const folderWorkspaceId = typeof group.folderWorkspaceId === 'string' ? group.folderWorkspaceId.trim() : ''
  if (!folderWorkspaceId) {
    return { ok: false, message: `「${group.name}」缺少群聊工作区 ID，请确认已同步到本机 Orca 后刷新。` }
  }
  return {
    ok: true,
    payload: {
      targetType: 'group',
      groupId: group.id,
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
