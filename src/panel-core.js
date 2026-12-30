// Pure panel state, filtering, and HTML rendering helpers.
// Shared by src/panel.js (browser frame) and src/panel.test.ts (Node unit tests).

import {
  botKey,
  canOpenRoom,
  catalogText,
  comparePinnedOrder,
  getPinnedTargets,
  hostTitles,
  isBotPinned,
  isGroupPinned,
  membershipIndex,
  pinnedBotIndex,
  pinnedGroupIndex,
  roomHint,
  roomKey,
  shortHostBadge
} from '../float/web/membership.mjs'
import { deskTabs, escapeHtml, matchesQuery, needsOf, needsQueue, needsTitle, peekButton, renderNeed, renderNeeds, renderPeek,
  sectionTitle } from '../float/web/desk.mjs'
import { overview, searchTargets } from '../float/web/core.mjs'

export {
  escapeHtml,
  botKey,
  getPinnedTargets,
  isBotPinned,
  isGroupPinned,
  pinnedBotIndex,
  pinnedGroupIndex,
  roomKey
}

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

export { shortHostBadge }

export function viewPreference(saved, configured) {
  return saved === 'grid' || saved === 'list' ? saved : configured === 'grid' ? 'grid' : 'list'
}

export function createInitialPanelState(defaultView = 'list') {
  return {
    view: viewPreference(null, defaultView),
    tab: 'bots',
    peekKey: null,
    olderOpen: false,
    seenOpen: false,
    undoSeen: [],
    connectFailures: 0,
    searchIndex: -1,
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
    return '已拦截内部代理会话，请从 Orca 左侧对应节点打开群聊。'
  }
  if (bot.routeUnavailable) return '配对身份尚未确认，请刷新节点列表后重试。'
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
    groupId: typeof group?.id === 'string' ? roomKey(group) : ''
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
  const emoji = escapeHtml(bot?.emoji || '🤖')
  return bot?.avatarKey ? `<span data-avatar-key="${escapeHtml(bot.avatarKey)}" data-mini="${mini}" data-alt="${escapeHtml(bot.name)}">${emoji}</span>` : emoji
}

// One work queue per panel. Never request the snapshot as an image retry.
// Only the worker can defer a key, and each pass must make progress.
export function createAvatarFetcher(cache, request, onReady) {
  let wanted = new Set()
  const tried = new Map()
  let stamp = 0
  let task
  async function drain() {
    try {
      while (true) {
        const keys = [...wanted].filter(key => !cache[key] && tried.get(key) !== stamp).slice(0, 8)
        if (!keys.length) return
        const generation = stamp
        for (const key of keys) tried.set(key, generation)
        let answer
        try { answer = await request(keys) }
        catch { continue }
        let progress = false
        for (const key of keys) {
          const url = answer?.assets?.[key]
          if (wanted.has(key) && typeof url === 'string' && url.startsWith('data:image/')) {
            cache[key] = url
            progress = true
          }
        }
        if (progress) {
          for (const key of keys) if (!cache[key] && answer?.deferred?.includes(key)) tried.delete(key)
          onReady()
        }
      }
    } finally { task = null }
  }
  return snapshot => {
    wanted = new Set(getAllBotsFromSnapshot(snapshot).map(b => b.avatarKey).filter(Boolean))
    stamp = snapshot.updatedAt || 0
    for (const key of Object.keys(cache)) if (!wanted.has(key)) delete cache[key]
    for (const key of tried.keys()) if (!wanted.has(key)) tried.delete(key)
    // Assign before the first drain so a synchronous empty -> populated
    // update cannot get stuck behind an already completed request.
    if (!task) task = Promise.resolve().then(drain)
    return task
  }
}

export function getVisibleSections(snapshot, state) {
  if (!snapshot) return []
  const q = (state.search || '').trim().toLowerCase()
  const sections = []

  const matchBot = (bot, groupName) => {
    if (state.statusFilter !== 'all' && bot.status !== state.statusFilter) return false
    if (state.hostFilter !== 'all' && bot.host !== state.hostFilter) return false
    return !q || matchesQuery(q, `${bot.specialty || ''} ${groupName || ''} ${bot.hostLabel || ''}`, [bot.name, groupName || ''])
  }

  const { groups, soloBots, byKey } = membershipIndex(snapshot)
  const orderedGroups = groups
    .map((group, index) => ({ group, index }))
    .sort((a, b) => {
      const pinDiff = comparePinnedOrder(pinnedGroupIndex(snapshot, a.group), pinnedGroupIndex(snapshot, b.group))
      return pinDiff !== 0 ? pinDiff : a.index - b.index
    })
    .map((entry) => entry.group)

  const sortBotsPinnedFirst = (list) => list
    .map((bot, index) => ({ bot, index }))
    .sort((a, b) => {
      const pinDiff = comparePinnedOrder(pinnedBotIndex(snapshot, a.bot), pinnedBotIndex(snapshot, b.bot))
      return pinDiff !== 0 ? pinDiff : a.index - b.index
    })
    .map((entry) => entry.bot)

  const shown = new Set()
  for (const group of orderedGroups) {
    const groupText = `${group.name} ${group.source === 'db' ? group.hostLabel : ''}`
    const sortedMembers = sortBotsPinnedFirst(group.bots)
    const matched = sortedMembers.filter((b) => matchBot(b, groupText))
    const emptyRoom = group.source === 'db' && !group.bots.length && !snapshot.rosterError &&
      (state.hostFilter === 'all' || state.hostFilter === group.host) && state.statusFilter === 'all' && groupText.toLowerCase().includes(q)
    if (!matched.length && !emptyRoom) continue
    // During a text search keep all matching room links but only one result
    // card per Bot, with all its memberships. Normal browsing shows every row.
    const visible = q ? matched.filter((bot) => {
      const key = botKey(bot)
      if (shown.has(key)) return false
      shown.add(key)
      return true
    }).map((bot) => ({ ...bot, groupNames: byKey.get(botKey(bot)).labels })) : matched
    if (!visible.length && group.source === 'custom') continue
    sections.push({
      id: group.id,
      groupId: group.groupId || null,
      name: group.name,
      icon: group.icon || '👥',
      kind: 'group',
      source: group.source || 'custom',
      host: group.host || 'local',
      hostLabel: group.hostLabel,
      hostShort: group.hostShort,
      unresolvedMembers: group.unresolvedMembers,
      catalogStatus: group.catalogStatus,
      folder: group.folder || null,
      folderWorkspaceId: group.folderWorkspaceId || null,
      canOpenGroupChat: canOpenRoom(group),
      pinned: isGroupPinned(snapshot, group),
      latestPreview: group.latestPreview || null,
      latestAuthor: group.latestAuthor || null,
      lastActivityAt: group.lastActivityAt ?? null,
      bots: visible,
      members: sortedMembers,
      waitingCount: group.bots.filter((b) => b.status === 'waiting').length,
      workingCount: group.bots.filter((b) => b.status === 'working').length
    })
  }

  for (const pending of [false, true]) {
    const label = pending ? '其他 Bot · 群目录待确认' : '独立 Bot'
    const soloMatched = sortBotsPinnedFirst(
      soloBots.filter(b => Boolean(b.catalogStatus && !['ready', 'empty'].includes(b.catalogStatus)) === pending &&
        matchBot(b, label))
    )
    if (!soloMatched.length) continue
    sections.push({
      id: pending ? 'pending-bots' : 'solo-bots',
      name: label,
      icon: '🤖',
      kind: 'solo',
      pinned: false,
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
  const candidates = [...groups.filter(g => g.source === 'db'), ...bots].filter(matches)
  const selected = candidates.length === 1 ? candidates[0] : null
  const group = id ? (selected?.source === 'db' && canOpenRoom(selected) ? selected : null) :
    groups.find(g => g.id === state.selectedGroupId && g.host && g.host !== 'local' && canOpenRoom(g))
  const bot = id ? (selected?.source ? null : selected) : bots.find((b) => b.isRemote && !b.hostUnreachable &&
    b.host === state.selectedBotHost && b.id === state.selectedBotId)
  state.selectedGroupId = group?.id ?? null
  state.selectedBotId = group ? null : bot?.id ?? null
  state.selectedBotHost = group ? null : bot?.host ?? null
}

export function draftMemberships(snapshot) {
  const bots = getAllBotsFromSnapshot(snapshot)
  return (snapshot?.customGroups || []).map(group => ({
    ...group,
    botIds: [...new Set(group.botIds.map(key => {
      const matches = bots.filter(b => b.id === key)
      return matches.length === 1 ? JSON.stringify([matches[0].host, matches[0].id]) : key
    }))]
  }))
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

function groupNode(group) {
  return `<span class="node-badge" title="${escapeHtml(group.hostLabel)}">${escapeHtml(group.hostShort || group.hostLabel || '本机')}</span>`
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
  if (section.unresolvedMembers) return `${section.unresolvedMembers} 位跨机成员待确认`
  if (!section.canOpenGroupChat) return roomHint(section)
  if (section.latestPreview) {
    const prefix = section.latestAuthor ? `${section.latestAuthor}：` : ''
    return `${prefix}${section.latestPreview}`
  }
  const parts = []
  if (section.waitingCount > 0) parts.push(`${section.waitingCount} 等你`)
  if (section.workingCount > 0) parts.push(`${section.workingCount} 运行`)
  if (parts.length > 0) return parts.join(' · ')
  const names = (section.members || section.bots || []).map((b) => b.name).join('、')
  return names ? `成员：${names}` : '打开群工作区'
}

const PIN_ICON_SVG = '<svg aria-hidden="true" class="pin-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3l7 7M13 4 6 9l-2-1-1 2 10 10 2-1-1-3 6-7M8.5 15.5 3 21"/></svg>'

function renderPinMarkHtml(title = '已置顶', extraClass = '') {
  const cls = extraClass ? `pin-mark ${extraClass}` : 'pin-mark'
  return `<span class="${cls}" title="${escapeHtml(title)}" aria-label="${escapeHtml(title)}">${PIN_ICON_SVG}</span>`
}

function renderPinnedDividerHtml(isGrid = false) {
  return `<div class="pinned-divider${isGrid ? ' grid-divider' : ''}" aria-hidden="true"><span>以上已置顶</span></div>`
}

// The overview starts folded, so six rooms cannot push everything else away.
// A choice made by hand is remembered and wins in every view.
export function isSectionCollapsed(state, id) {
  return Boolean((state.search.trim() ? state.searchCollapsed : state.collapsed)[id] ?? state.tab === 'home')
}

function hostShortOf(state, id) {
  return id === 'local' ? '' : getAllBotsFromSnapshot(state.snapshot).find(b => b.host === id)?.hostShort || ''
}

function renderNeedCard(state, need, compact) {
  const bot = findPanelBot(state.snapshot, need.botId, need.host)
  const face = bot ? `<div class="row-avatar need-avatar" style="background:${escapeHtml(bot.avatarColor || bot.accentColor)}">${
    renderAvatarInnerHtml(bot, state.snapshot, state.avatarCache, false)}</div>` : ''
  return renderNeed(need, { compact, face, hostShort: hostShortOf(state, need.host) })
}

const needsHtml = (state, options) => renderNeeds(state.snapshot, { host: state.hostFilter, older: state.olderOpen, seenOpen: state.seenOpen,
  draw: (need, compact) => renderNeedCard(state, need, compact), ...options })

export function renderTabsHtml(state) {
  const counts = state.snapshot && !state.snapshot.rosterError ? state.snapshot.counts : null
  return deskTabs(counts, needsQueue(state.snapshot).open, state.search.trim() ? '' : state.tab)
}

export function renderHomeHtml(state) {
  const { waiting, working, pinned, queue } = overview(state.snapshot)
  const onHost = (b) => state.hostFilter === 'all' || b.host === state.hostFilter
  const rows = (bots, scope) => bots.filter(onHost).map(b => renderBotRowHtml(b, state, scope)).join('')
  const section = (title, note, body) => body ? `<div>${sectionTitle(title, note)}<div class="bot-list">${body}</div></div>` : ''
  const groups = getVisibleSections(state.snapshot, { ...state, statusFilter: 'all' }).filter(s => s.kind === 'group')
  const asks = waiting.length || queue.recent.length + queue.older.length
    ? rows(waiting, 'waiting') + needsHtml(state, { limit: 3 }) : ''
  const all = getAllBotsFromSnapshot(state.snapshot).filter(onHost).length
  return section('等我', waiting.length ? `${waiting.length} 个 Bot 停下来等确认` : '', asks) +
    section('工作中', '', rows(working, 'working')) +
    (groups.length ? `<div>${sectionTitle('群组', `${groups.length} 个`)}<div class="home-groups">${renderSectionsHtml(groups, state)}</div></div>` : '') +
    section('常用 Bot', '右键可置顶', rows(pinned, 'pinned')) +
    `<button type="button" class="dk-more" data-tab="bots">浏览全部 ${all} 个 Bot</button>`
}

export function renderNeedsHtml(state) {
  const waiting = overview(state.snapshot).waiting.filter(b => state.hostFilter === 'all' || b.host === state.hostFilter)
  return (waiting.length ? `<div>${sectionTitle('停下来等确认', `${waiting.length} 个`)}<div class="bot-list">${
    waiting.map(b => renderBotRowHtml(b, state, 'waiting')).join('')}</div></div>` : '') +
    `<div>${needsTitle(state.snapshot, { host: state.hostFilter, undo: state.undoSeen })}${needsHtml(state)}</div>`
}

export function renderWorkingHtml(state) {
  const working = overview(state.snapshot).working.filter(b => state.hostFilter === 'all' || b.host === state.hostFilter)
  return `<div class="bot-list">${working.map(b => renderBotRowHtml(b, state, 'working')).join('') ||
    '<div class="empty-state">现在没有 Bot 在工作。</div>'}</div>`
}

export function panelHits(state) {
  return searchTargets(state.snapshot, state.search).filter(hit =>
    state.hostFilter === 'all' || ((hit.group || hit.bot).host || 'local') === state.hostFilter)
}

// Rooms and private chats are listed apart, so a member's name can never be
// mistaken for the room it was found in.
export function renderHitsHtml(state) {
  const hits = panelHits(state)
  if (!hits.length) return '<div class="empty-state">没有匹配结果。试试名称的一部分，或拼音首字母。</div>'
  const draw = (hit, i) => {
    const target = hit.group || hit.bot
    const face = hit.bot ? `<div class="row-avatar" style="background:${escapeHtml(hit.bot.avatarColor || hit.bot.accentColor)}">${
      renderAvatarInnerHtml(hit.bot, state.snapshot, state.avatarCache, false)}</div>` : renderGroupStackedAvatarsHtml(target, state)
    const attrs = hit.bot ? `data-open-bot="${escapeHtml(hit.bot.id)}" data-bot-host="${escapeHtml(hit.bot.host)}"`
      : canOpenRoom(target) ? `data-open-group="${escapeHtml(target.id)}"` : target.source === 'custom'
        ? 'data-custom-hit="1"' : `data-room-hint="${escapeHtml(roomHint(target))}"`
    return `<div class="bot-row hit${i === state.searchIndex ? ' picked' : ''}" ${attrs} data-hit="${i}">${face}<div class="row-main"><div class="row-top"><span class="row-name">${
      escapeHtml(hit.title)}</span></div><div class="row-desc">${escapeHtml(hit.subtitle)}</div></div></div>`
  }
  const part = (title, kind) => {
    const list = hits.flatMap((hit, i) => hit.kind === kind ? [draw(hit, i)] : [])
    return list.length ? `<div>${sectionTitle(title, `${list.length} 个`)}<div class="bot-list">${list.join('')}</div></div>` : ''
  }
  const note = state.searchIndex < 0 ? '有多个匹配，先用 ↑↓ 选中再按回车' : '按回车打开选中的目标'
  return `<div class="dk-hint" id="hitNote">${note}</div>${part('群聊', 'group')}${part('单人会话', 'bot')}`
}

export function renderHostNamesHtml(snapshot) {
  const remote = (snapshot?.hosts || []).filter(h => h.isRemote)
  if (!remote.length) return ''
  return `<div class="manager-section-label">节点名称（只在指挥台里显示）</div>${remote.map(h =>
    `<div class="host-name-row"><span title="${escapeHtml(h.nodeName || h.label)}">${escapeHtml(h.nodeName || h.label)}</span>
      <input class="manager-name-input" data-host-alias="${escapeHtml(h.id)}" value="${escapeHtml(h.nodeName ? h.label : '')}" maxlength="20" placeholder="例如 Mini" aria-label="${escapeHtml(h.nodeName || h.label)} 的显示名称" />
      <button type="button" class="danger-btn" data-save-alias="${escapeHtml(h.id)}">保存</button></div>`).join('')}`
}

function renderBotRowHtml(bot, state, scope = 'list') {
  const pinned = isBotPinned(state.snapshot, bot)
  const peekKey = `${scope}|${botKey(bot)}`
  const peeking = state.peekKey === peekKey
  const sel = bot.id === state.selectedBotId && bot.host === state.selectedBotHost ? 'selected' : ''
  const paused = bot.status === 'paused' ? 'paused-card' : ''
  let html = `<div class="bot-row ${sel} ${paused}${pinned ? ' pinned' : ''} dk-row" tabindex="0" data-open-bot="${escapeHtml(bot.id)}" data-target-type="bot" data-bot-host="${escapeHtml(bot.host)}" title="${escapeHtml(botOpenHint(bot) || bot.specialty || bot.name)}">`
  html += `<div class="row-avatar" style="background:${escapeHtml(bot.avatarColor || bot.accentColor)}">${renderAvatarInnerHtml(bot, state.snapshot, state.avatarCache, false)}</div>`
  html += `<div class="row-main">`
  html += `<div class="row-top">`
  html += `<span class="row-name">${escapeHtml(bot.name)}</span>`
  if (pinned) html += renderPinMarkHtml('已置顶 Bot')
  if (bot.isRemote) {
    html += `<span class="row-remote" title="远端节点：${escapeHtml(bot.hostLabel)}">${escapeHtml(bot.hostShort || shortHostBadge(bot.hostLabel))}</span>`
  }
  html += `</div>`
  html += `<div class="row-desc">${escapeHtml(bot.specialty || bot.agent)}</div>`
  html += renderMemberships(bot, state)
  html += `</div>`
  html += `<div class="row-right">`
  html += `<span class="row-status-text"><span class="dot ${escapeHtml(bot.status)}"></span>${escapeHtml(botStatusLabel(bot))}</span>`
  html += `<button type="button" class="row-chats-btn" data-chats-bot="${escapeHtml(bot.id)}" title="查看历史会话">${bot.chatsCount} 会话 ▾</button>`
  html += `</div>${peekButton(peekKey, peeking, bot.name)}</div>`
  return html + (peeking ? renderPeek(bot, { needs: needsOf(state.snapshot, bot) }) : '')
}

export function renderSectionsHtml(sections, state) {
  if (state.loading && !state.snapshot) {
    return `<div class="empty-state">${state.connectFailures > 3 ? '指挥台后台还没有响应，正在自动重试。' : '正在加载 Bot 列表…'}</div>`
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
  let sawPinnedGroup = false
  let insertedGroupDivider = false
  for (const section of sections) {
    if (section.kind === 'group') {
      if (section.pinned) {
        sawPinnedGroup = true
      } else if (sawPinnedGroup && !insertedGroupDivider) {
        html += renderPinnedDividerHtml(false)
        insertedGroupDivider = true
      }
    }

    const isCollapsed = isSectionCollapsed(state, section.id)
    const total = section.members?.length ?? section.bots.length
    const groupPinnedCls = section.pinned ? ' pinned' : ''
    html += `<div class="group-block ${isCollapsed ? 'collapsed' : ''}${groupPinnedCls}" data-group="${escapeHtml(section.id)}" data-group-kind="${escapeHtml(section.kind)}">`

    if (section.kind === 'group' && (section.source === 'db' || section.canOpenGroupChat)) {
      const groupSelected = state.selectedGroupId === section.id ? 'selected' : ''
      const summaryText = buildGroupSummaryText(section)
      const openTitle = escapeHtml(section.canOpenGroupChat
        ? `打开「${section.hostLabel}」的「${section.name}」群工作区` : roomHint(section))
      const actionTagHtml = section.canOpenGroupChat
        ? '<span class="enter-chat-tag">群工作区 ↗</span>'
        : '<span class="enter-chat-tag sidebar-hint-tag">左侧栏打开</span>'
      const caretChar = isCollapsed ? '▸' : '▾'
      const peekKey = `group|${section.id}`
      const peeking = state.peekKey === peekKey
      html += `<div class="group-header-a ${groupSelected}${groupPinnedCls} dk-row" data-ctx-group="${escapeHtml(section.id)}">`
      if (section.bots.length) html += `<button type="button" class="group-collapse-btn" data-toggle-group="${escapeHtml(section.id)}" aria-expanded="${isCollapsed ? 'false' : 'true'}" title="折叠 / 展开群成员">${caretChar}</button>`
      html += `<button type="button" class="group-open-area" ${section.canOpenGroupChat ? `data-open-group="${escapeHtml(section.id)}" data-target-type="group"` : `data-room-hint="${openTitle}"`} title="${openTitle}">`
      html += `<div class="group-open-left">`
      html += renderGroupStackedAvatarsHtml(section, state)
      html += `<div class="group-text-col">`
      html += `<div class="group-name-line">`
      html += `<span class="group-name">${escapeHtml(section.name)}</span>`
      if (section.pinned) html += renderPinMarkHtml('已置顶群组')
      html += `<span class="group-count">${total}</span>`
      if (section.waitingCount > 0) {
        html += `<span class="mini-badge waiting"><span class="dot waiting"></span>${section.waitingCount} 等你</span>`
      }
      if (section.workingCount > 0) {
        html += `<span class="mini-badge working"><span class="dot working"></span>${section.workingCount} 运行</span>`
      }
      html += `</div>`
      html += `<div class="group-preview" title="${escapeHtml(summaryText)}">${groupNode(section)} ${escapeHtml(summaryText)}</div>`
      html += `</div></div>`
      html += actionTagHtml
      html += `</button>${peekButton(peekKey, peeking, section.name)}</div>`
      if (peeking) html += renderPeek({ ...section, bots: section.members }, { kind: 'group' })
    } else {
      const ctxAttr = section.kind === 'group' ? ` data-ctx-group="${escapeHtml(section.id)}"` : ''
      html += `<div class="group-header${groupPinnedCls}" data-toggle-group="${escapeHtml(section.id)}"${ctxAttr}>`
      html += `<div class="group-left">`
      html += `<span class="chev">▾</span>`
      html += `<span class="group-icon">${escapeHtml(section.icon)}</span>`
      html += `<span class="group-name">${escapeHtml(section.name)}</span>`
      if (section.pinned) html += renderPinMarkHtml('已置顶群组')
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
      let sawPinnedBot = false
      let insertedBotDivider = false
      for (const bot of section.bots) {
        const pinned = isBotPinned(state.snapshot, bot)
        if (pinned) {
          sawPinnedBot = true
        } else if (sawPinnedBot && !insertedBotDivider) {
          html += renderPinnedDividerHtml(true)
          insertedBotDivider = true
        }
        const sel = bot.id === state.selectedBotId && bot.host === state.selectedBotHost ? 'selected' : ''
        const paused = bot.status === 'paused' ? 'paused-card' : ''
        const pinnedCls = pinned ? ' pinned' : ''
        const titleAttr = escapeHtml(botOpenHint(bot) || `${bot.name}${bot.specialty ? '：' + bot.specialty : ''}`)
        html += `<div class="bot-card ${sel} ${paused}${pinnedCls}" data-open-bot="${escapeHtml(bot.id)}" data-target-type="bot" data-bot-host="${escapeHtml(bot.host)}" title="${titleAttr}">`
        html += '<div class="card-tools">'
        if (pinned) {
          html += renderPinMarkHtml('已置顶 Bot', 'card-pin-mark')
        }
        if (bot.isRemote) {
          html += `<span class="remote-tag" title="远端节点：${escapeHtml(bot.hostLabel)}">${escapeHtml(bot.hostShort || shortHostBadge(bot.hostLabel))}</span>`
        }
        if (bot.chatsCount > 1) {
          html += `<button type="button" class="chat-count-btn" data-chats-bot="${escapeHtml(bot.id)}" title="展开 ${bot.chatsCount} 个会话">${bot.chatsCount}▾</button>`
        }
        html += '</div>'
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
      let sawPinnedBot = false
      let insertedBotDivider = false
      for (const bot of section.bots) {
        const pinned = isBotPinned(state.snapshot, bot)
        if (pinned) {
          sawPinnedBot = true
        } else if (sawPinnedBot && !insertedBotDivider) {
          html += renderPinnedDividerHtml(false)
          insertedBotDivider = true
        }
        html += renderBotRowHtml(bot, state, section.id)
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
  const titles = hostTitles(hosts || [])
  const options = [`<option value="all"${activeHost === 'all' ? ' selected' : ''}>全部节点</option>`]
  for (const h of hosts || []) {
    const selected = activeHost === h.id ? ' selected' : ''
    options.push(
      `<option value="${escapeHtml(h.id)}"${selected}>${escapeHtml(titles.get(h.id))} (${h.count})${h.unreachable ? ' · 离线' : ''}${catalogText[h.catalogStatus] ? ' · ' + catalogText[h.catalogStatus] : ''}${h.workspaceStatus === 'unavailable' ? ' · 工作区待同步' : ''}</option>`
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
  let html = renderHostNamesHtml(snapshot)

  const titles = hostTitles(snapshot?.hosts || [])
  for (const host of snapshot?.hosts || []) {
    if (!catalogText[host.catalogStatus] || host.catalogStatus === 'ready') continue
    html += `<div class="manager-hint">${escapeHtml(titles.get(host.id))} · 群目录${catalogText[host.catalogStatus]}</div>`
  }
  if (dbGroups.length > 0) {
    html += `<div class="manager-section-label">Orca 已有群组（自动同步）</div>`
    html += '<div class="manager-hint">打开群工作区后，在 Orca「群组设置」中添加 Bot，再点刷新核对成员。</div>'
    for (const g of dbGroups) {
      const names = (g.bots || []).map(b => `${b.name}（${b.hostShort}）`).join('、') || '暂无成员'
      const action = canOpenRoom(g)
        ? `<button type="button" class="enter-chat-tag" data-open-group="${escapeHtml(g.id)}" data-target-type="group" aria-label="打开${escapeHtml(g.hostLabel)}的「${escapeHtml(g.name)}」群工作区">群工作区 ↗</button>`
        : `<button type="button" class="manager-source-tag" data-room-hint="${escapeHtml(roomHint(g))}">左侧栏打开</button>`
      html += `<div class="manager-readonly-card">`
      html += `<div class="manager-readonly-head"><span>${escapeHtml(g.icon || '👥')} ${escapeHtml(g.name)} ${groupNode(g)}</span>${action}</div>`
      html += `<div class="manager-readonly-members">成员（${g.bots.length}）：${escapeHtml(names)}${g.unresolvedMembers ? ` · ${g.unresolvedMembers} 位待确认` : ''}</div>`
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
      const key = scoped
      const assigned = group.botIds.includes(key) || (!collision && group.botIds.includes(bot.id))
      const label = `${bot.name} · ${bot.hostShort || bot.hostLabel || bot.host}`
      const chipAvatar = renderAvatarInnerHtml(bot, snapshot, avatarCache, true)
      html += `<button type="button" class="member-chip ${assigned ? 'assigned' : ''}" title="${escapeHtml(bot.hostLabel || bot.host)}" data-mgr-toggle-bot="${escapeHtml(key)}" aria-pressed="${assigned}">${chipAvatar}${escapeHtml(label)}</button>`
    }
    html += `</div>`
    html += `</div>`
  }
  return html
}
