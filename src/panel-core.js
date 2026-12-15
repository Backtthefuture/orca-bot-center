// Pure panel state, filtering, and HTML rendering helpers.
// Shared by src/panel.js (browser frame) and src/panel.test.ts (Node unit tests).

import { botKey, membershipIndex } from '../float/web/membership.mjs'

export const STATUS_LABELS = {
  working: '工作中',
  waiting: '等你处理',
  idle: '空闲',
  paused: '已暂停'
}

export const GROUP_MEMBER_PROXY_SESSION_PREFIX = 'bot-group-member-'

export function isGroupMemberProxySessionId(sessionId) {
  return typeof sessionId === 'string' && sessionId.trim().replace(/^chat:/, '').startsWith(GROUP_MEMBER_PROXY_SESSION_PREFIX)
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function createInitialPanelState(defaultView = 'grid') {
  return {
    view: defaultView === 'list' ? 'list' : 'grid',
    statusFilter: 'all',
    hostFilter: 'all',
    search: '',
    selectedBotId: null,
    selectedBotHost: null,
    selectedGroupId: null,
    collapsed: {},
    searchCollapsed: {},
    managerOpen: false,
    draftGroups: [],
    avatarCache: {},
    expandedChatsBot: null,
    expandedChats: [],
    expandedChatsLoading: false,
    expandedChatsError: '',
    loading: true,
    snapshot: null
  }
}

export function botOpenError(bot, chatId) {
  if (!bot) return '未找到对应的 Bot，请刷新列表后重试。'
  if (isGroupMemberProxySessionId(chatId)) {
    return '已拦截打开成员 Bot 的内部群组代理会话，请直接点击群组「进群聊」进入。'
  }
  if (!bot.isRemote && (!bot.host || bot.host === 'local')) return ''
  if (!bot.host || bot.host === 'local') return '缺少远端节点信息，请刷新 Bot 列表后重试。'
  const node = bot.hostLabel || bot.host
  if (bot.hostUnreachable) return `远端节点 ${node} 离线或不可达，请检查连接后刷新。`
  return ''
}

function botOpenHint(bot) {
  return botOpenError(bot) || (bot.isRemote && !bot.folderWorkspaceId
    ? `节点 ${bot.hostLabel || bot.host} 上的「${bot.name}」缺少主工作区 ID，点击向此节点重新核实。` : '')
}

export function buildOpenChatPayload(bot, chatId) {
  const trimmedChatId = typeof chatId === 'string' && chatId.trim() ? chatId.trim() : ''
  const payload = {
    targetType: trimmedChatId ? 'chat' : 'bot',
    botName: typeof bot?.name === 'string' ? bot.name : ''
  }
  if (typeof bot?.id === 'string' && bot.id.trim()) {
    payload.botId = bot.id.trim()
  }
  if (typeof bot?.host === 'string' && bot.host.trim()) {
    payload.host = bot.host.trim()
  }
  if (trimmedChatId) {
    payload.chatId = trimmedChatId
  } else if (payload.host && payload.host !== 'local' && typeof bot.folderWorkspaceId === 'string' && bot.folderWorkspaceId.trim()) {
    payload.folderWorkspaceId = bot.folderWorkspaceId.trim()
  }
  return payload
}

export function buildListChatsPayload(bot, includeAll = false) {
  const payload = {
    botName: typeof bot?.name === 'string' ? bot.name : ''
  }
  if (typeof bot?.host === 'string' && bot.host.trim()) {
    payload.host = bot.host.trim()
  }
  if (includeAll) {
    payload.includeAll = true
  }
  return payload
}

export function buildOpenGroupChatPayload(group) {
  const payload = {
    targetType: 'group',
    groupId: typeof group?.id === 'string' ? group.id : ''
  }
  if (typeof group?.name === 'string' && group.name.trim()) {
    payload.groupName = group.name.trim()
  }
  if (typeof group?.host === 'string' && group.host.trim()) {
    payload.host = group.host.trim()
  }
  if (typeof group?.folderWorkspaceId === 'string' && group.folderWorkspaceId.trim()) {
    payload.folderWorkspaceId = group.folderWorkspaceId.trim()
  }
  return payload
}

export function resolveBotAvatarUrl(bot, snapshot, avatarCache) {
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

export function renderAvatarInnerHtml(bot, snapshot, avatarCache, mini = false) {
  const url = resolveBotAvatarUrl(bot, snapshot, avatarCache)
  if (url) {
    const cls = mini ? 'mini-avatar-img' : 'avatar-img'
    return `<img class="${cls}" src="${escapeHtml(url)}" alt="${escapeHtml(bot.name || '')}" />`
  }
  return escapeHtml(bot?.emoji || '🤖')
}

export function getVisibleSections(snapshot, state) {
  if (!snapshot) return []
  const q = (state.search || '').trim().toLowerCase()
  const sections = []

  const matchBot = (bot, groupName) => {
    if (state.statusFilter !== 'all' && bot.status !== state.statusFilter) return false
    if (state.hostFilter !== 'all' && bot.host !== state.hostFilter) return false
    if (q) {
      const haystack = `${bot.name} ${bot.specialty || ''} ${groupName || ''} ${bot.hostLabel || ''}`.toLowerCase()
      if (!haystack.includes(q)) return false
    }
    return true
  }

  const { groups, soloBots, byKey } = membershipIndex(snapshot)
  const shown = new Set()
  for (const group of groups) {
    const matched = group.bots.filter((b) => matchBot(b, group.name))
    const emptyRoom = group.source === 'db' && !group.bots.length && !snapshot.rosterError &&
      state.hostFilter === 'all' && state.statusFilter === 'all' && group.name.toLowerCase().includes(q)
    if (!matched.length && !emptyRoom) continue
    // During a text search keep all matching room links but only one result
    // card per Bot, with all its memberships. Normal browsing shows every row.
    const visible = q ? matched.filter((bot) => {
      const key = botKey(bot)
      if (shown.has(key)) return false
      shown.add(key)
      return true
    }).map((bot) => ({ ...bot, groupNames: [...byKey.get(botKey(bot)).names] })) : matched
    if (!visible.length && group.source === 'custom') continue
    sections.push({
      id: group.id,
      groupId: group.groupId || null,
      name: group.name,
      icon: group.icon || '👥',
      kind: 'group',
      source: group.source || 'custom',
      host: group.host || 'local',
      folder: group.folder || null,
      folderWorkspaceId: group.folderWorkspaceId || null,
      canOpenGroupChat: Boolean(group.canOpenGroupChat),
      latestPreview: group.latestPreview || null,
      latestAuthor: group.latestAuthor || null,
      lastActivityAt: group.lastActivityAt ?? null,
      bots: visible,
      members: group.bots,
      waitingCount: group.bots.filter((b) => b.status === 'waiting').length,
      workingCount: group.bots.filter((b) => b.status === 'working').length
    })
  }

  const soloMatched = soloBots.filter((b) => matchBot(b, '独立 Bot'))
  if (soloMatched.length > 0) {
    sections.push({
      id: 'solo-bots',
      name: '独立 Bot',
      icon: '🤖',
      kind: 'solo',
      bots: soloMatched,
      waitingCount: soloMatched.filter((b) => b.status === 'waiting').length,
      workingCount: soloMatched.filter((b) => b.status === 'working').length
    })
  }

  return sections
}

export function getAllBotsFromSnapshot(snapshot) {
  return membershipIndex(snapshot).bots
}

export function findPanelBot(snapshot, id, host) {
  const entry = membershipIndex(snapshot).byKey.get(botKey({ id, host }))
  return entry && !entry.ambiguous && entry.bot.id === id && entry.bot.host === host ? entry.bot : null
}

export function selectPanelWorkspace(state, workspaceId) {
  const id = (workspaceId || '').replace(/^folder:/, '')
  const { groups, bots } = membershipIndex(state.snapshot)
  const matches = (item) => id && item.folderWorkspaceId?.replace(/^folder:/, '') === id
  const group = groups.find((g) => g.source === 'db' && matches(g))
  // A paired workspace may have no local context. Keep its confirmed receipt.
  const bot = id ? bots.find(matches) : bots.find((b) => b.isRemote && !b.hostUnreachable &&
    b.host === state.selectedBotHost && b.id === state.selectedBotId)
  state.selectedGroupId = group?.id ?? null
  state.selectedBotId = group ? null : bot?.id ?? null
  state.selectedBotHost = group ? null : bot?.host ?? null
}

export function toggleDraftMembership(groups, groupId, botId) {
  const group = groups.find((g) => g.id === groupId)
  if (!group || !botId) return
  group.botIds = group.botIds.includes(botId)
    ? group.botIds.filter((id) => id !== botId)
    : [...group.botIds, botId]
}

function renderMemberships(bot, state) {
  if (!state.search.trim() || !bot.groupNames?.length) return ''
  const label = escapeHtml(bot.groupNames.join('、'))
  return `<div class="bot-memberships" title="${label}">${label}</div>`
}

function botStatusLabel(bot) {
  if (bot.hostUnreachable) return '节点离线'
  if (bot.isRemote && !bot.folderWorkspaceId) return '待同步'
  return STATUS_LABELS[bot.status] || bot.status
}

export function shortHostBadge(hostLabel) {
  if (!hostLabel) return '远端'
  if (/^\d+\.\d+\.\d+\.\d+$/.test(hostLabel)) {
    const parts = hostLabel.split('.')
    return `.${parts[3]}`
  }
  return hostLabel.length > 6 ? hostLabel.slice(0, 6) : hostLabel
}

function renderGroupStackedAvatarsHtml(section, state) {
  const previewBots = (section.members || section.bots || []).slice(0, 2)
  if (previewBots.length === 0) {
    return `<span class="group-icon">${escapeHtml(section.icon || '👥')}</span>`
  }
  let html = '<div class="group-stack-av">'
  for (const bot of previewBots) {
    const avatarBg = bot.avatarColor || bot.accentColor
    const avatarInner = renderAvatarInnerHtml(bot, state.snapshot, state.avatarCache, false)
    html += `<div class="mini-av" style="background:${escapeHtml(avatarBg)}">${avatarInner}</div>`
  }
  html += '</div>'
  return html
}

function buildGroupSummaryText(section) {
  if (section.latestPreview) {
    const prefix = section.latestAuthor ? `${section.latestAuthor}：` : ''
    return `${prefix}${section.latestPreview}`
  }
  const parts = []
  if (section.waitingCount > 0) parts.push(`${section.waitingCount} 等你`)
  if (section.workingCount > 0) parts.push(`${section.workingCount} 运行`)
  if (parts.length > 0) return parts.join(' · ')
  const names = (section.members || section.bots || []).map((b) => b.name).join('、')
  return names ? `成员：${names}` : '点击进入群聊'
}

export function renderSectionsHtml(sections, state) {
  if (state.loading && !state.snapshot) {
    return '<div class="empty-state">正在加载 Bot 列表…</div>'
  }
  if (!sections.length) {
    if (!state.snapshot || state.snapshot.rosterError) {
      const message = state.snapshot?.rosterError?.message || '读取 Bot 列表失败，请稍后刷新。'
      return `<div class="empty-state">${escapeHtml(message)}</div>`
    }
    const host = state.snapshot?.hosts?.find((h) => h.id === state.hostFilter)
    if (host?.unreachable) {
      return `<div class="empty-state">节点 ${escapeHtml(host.label)} 离线或不可达，请检查连接后刷新。</div>`
    }
    if (state.snapshot.counts?.all === 0) {
      return state.snapshot.unreachableHosts?.length
        ? '<div class="empty-state">有节点离线或不可达，请检查连接后刷新。</div>'
        : '<div class="empty-state">暂无 Bot。请在 Orca 中创建 Bot 后刷新。</div>'
    }
    return '<div class="empty-state">没有匹配的 Bot</div>'
  }

  let html = ''
  for (const section of sections) {
    const isCollapsed = Boolean((state.search.trim() ? state.searchCollapsed : state.collapsed)[section.id])
    const total = section.members?.length ?? section.bots.length
    html += `<div class="group-block ${isCollapsed ? 'collapsed' : ''}" data-group="${escapeHtml(section.id)}">`

    if (section.kind === 'group' && (section.source === 'db' || section.canOpenGroupChat)) {
      const groupSelected = state.selectedGroupId === section.id ? 'selected' : ''
      const summaryText = buildGroupSummaryText(section)
      const openTitle = section.canOpenGroupChat
        ? escapeHtml(`进入「${section.name}」群聊，可在「群组设置」中添加 Bot`)
        : escapeHtml(`「${section.name}」暂未关联本机群聊工作区，请从左侧边栏打开`)
      const actionTagHtml = section.canOpenGroupChat
        ? '<span class="enter-chat-tag">进群聊 ↗</span>'
        : '<span class="enter-chat-tag sidebar-hint-tag">左侧栏打开</span>'
      const caretChar = isCollapsed ? '▸' : '▾'
      html += `<div class="group-header-a ${groupSelected}">`
      if (section.bots.length) html += `<button type="button" class="group-collapse-btn" data-toggle-group="${escapeHtml(section.id)}" aria-expanded="${isCollapsed ? 'false' : 'true'}" title="折叠 / 展开群成员">${caretChar}</button>`
      html += `<button type="button" class="group-open-area" data-open-group="${escapeHtml(section.id)}" data-target-type="group" title="${openTitle}">`
      html += `<div class="group-open-left">`
      html += renderGroupStackedAvatarsHtml(section, state)
      html += `<div class="group-text-col">`
      html += `<div class="group-name-line">`
      html += `<span class="group-name">${escapeHtml(section.name)}</span>`
      html += `<span class="group-count">${total}</span>`
      if (section.waitingCount > 0) {
        html += `<span class="mini-badge waiting"><span class="dot waiting"></span>${section.waitingCount} 等你</span>`
      }
      if (section.workingCount > 0) {
        html += `<span class="mini-badge working"><span class="dot working"></span>${section.workingCount} 运行</span>`
      }
      html += `</div>`
      html += `<div class="group-preview" title="${escapeHtml(summaryText)}">${escapeHtml(summaryText)}</div>`
      html += `</div></div>`
      html += actionTagHtml
      html += `</button></div>`
    } else {
      html += `<div class="group-header" data-toggle-group="${escapeHtml(section.id)}">`
      html += `<div class="group-left">`
      html += `<span class="chev">▾</span>`
      html += `<span class="group-icon">${escapeHtml(section.icon)}</span>`
      html += `<span class="group-name">${escapeHtml(section.name)}</span>`
      html += `<span class="group-count">${total}</span>`
      html += `</div>`
      html += `<div class="group-badges">`
      if (section.waitingCount > 0) {
        html += `<span class="mini-badge waiting"><span class="dot waiting"></span>${section.waitingCount} 等你</span>`
      }
      if (section.workingCount > 0) {
        html += `<span class="mini-badge working"><span class="dot working"></span>${section.workingCount} 运行</span>`
      }
      html += `</div></div>`
    }

    if (!section.bots.length) {
      html += '</div>'
      continue
    }
    if (state.view === 'grid') {
      html += `<div class="bot-container bot-grid">`
      for (const bot of section.bots) {
        const sel = bot.id === state.selectedBotId && bot.host === state.selectedBotHost ? 'selected' : ''
        const paused = bot.status === 'paused' ? 'paused-card' : ''
        const titleAttr = escapeHtml(botOpenHint(bot) || `${bot.name}${bot.specialty ? '：' + bot.specialty : ''}`)
        html += `<div class="bot-card ${sel} ${paused}" data-open-bot="${escapeHtml(bot.id)}" data-target-type="bot" data-bot-host="${escapeHtml(bot.host)}" title="${titleAttr}">`
        if (bot.isRemote) {
          html += `<span class="remote-tag" title="远端节点：${escapeHtml(bot.hostLabel)}">${escapeHtml(shortHostBadge(bot.hostLabel))}</span>`
        }
        if (bot.chatsCount > 1) {
          html += `<button type="button" class="chat-count-btn" data-chats-bot="${escapeHtml(bot.id)}" title="展开 ${bot.chatsCount} 个会话">${bot.chatsCount}▾</button>`
        }
        const avatarBg = bot.avatarColor || bot.accentColor
        const avatarInner = renderAvatarInnerHtml(bot, state.snapshot, state.avatarCache, false)
        html += `<div class="avatar-wrap">`
        html += `<div class="avatar-box" style="background:${escapeHtml(avatarBg)}">${avatarInner}</div>`
        html += `<span class="status-badge-dot ${escapeHtml(bot.status)}"></span>`
        html += `</div>`
        html += `<div class="card-name"><span>${escapeHtml(bot.name)}</span></div>`
        html += `<div class="card-meta">${escapeHtml(botStatusLabel(bot))}</div>`
        html += renderMemberships(bot, state)
        html += `</div>`
      }
      html += `</div>`
    } else {
      html += `<div class="bot-container bot-list">`
      for (const bot of section.bots) {
        const sel = bot.id === state.selectedBotId && bot.host === state.selectedBotHost ? 'selected' : ''
        const paused = bot.status === 'paused' ? 'paused-card' : ''
        const avatarBg = bot.avatarColor || bot.accentColor
        const avatarInner = renderAvatarInnerHtml(bot, state.snapshot, state.avatarCache, false)
        html += `<div class="bot-row ${sel} ${paused}" data-open-bot="${escapeHtml(bot.id)}" data-target-type="bot" data-bot-host="${escapeHtml(bot.host)}" title="${escapeHtml(botOpenHint(bot) || bot.specialty || bot.name)}">`
        html += `<div class="row-avatar" style="background:${escapeHtml(avatarBg)}">${avatarInner}</div>`
        html += `<div class="row-main">`
        html += `<div class="row-top">`
        html += `<span class="row-name">${escapeHtml(bot.name)}</span>`
        if (bot.isRemote) {
          html += `<span class="row-remote" title="远端节点：${escapeHtml(bot.hostLabel)}">${escapeHtml(shortHostBadge(bot.hostLabel))}</span>`
        }
        html += `</div>`
        html += `<div class="row-desc">${escapeHtml(bot.specialty || bot.agent)}</div>`
        html += renderMemberships(bot, state)
        html += `</div>`
        html += `<div class="row-right">`
        html += `<span class="row-status-text"><span class="dot ${escapeHtml(bot.status)}"></span>${escapeHtml(botStatusLabel(bot))}</span>`
        html += `<button type="button" class="row-chats-btn" data-chats-bot="${escapeHtml(bot.id)}" title="查看历史会话">${bot.chatsCount} 会话 ▾</button>`
        html += `</div>`
        html += `</div>`
      }
      html += `</div>`
    }
    html += `</div>`
  }
  return html
}

export function renderStatusPillsHtml(counts, activeStatus) {
  const c = counts || { all: '—', waiting: '—', working: '—', idle: '—', paused: '—' }
  const defs = [
    { key: 'all', label: `全部 ${c.all}`, dot: '' },
    { key: 'waiting', label: `等你 ${c.waiting}`, dot: 'waiting' },
    { key: 'working', label: `工作中 ${c.working}`, dot: 'working' },
    { key: 'idle', label: `空闲 ${c.idle}`, dot: 'idle' },
    { key: 'paused', label: `暂停 ${c.paused}`, dot: 'paused' }
  ]
  return defs
    .map((d) => {
      const active = activeStatus === d.key ? 'active' : ''
      const dotHtml = d.dot ? `<span class="dot ${d.dot}"></span>` : ''
      return `<button type="button" class="pill ${active}" data-status="${d.key}">${dotHtml}${escapeHtml(d.label)}</button>`
    })
    .join('')
}

export function renderHostOptionsHtml(hosts, activeHost) {
  const options = [`<option value="all"${activeHost === 'all' ? ' selected' : ''}>全部节点</option>`]
  for (const h of hosts || []) {
    const selected = activeHost === h.id ? ' selected' : ''
    options.push(
      `<option value="${escapeHtml(h.id)}"${selected}>${escapeHtml(h.label)} (${h.count})${h.unreachable ? ' · 离线' : ''}</option>`
    )
  }
  return options.join('')
}

export function renderChatsDrawerHtml(state) {
  if (!state.expandedChatsBot) return ''
  const bot = state.expandedChatsBot
  const headAvatar = renderAvatarInnerHtml(bot, state.snapshot, state.avatarCache, true)
  let html = `<div class="chats-drawer-head">`
  html += `<span>${headAvatar} ${escapeHtml(bot.name)} · 会话列表</span>`
  html += `<button type="button" class="danger-btn" data-close-chats="1">关闭</button>`
  html += `</div>`

  if (state.expandedChatsLoading) {
    html += `<div class="empty-state" style="padding:12px;">正在拉取会话…</div>`
    return html
  }
  if (state.expandedChatsError) {
    html += `<div class="empty-state" style="padding:12px;">${escapeHtml(state.expandedChatsError)}</div>`
    return html
  }
  const visibleChats = (state.expandedChats || []).filter((chat) => chat && !isGroupMemberProxySessionId(chat.id))
  if (!visibleChats.length) {
    html += `<div class="empty-state" style="padding:12px;">暂无可用会话</div>`
    return html
  }

  for (const chat of visibleChats) {
    const preview = chat.lastSaid || chat.lastAsked || ''
    html += `<div class="chat-item" data-open-chat-id="${escapeHtml(chat.id)}" data-target-type="chat">`
    html += `<div class="chat-item-top">`
    html += `<span class="chat-item-title">${escapeHtml(chat.title)}</span>`
    if (chat.home) html += `<span class="chat-home-tag">Home</span>`
    html += `</div>`
    if (preview) {
      html += `<div class="chat-item-preview">${escapeHtml(preview.slice(0, 72))}</div>`
    }
    html += `</div>`
  }
  return html
}

export function renderManagerHtml(draftGroups, allBots, snapshot, avatarCache) {
  const dbGroups = membershipIndex(snapshot).groups.filter((g) => g.source === 'db')
  let html = ''

  if (dbGroups.length > 0) {
    html += `<div class="manager-section-label">Orca 已有群组（自动同步）</div>`
    html += '<div class="manager-hint">进群聊后，在 Orca「群组设置」中添加 Bot，再点刷新核对成员。</div>'
    for (const g of dbGroups) {
      const names = (g.bots || []).map((b) => b.name).join('、') || '暂无成员'
      const action = g.canOpenGroupChat && g.folderWorkspaceId
        ? `<button type="button" class="enter-chat-tag" data-open-group="${escapeHtml(g.id)}" data-target-type="group" aria-label="进入「${escapeHtml(g.name)}」群聊" title="进入「${escapeHtml(g.name)}」后打开群组设置">进群聊 ↗</button>`
        : '<span class="manager-source-tag">左侧栏打开</span>'
      html += `<div class="manager-readonly-card">`
      html += `<div class="manager-readonly-head"><span>${escapeHtml(g.icon || '👥')} ${escapeHtml(g.name)}</span>${action}</div>`
      html += `<div class="manager-readonly-members">成员（${g.bots.length}）：${escapeHtml(names)}</div>`
      html += `</div>`
    }
  }

  html += '<div class="manager-section-label">自定义分组</div>'
  html += '<div class="manager-hint">可把同一 Bot 放进多个分组。分组仅用于整理指挥台，Orca 群聊成员保持不变。</div>'

  if (!draftGroups.length) {
    html += '<div class="empty-state" style="padding:12px;">还没有自定义分组，可在上方新建并分配 Bot。</div>'
    return html
  }

  for (const group of draftGroups) {
    html += `<div class="manager-card" data-mgr-group="${escapeHtml(group.id)}">`
    html += `<div class="manager-card-top">`
    html += `<input class="manager-icon-input" data-mgr-icon="${escapeHtml(group.id)}" value="${escapeHtml(group.icon)}" maxlength="4" />`
    html += `<input class="manager-name-input" data-mgr-name="${escapeHtml(group.id)}" value="${escapeHtml(group.name)}" placeholder="群组名称" />`
    html += `<button type="button" class="danger-btn" data-mgr-delete="${escapeHtml(group.id)}">删除</button>`
    html += `</div>`
    html += `<div class="member-chips">`
    for (const bot of allBots) {
      const scoped = JSON.stringify([bot.host, bot.id])
      const collision = allBots.some((b) => b.id === bot.id && b.host !== bot.host)
      const key = collision || group.botIds.includes(scoped) ? scoped : bot.id
      const assigned = group.botIds.includes(key)
      const label = collision ? `${bot.name} · ${bot.hostLabel || bot.host}` : bot.name
      const chipAvatar = renderAvatarInnerHtml(bot, snapshot, avatarCache, true)
      html += `<button type="button" class="member-chip ${assigned ? 'assigned' : ''}" data-mgr-toggle-bot="${escapeHtml(key)}" aria-pressed="${assigned}">${chipAvatar}${escapeHtml(label)}</button>`
    }
    html += `</div>`
    html += `</div>`
  }
  return html
}
