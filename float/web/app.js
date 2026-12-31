// WKWebView UI controller for Bot 指挥台 v1.3 常驻小窗.
import {
  acceptAvatarAssets,
  activityLine,
  beginOpen,
  botKey,
  botStatusLabel,
  botStatusTone,
  botSubtitle,
  buildOpenBotRequest,
  buildOpenGroupRequest,
  buildOpenNeedRequest,
  computeMiniWindowHeight,
  createInitialState,
  cycleThemePref,
  displayWorkspaceId,
  finishOpen,
  normalizeWorkspaceId,
  escapeHtml,
  getAllBots,
  getGroups,
  getMiniItems,
  getNodeSummary,
  getOtherBots,
  getPinnedTargets,
  initialSearchIndex,
  isBotActive,
  isBotPinned,
  isGroupActive,
  isGroupCollapsed,
  isGroupPinned,
  membershipPending,
  overview,
  pinnedBotIndex,
  pinnedGroupIndex,
  resolveAvatarUrl,
  resolveEffectiveTheme,
  searchTargets,
  sortBotsForDisplay,
  themePrefLabel,
  updateWorkspaceFocus,
  wingCommand,
  wingState,
  windowState
} from './core.mjs'
import { ageText, deskTabs, findNeed, markSeen, moveHit, needsOf, needsQueue, needsTitle, needTarget, peekButton, renderNeed, renderNeeds,
  renderPeek, sectionTitle, siteChips, staleNote, unseenKeys } from './desk.mjs'
import { botTone, describeBot, describeGroup, keyCode, keyIndex, keyLabel, mostUrgent, placeKey, readoutHtml, WALL_NAME_MAX,
  wallView } from './wall.mjs'

const ICONS = {
  pull: 'M7 7h.2m4.8 0h.2M7 12h.2m4.8 0h.2M7 17h.2m4.8 0h.2',
  pin: 'M14 3l7 7M13 4 6 9l-2-1-1 2 10 10 2-1-1-3 6-7M8.5 15.5 3 21',
  arrowUp: 'M12 19V5M5 12l7-7 7 7',
  pencil: 'M4 20h4L19 9l-4-4L4 16zM13 7l4 4',
  copy: 'M9 9h10v10H9zM5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1',
  external: 'M14 5h5v5M10 14 19 5M19 14v5H5V5h5',
  collapse: 'M4 4h4v16H4zM20 12h-8m4-4-4 4 4 4',
  sidebar: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM9 4v16M6 8v8',
  detach: 'M10 6V4h10v10h-2M4 9h11v11H4z',
  tasks: 'M3 6l2 2 4-5m3 3h9M3 16l2 2 4-5m3 3h9',
  expand: 'M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5',
  search: 'M20 20l-5-5M17 10a7 7 0 1 0-14 0 7 7 0 1 0 14 0',
  group: 'M3 19v-1a5 5 0 0 1 5-5h2a5 5 0 0 1 5 5v1M12.5 7.5a3.5 3.5 0 1 0-7 0 3.5 3.5 0 1 0 7 0M16 5a3 3 0 0 1 0 6m2 3a4 4 0 0 1 3 4v1',
  right: 'M9 6l6 6-6 6',
  down: 'M6 9l6 6 6-6',
  moon: 'M20 14A9 9 0 0 1 10 3a9 9 0 1 0 10 11Z',
  sun: 'M17 12a5 5 0 1 0-10 0 5 5 0 1 0 10 0M12 1v2M12 21v2M1 12h2M21 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  autoTheme: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM12 3v18',
  refresh: 'M3 12a9 9 0 1 1 2.2 6M3 5v7h7',
  cross: 'M6 6l12 12M18 6L6 18',
  lcd: 'M3 4h18v13H3zM9 21h6m-3-4v4',
  warn: 'M12 9v4m0 4h.01M10.3 3.8 2.6 17.2A2 2 0 0 0 4.3 20h15.4a2 2 0 0 0 1.7-2.8L13.7 3.8a2 2 0 0 0-3.4 0Z'
}

function ic(name, cls = '', fill = false) {
  const strokeWidth = name === 'pull' ? 2.8 : 1.75
  return `<svg aria-hidden="true" class="ic ${cls}" viewBox="0 0 24 24" fill="${fill ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round"><path d="${ICONS[name]}"/></svg>`
}

function loadCollapsedGroups() {
  try {
    const raw = localStorage.getItem('bccFloat.collapsedGroups')
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function saveCollapsedGroups(map) {
  try {
    localStorage.setItem('bccFloat.collapsedGroups', JSON.stringify(map))
  } catch {
    // Ignore storage quota issues.
  }
}

const state = createInitialState({
  collapsedGroups: loadCollapsedGroups()
})

let refreshing = false
let toastTimer = null
let lastMiniHeight = 0
let savedPaneScroll = 0
let dragOrigin = null
let pinRequestSeq = 0
let contextMenuState = null

const elApp = document.getElementById('app')
const elToast = document.getElementById('toast')

function postNative(type, payload = {}) {
  try {
    window.webkit?.messageHandlers?.bcc?.postMessage({ type, ...payload })
  } catch {
    // Running outside WKWebView.
  }
}

function showToast(message, isError = false, duration = isError ? 3400 : 2200) {
  if (!elToast || !message) return
  elToast.textContent = message
  elToast.classList.toggle('error', Boolean(isError))
  elToast.classList.add('show')
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    elToast.classList.remove('show')
  }, duration)
}

function applyTheme() {
  const eff = resolveEffectiveTheme(state.themePref, state.systemTheme)
  document.documentElement.dataset.theme = eff
}

function noticeHtml() {
  if (!state.inlineNotice) return ''
  return `<div class="notice-banner ${state.inlineNotice.isError ? 'bad' : 'warn'}">
    ${ic('warn', 'sm')}
    <span class="grow">${escapeHtml(state.inlineNotice.message)}</span>
    <button type="button" class="opt" style="width:20px;height:20px" data-action="dismiss-notice" aria-label="关闭提示">${ic('cross', 'xs')}</button>
  </div>`
}

function syncNotice() {
  const slot = document.getElementById('openNotice')
  if (slot && (slot.firstChild || state.inlineNotice)) slot.innerHTML = noticeHtml()
}

import { canOpenRoom, catalogNotices, catalogText, findRoom, hostTitles, roomHint, roomKey } from './membership.mjs'

function renderPinMark(title = '已置顶') {
  return `<span class="pin-mark" title="${escapeHtml(title)}" aria-label="${escapeHtml(title)}">${ic('pin', 'xs')}</span>`
}

function renderPinnedDivider() {
  return `<div class="pinned-divider" aria-hidden="true"><span>以上已置顶</span></div>`
}

function renderListWithPinnedDivider(items, isPinnedFn, renderItemFn) {
  let html = ''
  let sawPinned = false
  let insertedDivider = false
  for (const item of items) {
    const pinned = isPinnedFn(item)
    if (pinned) {
      sawPinned = true
    } else if (sawPinned && !insertedDivider) {
      html += renderPinnedDivider()
      insertedDivider = true
    }
    html += renderItemFn(item)
  }
  return html
}

function closeContextMenu() {
  if (!contextMenuState) return
  contextMenuState = null
  const existing = document.getElementById('bccContextMenu')
  if (existing) existing.remove()
}

function copyBotMention(bot) {
  if (!bot?.name) return
  const text = `@${bot.name} `
  postNative('copyText', { text })
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    void navigator.clipboard.writeText(text).catch(() => {})
  }
  showToast(`已复制 @${bot.name}`)
}

function requestPinnedUpdate(kind, key, action, label, extra = {}) {
  if (!key) return
  pinRequestSeq += 1
  postNative('updatePinned', {
    payload: { kind, key, action, ...extra },
    pinRequestSeq
  })
  const wall = kind === 'bot'
  if (action === 'pin') showToast(wall ? `「${label}」已放上常用墙` : `已置顶「${label}」`)
  else if (action === 'unpin') showToast(wall ? `「${label}」已移出常用墙` : `已取消置顶「${label}」`)
  else if (action === 'moveTop') showToast(`已将「${label}」移到置顶最前`)
}

function buildGroupContextItems(group) {
  const pinnedList = getPinnedTargets(state.snapshot).groups
  const pinIdx = pinnedGroupIndex(state.snapshot, group)
  const pinned = pinIdx >= 0
  const collapsed = isGroupCollapsed(state, group.id)
  const items = [
    {
      id: pinned ? 'unpin' : 'pin',
      label: pinned ? '取消置顶' : '置顶群组',
      icon: 'pin',
      primary: true
    }
  ]
  if (pinned && pinnedList.length >= 2 && pinIdx > 0) {
    items.push({ id: 'moveTop', label: '移到置顶最前', icon: 'arrowUp' })
  }
  items.push({ sep: true })
  if (canOpenRoom(group)) {
    items.push({ id: 'openGroup', label: '打开群工作区', icon: 'external' })
  }
  items.push({ id: 'toggleCollapse', label: state.tab === 'home' ? '查看成员' : collapsed ? '展开成员' : '收起成员', icon: collapsed ? 'down' : 'right' })
  return items
}

function buildBotContextItems(bot) {
  const pinnedList = getPinnedTargets(state.snapshot).bots
  const pinIdx = pinnedBotIndex(state.snapshot, bot)
  const pinned = pinIdx >= 0
  const items = [
    {
      id: pinned ? 'unpin' : 'pin',
      label: pinned ? '移出常用墙' : '放上常用墙',
      icon: 'pin',
      primary: true
    }
  ]
  if (pinned && pinnedList.length >= 2 && pinIdx > 0) {
    items.push({ id: 'moveTop', label: '移到最前', icon: 'arrowUp' })
  }
  if (pinned) items.push({ id: 'rename', label: '改短名字', icon: 'pencil' })
  items.push({ sep: true })
  items.push({ id: 'openBot', label: '打开主会话', icon: 'external' })
  items.push({ id: 'copyMention', label: '复制 @Bot名', icon: 'copy' })
  return items
}

function openContextMenu(kind, target, clientX, clientY) {
  closeContextMenu()
  const items = kind === 'group' ? buildGroupContextItems(target) : buildBotContextItems(target)
  contextMenuState = { kind, target }

  const menu = document.createElement('div')
  menu.id = 'bccContextMenu'
  menu.className = 'ctx-menu'
  menu.setAttribute('role', 'menu')
  menu.innerHTML = items.map((item) => {
    if (item.sep) return '<div class="ctx-sep" role="separator"></div>'
    return `<button type="button" class="ctx-item ${item.primary ? 'primary' : ''}" role="menuitem" data-ctx-action="${escapeHtml(item.id)}">
      ${ic(item.icon, 'xs')}
      <span>${escapeHtml(item.label)}</span>
    </button>`
  }).join('')

  document.body.appendChild(menu)
  const rect = menu.getBoundingClientRect()
  const pad = 6
  const left = Math.max(pad, Math.min(clientX, window.innerWidth - rect.width - pad))
  const top = Math.max(pad, Math.min(clientY, window.innerHeight - rect.height - pad))
  menu.style.left = `${left}px`
  menu.style.top = `${top}px`

  menu.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-ctx-action]')
    if (!btn || !contextMenuState) return
    ev.stopPropagation()
    const action = btn.getAttribute('data-ctx-action')
    const { kind: k, target: t } = contextMenuState
    closeContextMenu()

    if (k === 'group') {
      const gKey = roomKey(t)
      if (action === 'pin' || action === 'unpin' || action === 'moveTop') {
        requestPinnedUpdate('group', gKey, action, t.name)
      } else if (action === 'openGroup') {
        triggerOpenGroup(t)
      } else if (action === 'toggleCollapse') {
        if (state.tab === 'home') showMembers(t.id)
        else {
          state.collapsedGroups[t.id] = !isGroupCollapsed(state, t.id)
          saveCollapsedGroups(state.collapsedGroups)
          render(true)
        }
      }
    } else if (k === 'bot') {
      const bKey = botKey(t)
      if (action === 'pin' || action === 'unpin' || action === 'moveTop') {
        requestPinnedUpdate('bot', bKey, action, t.name)
      } else if (action === 'openBot') {
        triggerOpenBot(t)
      } else if (action === 'rename') {
        state.tab = 'home'
        setWallMode('tidy')
        editWallName(bKey)
      } else if (action === 'copyMention') {
        copyBotMention(t)
      }
    }
  })
}

function targetAttributes(item, busy) {
  return `data-workspace-id="${escapeHtml(normalizeWorkspaceId(item.ambiguousWorkspace ? '' : item.folderWorkspaceId))}" aria-busy="${busy}"`
}

// Keep every avatar node (including duplicate waiting/group rows) mounted
// while a click, an HTTP reply or a workspace SSE event changes focus.
function syncOpenIndicators() {
  const selected = normalizeWorkspaceId(displayWorkspaceId(state))
  for (const button of elApp.querySelectorAll('[data-open-bot], [data-open-group]')) {
    const { openBot, openGroup, workspaceId } = button.dataset
    const key = openBot ? `bot::${openBot}` : `group::${openGroup}`
    const busy = state.busyTargetKey === key
    const active = !!selected && selected === workspaceId
    const row = openGroup ? button.closest('.grp') || button : button
    if (row.classList.contains('active') === active && row.classList.contains('busy') === busy) continue
    row.classList.toggle('active', active)
    row.classList.toggle('busy', busy)
    button.setAttribute('aria-busy', String(busy))
    const label = button.querySelector('[data-status-label]')
    if (label) label.textContent = busy ? '切入中…' : label.dataset.statusLabel
    const cta = button.querySelector('.grp-cta')
    if (cta && !row.classList.contains('custom')) cta.textContent = busy ? '切入中…' : active ? '当前工作区' : '群工作区 ↗'
  }
}

function renderBotAvatar(bot, showDot = false) {
  const url = resolveAvatarUrl(bot, state.snapshot, state.avatarCache)
  const bg = bot.avatarColor || bot.accentColor || 'var(--glass)'
  const inner = url
    ? `<img src="${escapeHtml(url)}" alt="${escapeHtml(bot.name)}" />`
    : `<span>${escapeHtml(bot.emoji || '🤖')}</span>`
  const tone = botStatusTone(bot)
  const dotHtml = showDot ? `<i class="online ${tone}"></i>` : ''
  const remotePip = showDot && bot.isRemote ? `<i class="remote-pip" title="远端 · ${escapeHtml(bot.hostLabel || bot.host)}">R</i>` : ''
  return `<span class="face"><span class="av-wrap" style="background:${escapeHtml(bg)}">${inner}</span>${dotHtml}${remotePip}</span>`
}

function deriveGroupMiniTag(name) {
  const trimmed = String(name || '').trim()
  if (!trimmed) return '群'
  const ascii = trimmed.match(/^[A-Za-z0-9]+/)
  if (ascii) return ascii[0].slice(0, 2).toUpperCase()
  return trimmed.slice(0, 1)
}

function renderGroupAvatar(miniTag = '') {
  return `<span class="face team">${ic('group')}${miniTag ? `<i class="group-tag-pip">${escapeHtml(miniTag)}</i>` : ''}</span>`
}

function renderBotRow(bot, options = {}) {
  const key = botKey(bot)
  // The same Bot can be on screen more than once. Preview only the row asked for.
  const peekKey = `${options.scope || 'list'}|${key}`
  const peeking = state.peekKey === peekKey
  const active = isBotActive(bot, displayWorkspaceId(state))
  const busy = state.busyTargetKey === `bot::${key}`
  const pinned = isBotPinned(state.snapshot, bot)
  const tone = botStatusTone(bot)
  const label = botStatusLabel(bot)
  const sub = botSubtitle(bot, options)
  const cardCls = options.waitingCard ? 'waiting-card' : ''
  const remoteBadge = bot.isRemote
    ? `<span class="remote-tag" title="${escapeHtml(bot.hostLabel || bot.host)}">${escapeHtml(bot.hostShort || bot.hostLabel || bot.host)}</span>`
    : ''
  const subText = options.showWaitingContext ? escapeHtml(activityLine(bot)) : ''

  return `<div class="dk-row"><button type="button" class="item ${cardCls} ${pinned ? 'pinned-item' : ''} ${active ? 'active' : ''} ${busy ? 'busy' : ''}" data-open-bot="${escapeHtml(key)}" ${targetAttributes(bot, busy)} title="${escapeHtml(bot.name)}${pinned ? ' · 已置顶' : ''}${bot.isRemote ? ` · 远端 ${escapeHtml(bot.hostLabel || bot.host)}` : ' · 本机'} · ${escapeHtml(label)}">
    ${renderBotAvatar(bot, false)}
    <span class="item-body">
      <span class="line" style="gap:5px">
        <span class="item-name trim">${escapeHtml(bot.name)}</span>
        ${pinned ? renderPinMark('已置顶 Bot') : ''}
        ${bot.unread ? '<i class="unread-pill" title="有未读更新"></i>' : ''}
      </span>
      ${(remoteBadge || subText) ? `<span class="item-sub trim">${remoteBadge}${subText ? `<span class="trim">${subText}</span>` : ''}</span>` : (sub && !bot.isRemote ? `<span class="item-sub trim">${escapeHtml(sub)}</span>` : '')}
    </span>
    <span class="item-status ${tone}">
      <i class="dot"></i>
      <span data-status-label="${escapeHtml(label)}">${escapeHtml(busy ? '切入中…' : label)}</span>
    </span>
  </button>${peekButton(peekKey, peeking, bot.name)}</div>${peeking ? renderPeek(bot, { needs: needsOf(state.snapshot, bot) }) : ''}`
}

function renderNeedCard(need, compact = false) {
  const bot = getAllBots(state.snapshot).find(b => b.id === need.botId && b.host === need.host)
  return renderNeed(need, { compact, face: bot ? renderBotAvatar(bot) : '',
    hostShort: need.host === 'local' ? '' : bot?.hostShort || '' })
}

function renderGroupBlock(group) {
  const collapsed = isGroupCollapsed(state, group.id)
  const active = isGroupActive(group, displayWorkspaceId(state))
  const busy = state.busyTargetKey === `group::${group.id}`
  const pinned = isGroupPinned(state.snapshot, group)
  const peekKey = `group|${group.id}`
  const peeking = state.peekKey === peekKey
  const isCustom = group.source === 'custom'
  const members = Array.isArray(group.bots) ? group.bots : []
  const workingCount = members.filter((b) => b.status === 'working').length
  const waitingCount = members.filter((b) => b.status === 'waiting').length
  const available = canOpenRoom(group)
  const metaParts = []
  if (group.unresolvedMembers) metaParts.push(`${group.unresolvedMembers} 位待确认`)
  if (!available && !isCustom) metaParts.push(catalogText[group.catalogStatus] === '已同步' ? '工作区待确认' : catalogText[group.catalogStatus] || '等待同步')
  if (waitingCount > 0) metaParts.push(`${waitingCount} 待确认`)
  if (workingCount > 0) metaParts.push(`${workingCount} 工作中`)
  const ctaText = busy ? '切入中…' : isCustom ? '分组' : !available ? '左侧栏打开' : active ? '当前工作区' : '群工作区 ↗'
  const docked = state.mode === 'dock-left'
  const membersAndHost = `<span class="grp-count">${members.length}</span>${isCustom ? '' :
    `<span class="grp-host" title="${escapeHtml(group.hostLabel)}">${escapeHtml(group.hostShort)}</span>`}`
  const meta = metaParts.length ? `<span class="grp-meta trim" title="${escapeHtml(metaParts.join(' · '))}">${escapeHtml(metaParts.join(' · '))}</span>` : ''
  const cta = `<span class="grp-cta">${escapeHtml(ctaText)}</span>`

  return `<div class="grp-wrap" data-group-id="${escapeHtml(group.id)}">
    <div class="grp dk-row ${pinned ? 'pinned-item' : ''} ${active ? 'active' : ''} ${busy ? 'busy' : ''} ${isCustom ? 'custom' : ''}">
      <button type="button" class="grp-fold" data-toggle-group="${escapeHtml(group.id)}" aria-expanded="${!collapsed}" aria-label="${collapsed ? '展开群成员' : '折叠群成员'}" title="${collapsed ? '展开成员列表' : '收起成员列表'}">
        ${ic(collapsed ? 'right' : 'down', 'sm')}
      </button>
      <button type="button" class="grp-main" ${available ? `data-open-group="${escapeHtml(group.id)}"` :
        isCustom ? `data-toggle-group="${escapeHtml(group.id)}"` : `data-room-hint="${escapeHtml(roomHint(group))}"`}
        ${targetAttributes(group, busy)} title="${escapeHtml(isCustom ? '自定义分组' : available ?
          `打开「${group.hostLabel}」的「${group.name}」群工作区` : roomHint(group))}">
        ${renderGroupAvatar()}
        <span class="item-body">
          <span class="line" style="gap:0">
            <span class="grp-name trim">${escapeHtml(group.name)}</span>
            ${pinned ? renderPinMark('已置顶群组') : ''}
            ${docked ? '' : membersAndHost}
          </span>
          ${docked ? `<span class="dock-group-detail">${membersAndHost}${meta}${cta}</span>` : meta}
        </span>
        ${docked ? '' : cta}
      </button>
      ${peekButton(peekKey, peeking, group.name)}
    </div>
    ${peeking ? renderPeek(group, { kind: 'group' }) : ''}
    ${!collapsed && members.length > 0 ? `<div class="memberbox">${renderListWithPinnedDivider(members, (m) => isBotPinned(state.snapshot, m), (m) => renderBotRow(m, { scope: group.id, showWaitingContext: m.status === 'waiting' }))}</div>` : ''}
  </div>`
}

function renderNodesPopover(summary) {
  if (!state.nodesPopoverOpen) return ''
  const titles = hostTitles([...summary.onlineHosts, ...summary.offlineHosts])
  const rows = [
    ...summary.onlineHosts.map((h) => ({
      label: h.isRemote ? `${titles.get(h.id)}（远端）` : `${titles.get(h.id)}（本机）`,
      sub: `${h.count} 个 Bot${h.catalogStatus ? ' · 群目录' + catalogText[h.catalogStatus] : ''}${h.workspaceStatus === 'unavailable' ? ' · 工作区待同步' : ''}`,
      badge: '在线',
      tone: 'ok'
    })),
    ...summary.offlineHosts.map((h) => ({
      label: `${titles.get(h.id)}（远端）`,
      sub: '当前不可达 · 暂停跳转',
      badge: '离线',
      tone: 'warn'
    }))
  ]

  return `<div class="nodes-popover" id="nodesPopover">
    <div class="between">
      <strong style="font-size:12px">节点状态</strong>
      <button type="button" class="opt" data-action="close-nodes" aria-label="关闭节点状态">${ic('cross', 'xs')}</button>
    </div>
    ${rows.length > 0
      ? rows.map((r) => `<div class="node-row">
          <span class="grow">
            <span class="trim" style="font-weight:560">${escapeHtml(r.label)}</span>
            <span class="sub trim">${escapeHtml(r.sub)}</span>
          </span>
          <span class="pip ${r.tone}">${escapeHtml(r.badge)}</span>
        </div>`).join('')
      : '<div class="empty-hint">暂无节点信息</div>'}
  </div>`
}

function renderSearchRows() {
  const matches = searchTargets(state.snapshot, state.searchQuery)
  if (state.searchIndex >= matches.length) state.searchIndex = matches.length - 1

  return matches.length === 0
    ? `<div class="search-empty">没有找到匹配项<br><span class="sub">试试输入 Bot 名称、群组名或节点名</span></div>`
    : matches.map((m, idx) => {
        const selected = idx === state.searchIndex
        const avatar = m.kind === 'group' ? renderGroupAvatar() : renderBotAvatar(m.bot, false)
        return `<button type="button" class="search-row ${selected ? 'selected' : ''} ${m.pinned ? 'pinned-item' : ''}" data-search-pick="${idx}">
          ${avatar}
          <span class="item-body">
            <span class="line" style="gap:4px">
              <span class="item-name trim">${escapeHtml(m.title)}</span>
              ${m.pinned ? renderPinMark('已置顶') : ''}
            </span>
            <span class="item-sub ${m.bot?.groupNames?.length > 1 ? 'memberships' : 'trim'}" title="${escapeHtml(m.subtitle)}">${escapeHtml(m.subtitle)}</span>
          </span>
          <span class="item-status ${m.tone}">
            ${m.kind === 'bot' ? '<i class="dot"></i>' : ''}
            <span>${escapeHtml(m.badge)}</span>
          </span>
        </button>`
      }).join('')
}

function searchHint() {
  return state.searchQuery.trim() && state.searchIndex < 0 && searchTargets(state.snapshot, state.searchQuery).length > 1
    ? '有多个匹配，先用 ↑↓ 选中' : '↑↓ 选择 · ⏎ 直达'
}

function renderSearchOverlay() {
  if (!state.searchOpen) return ''
  return `<div class="search-overlay" id="searchBackdrop">
    <div class="search-dialog" role="dialog" aria-label="快速查找 Bot 与群聊">
      <div class="search-head">
        <div class="between">
          <strong style="font-size:12.5px">快速查找</strong>
          <button type="button" class="opt" data-action="close-search" aria-label="关闭快搜">${ic('cross', 'sm')}</button>
        </div>
        <div class="search-box">
          ${ic('search', 'sm')}
          <input id="quickSearchInput" type="search" autocomplete="off" value="${escapeHtml(state.searchQuery)}" placeholder="名称、群组、节点或拼音首字母…" />
        </div>
        <div class="search-hints">
          <span id="searchHint">${searchHint()}</span>
          <span>Esc 关闭</span>
        </div>
      </div>
      <div class="search-results" id="searchResults">${renderSearchRows()}</div>
    </div>
  </div>`
}

function closeWindowButton(style) {
  return `<button type="button" class="${style} close-window" data-action="close-window" aria-label="关闭小窗" title="关闭小窗" aria-keyshortcuts="Meta+W">
    ${ic('cross')}
  </button>`
}

function renderWingTools() {
  const nativeTip = state.showPermissionGuide ? '暂时让出位置，查看原生栏' : '展开或收起 Orca 原生左侧栏'
  return `<nav class="wing-tools" aria-label="Orca 快捷操作">
    <button type="button" data-action="native-sidebar" aria-label="原生栏" title="${nativeTip}">${ic('sidebar', 'sm')}原生栏</button>
    <button type="button" data-action="orca-tasks" aria-label="项目任务" title="打开 Orca 项目任务（需添加 Git 项目）">${ic('tasks', 'sm')}项目任务</button>
    <button type="button" data-action="orca-search" aria-label="Orca 搜索" title="切换 Orca 搜索栏">${ic('search', 'sm')}搜索</button>
  </nav>${state.showPermissionGuide ? `<section class="wing-guide${state.permissionAttempted ? ' attempted' : ''}">
    <span title="也可手动向右拖动 Orca 左边缘，给指挥台留出空间">开启自动让位<span>即可 0 遮挡并排</span></span>
    <button type="button" data-action="enable-wing" title="开启自动让位，前往辅助功能设置">开启权限</button>
    ${state.permissionAttempted ? '<button type="button" data-action="restart-wing" title="立即重检，仍未生效时重新打开当前小窗">已开启？重检并重启小窗</button>' : ''}
  </section>` : state.showLayoutRetry ? `<section class="wing-guide">
    <span>请退出全屏或留足窗口宽度</span>
    <button type="button" data-action="retry-wing" title="重新检测窗口并尝试并排">立即并排</button>
  </section>` : ''}`
}

// Hosts with Bots, for the filter. A client-only computer has nothing to filter.
function sites() {
  const badges = new Map(getAllBots(state.snapshot).map(b => [b.host, b.hostShort]))
  return (state.snapshot?.hosts || []).filter(h => h.count > 0).map(h => ({ id: h.id, label: badges.get(h.id) || h.label }))
}

function renderSites() {
  const list = sites()
  if (state.site !== 'all' && !list.some(h => h.id === state.site)) state.site = 'all'
  return siteChips(list, state.site)
}

const onSite = (item) => state.site === 'all' || (item.host || 'local') === state.site

// ---- The wall -------------------------------------------------------------

function renderTile(slot, index, view) {
  const { key, bot } = slot
  const tidy = state.wallMode === 'tidy'
  const needs = view.asked.bots.get(key) || []
  const tone = botTone(bot, needs)
  const name = view.names.get(key) || state.snapshot.pinnedTargets?.names?.[key] || '离线'
  const busy = state.busyTargetKey === `bot::${key}`
  const active = Boolean(bot) && isBotActive(bot, displayWorkspaceId(state))
  const count = needs.length + (bot?.status === 'waiting' ? 1 : 0)
  const code = state.wallMode === 'keys' ? keyCode(index, view.columns) : ''
  const pip = bot?.isRemote ? String(bot.hostShort || bot.hostLabel || bot.host).replace(/^[^\p{L}\p{N}]+/u, '').slice(0, 1).toUpperCase() : ''
  const face = `<span class="wl-av">${tone === 'working' ? '<span class="wl-ring"><i></i></span>' : ''}${
    bot ? renderBotAvatar(bot) : '<span class="face"><span class="av-wrap">?</span></span>'}${
    count ? `<i class="wl-n">${count > 9 ? '9+' : count}</i>` : tone === 'unread' ? '<i class="wl-u"></i>' : ''}${
    pip ? `<i class="wl-h">${escapeHtml(pip)}</i>` : ''}${code ? `<kbd>${keyLabel(code)}</kbd>` : ''}${
    tidy ? `<button type="button" class="wl-rm" data-wall-remove="${escapeHtml(key)}" aria-label="把${escapeHtml(bot?.name || name)}移出常用墙">−</button>` : ''}</span>
    <span class="wl-nm">${escapeHtml(name)}</span>`
  const cls = `wl-tile ${tone}${active ? ' active' : ''}${busy ? ' busy' : ''}${state.wallEdit?.key === key ? ' editing' : ''}`
  const point = `data-point="bot::${escapeHtml(key)}"`
  if (tidy) return `<div class="${cls}" ${point} data-wall-key="${escapeHtml(key)}" tabindex="0" role="button" aria-label="${escapeHtml(bot?.name || name)}，按住拖动换位，点一下改短名字">${face}</div>`
  if (!bot) return `<div class="${cls}" ${point}>${face}</div>`
  return `<button type="button" class="${cls}" ${point} data-open-bot="${escapeHtml(key)}" ${targetAttributes(bot, busy)} aria-label="${escapeHtml(`${bot.name}，${describeBot(bot, needs, { current: active }).state}`)}">${face}</button>`
}

function renderGroupTile(group, asked) {
  const needs = asked.groups.get(group.id) || []
  const busy = state.busyTargetKey === `group::${group.id}`
  const active = isGroupActive(group, displayWorkspaceId(state))
  const custom = group.source === 'custom'
  const members = group.bots || []
  const about = describeGroup(group, needs)
  // Only the room itself, never one of its members.
  const target = canOpenRoom(group) ? `data-open-group="${escapeHtml(group.id)}"` : custom ? `data-show-members="${escapeHtml(group.id)}"`
    : `data-room-hint="${escapeHtml(roomHint(group))}"`
  return `<button type="button" class="wl-g ${about.tone}${active ? ' active' : ''}${busy ? ' busy' : ''}${canOpenRoom(group) || custom ? '' : ' off'}" data-group-id="${escapeHtml(group.id)}" data-point="group::${escapeHtml(group.id)}" ${target} ${targetAttributes(group, busy)} aria-label="${escapeHtml(`${custom ? '分组' : '群聊'}「${group.name}」，${about.state}`)}">
    <span class="wl-stk">${members.length ? members.slice(0, 2).map(b => renderBotAvatar(b)).join('') : renderGroupAvatar()}${needs.length ? `<i class="wl-n">${needs.length}</i>` : ''}</span>
    <span class="wl-gn">${escapeHtml(group.name)}</span>
  </button>`
}

function renderRecentRow(bot, view) {
  const key = botKey(bot)
  const needs = view.asked.bots.get(key) || []
  const busy = state.busyTargetKey === `bot::${key}`
  const about = describeBot(bot, needs, { current: isBotActive(bot, displayWorkspaceId(state)) })
  const body = `${renderBotAvatar(bot)}<span class="wl-t trim">${escapeHtml(bot.name)}</span>${
    bot.isRemote ? `<i class="dk-host">${escapeHtml(bot.hostShort || bot.hostLabel || bot.host)}</i>` : ''}`
  if (state.wallMode === 'tidy') {
    return `<div class="wl-row ${about.tone}" data-point="bot::${escapeHtml(key)}">${body}<button type="button" class="wl-add" data-wall-add="${escapeHtml(key)}" aria-label="把${escapeHtml(bot.name)}放上常用墙">＋</button></div>`
  }
  return `<button type="button" class="wl-row ${about.tone}${isBotActive(bot, displayWorkspaceId(state)) ? ' active' : ''}${busy ? ' busy' : ''}" data-point="bot::${escapeHtml(key)}" data-open-bot="${escapeHtml(key)}" ${targetAttributes(bot, busy)}>${body}<span class="wl-ago" data-status-label="${escapeHtml(about.state)}">${escapeHtml(busy ? '切入中…' : about.state)}</span></button>`
}

function renderReadout() {
  if (state.wallEdit) {
    const bot = findBotByKey(state.wallEdit.key)
    return `<form class="wl-ro edit" id="wallEditor"><b>${escapeHtml(bot?.name || '离线的 Bot')}</b><button type="submit">保存</button>
      <input id="wallName" type="text" autocomplete="off" spellcheck="false" maxlength="${WALL_NAME_MAX}" value="${escapeHtml(state.wallEdit.draft)}" placeholder="短名字，留空就自动取" aria-label="墙上的短名字" /></form>`
  }
  const view = wallView(state.snapshot)
  const [kind, id] = state.wallPoint ? [state.wallPoint.slice(0, state.wallPoint.indexOf('::')), state.wallPoint.slice(state.wallPoint.indexOf('::') + 2)] : []
  if (kind === 'bot') {
    const bot = findBotByKey(id)
    if (bot || view.slots.some(s => s.key === id)) {
      return readoutHtml(describeBot(bot, view.asked.bots.get(id), { current: Boolean(bot) && isBotActive(bot, displayWorkspaceId(state)) }))
    }
  }
  const group = kind === 'group' && view.groups.find(g => g.id === id)
  if (group) return readoutHtml(describeGroup(group, view.asked.groups.get(id)))
  const next = mostUrgent(state.snapshot)
  if (next?.bot) return readoutHtml(describeBot(next.bot), { openBot: botKey(next.bot) })
  if (next?.need) {
    const { need } = next
    return readoutHtml({ tone: 'waiting', title: need.roomName ? `${need.botName} · ${need.roomName}` : need.botName,
      state: `等你 ${ageText(need.askedAt)}`, line: need.question || need.title }, { openNeed: need.key })
  }
  const working = getNodeSummary(state.snapshot).workingCount
  return readoutHtml({ tone: 'calm', title: '现在没有事等你', state: '', line: working ? `${working} 个 Bot 正在工作` : '指到谁，这里就显示谁' })
}

function syncReadout() {
  const slot = document.getElementById('wallReadout')
  if (slot && !state.wallEdit && state.snapshot) slot.innerHTML = renderReadout()
}

function pointAt(target) {
  const point = target?.closest?.('[data-point]')?.dataset.point || null
  if (point === state.wallPoint) return
  state.wallPoint = point
  markPointed()
  syncReadout()
}

// CSS :hover is silent in a window without the keyboard.
function markPointed() {
  for (const el of elApp.querySelectorAll('[data-point]')) el.classList.toggle('pointed', el.dataset.point === state.wallPoint)
}

function setWallMode(mode) {
  const keys = mode === 'keys'
  if (keys !== (state.wallMode === 'keys')) postNative('setKeysOpen', { open: keys })
  state.wallMode = mode
  state.wallEdit = null
  state.wallDrag = null
  render(true)
}

function openWallKeys() {
  closeContextMenu()
  if (state.searchOpen) closeSearch()
  state.tab = 'home'
  state.nodesPopoverOpen = false
  setWallMode('keys')
  document.getElementById('panesScroll')?.scrollTo(0, 0)
}

function editWallName(key) {
  state.wallEdit = { key, draft: state.snapshot?.pinnedTargets?.names?.[key] || '' }
  render(true)
}

function saveWallName() {
  const { key } = state.wallEdit
  const name = document.getElementById('wallName').value.trim()
  const pins = state.snapshot.pinnedTargets
  const { [key]: _old, ...rest } = pins.names || {}
  state.snapshot.pinnedTargets = { ...pins, names: name ? { ...rest, [key]: name } : rest }
  state.wallEdit = null
  requestPinnedUpdate('bot', key, 'rename', '', { name })
  render(true)
}

// Shown at once. The worker's snapshot confirms it, a failure reads it again.
function changeWall(action, key, before = null) {
  const pins = state.snapshot.pinnedTargets || { groups: [], bots: [] }
  const current = getPinnedTargets(state.snapshot).bots
  const bots = action === 'unpin' ? current.filter(k => k !== key) : placeKey(current, key, before)
  if (bots.join('\n') === current.join('\n')) return render(true)
  state.snapshot.pinnedTargets = { ...pins, bots }
  if (state.wallEdit?.key === key) state.wallEdit = null
  requestPinnedUpdate('bot', key, action, findBotByKey(key)?.name || '离线的 Bot', action === 'place' ? { before } : {})
  render(true)
}

function showMembers(groupId) {
  state.collapsedGroups[groupId] = false
  saveCollapsedGroups(state.collapsedGroups)
  state.tab = 'bots'
  render(true)
  const row = Array.from(elApp.querySelectorAll('.grp-wrap')).find(el => el.dataset.groupId === groupId)
  row?.scrollIntoView({ block: 'start' })
}

// Never pull the page away from under a drag or a half-typed Chinese word.
let heldRender = false
function renderUpdate() {
  heldRender = Boolean(state.wallDrag || (state.wallEdit && document.activeElement?.id === 'wallName'))
  if (!heldRender) render(true)
}

function renderHomeTab() {
  const view = wallView(state.snapshot)
  const { slots, groups, recent } = view
  const mode = state.wallMode
  const button = (id, label, tip) => `<button type="button" class="dk-act" data-wall-mode="${id}" title="${tip}">${label}</button>`
  const tools = mode ? button('', mode === 'tidy' ? '完成' : '退出', '回到平常的样子')
    : (slots.length ? button('keys', '按键', '用键盘左手区直接进（⌥⇧J）') : '') + button('tidy', '整理', '换位、改短名字、移出和添加')
  let html = `<section class="wall c${view.columns}${mode ? ' ' + mode : ''}" id="wall" data-count="${slots.length}">
    <div class="dk-title"><span>常用</span><span class="wl-tools">${mode === 'tidy' ? '拖动换位' : mode === 'keys' ? '按键盘直接进' : ''}${tools}</span></div>
    ${slots.length ? `<div class="wl-grid">${slots.map((slot, i) => renderTile(slot, i, view)).join('')}</div>`
      : `<div class="dk-hint">把常用的 Bot 放上来，一眼看全。${mode === 'tidy' ? '点下面的 ＋ 就行。' : '点「整理」开始。'}</div>`}
    <div class="wl-slot" id="wallReadout">${renderReadout()}</div>
    ${groups.length ? `<div class="dk-title"><span>群聊</span><span>${groups.length} 个</span></div>
      <div class="wl-gs">${groups.map(g => renderGroupTile(g, view.asked)).join('')}</div>` : ''}
  </section>`
  if (recent.length) {
    const rows = mode === 'tidy' ? recent : recent.slice(0, 30)
    html += sectionTitle('最近用过', mode === 'tidy' ? '点 ＋ 放上墙' : '') +
      `<div id="wallRecent" data-keep="${Math.min(rows.length, Math.max(3, view.urgentCount))}">${rows.map(b => renderRecentRow(b, view)).join('')}</div>`
  }
  const count = getAllBots(state.snapshot).length
  return html + `<button type="button" class="dk-more" data-tab="bots">${count ? `浏览全部 ${count} 个 Bot` : '还没有读到 Bot'}</button>`
}

// Portraits shrink before anything has to scroll, and the recent list only
// takes the room that is left. Columns never change here, so places stay put.
function fitWall() {
  const pane = document.getElementById('panesScroll')
  const wall = document.getElementById('wall')
  if (!pane || !wall) return
  const count = Number(wall.dataset.count)
  const sizes = ['l', 'm', 's', 's tight']
  const top = wall.offsetTop
  for (let i = count > 30 ? 3 : count > 16 ? 1 : 0; i < sizes.length; i++) {
    wall.classList.remove('l', 'm', 's', 'tight')
    wall.classList.add(...sizes[i].split(' '))
    if (top + wall.offsetHeight <= pane.clientHeight - 60) break
  }
  const list = document.getElementById('wallRecent')
  if (!list || state.wallMode === 'tidy') return
  const rows = Array.from(list.children)
  for (const row of rows) row.hidden = false
  let shown = rows.length
  const over = pane.scrollHeight - pane.clientHeight
  if (over > 0 && rows.length) shown -= Math.ceil(over / rows[0].offsetHeight)
  rows.forEach((row, i) => { row.hidden = i >= Math.max(shown, Number(list.dataset.keep)) })
}

window.addEventListener('resize', fitWall)

function renderNeedsTab() {
  const waiting = overview(state.snapshot).waiting.filter(onSite)
  return renderSites() + (waiting.length ? sectionTitle('停下来等确认', `${waiting.length} 个`) +
    waiting.map(b => renderBotRow(b, { scope: 'waiting', waitingCard: true, showWaitingContext: true })).join('') : '') +
    needsTitle(state.snapshot, { host: state.site, undo: state.undoSeen }) +
    renderNeeds(state.snapshot, { host: state.site, older: state.olderOpen, seenOpen: state.seenOpen, draw: renderNeedCard })
}

function renderWorkingTab() {
  const working = overview(state.snapshot).working.filter(onSite)
  return renderSites() + sectionTitle('工作中', `${working.length} 个`) +
    (working.map(b => renderBotRow(b, { scope: 'working', showWaitingContext: true })).join('') ||
      '<div class="dk-hint">现在没有 Bot 在工作。</div>')
}

function renderBotsTab() {
  const groups = getGroups(state.snapshot).filter(onSite)
  const solo = getOtherBots(state.snapshot).filter(onSite)
  const soloKeys = new Set(solo.map(botKey))
  const unknown = solo.filter(membershipPending)
  const alone = solo.filter(b => !membershipPending(b))
  const grouped = getAllBots(state.snapshot).filter(b => onSite(b) && !soloKeys.has(botKey(b)))
  const list = (title, bots, scope, note = `${bots.length} 个`) => bots.length ? sectionTitle(title, note) +
    renderListWithPinnedDivider(bots, (b) => isBotPinned(state.snapshot, b), (b) => renderBotRow(b, { scope, showGroupName: true })) : ''
  const customCount = groups.filter((g) => g.source === 'custom').length
  const rooms = groups.length ? sectionTitle('群组', `${groups.length - customCount} 个群聊${customCount ? ` · ${customCount} 个自定义组` : ''}`) +
    renderListWithPinnedDivider(groups, (g) => isGroupPinned(state.snapshot, g), (g) => renderGroupBlock(g)) : ''
  return renderSites() + (rooms + list('独立 Bot', alone, 'solo') + list('群组归属待确认', unknown, 'pending', '群目录还没读到') +
    list('群组成员', sortBotsForDisplay(grouped, state.snapshot), 'grouped') || '<div class="dk-hint">这里没有 Bot。</div>')
}

function renderFloatMode() {
  const docked = state.mode === 'dock-left'
  const effectiveTheme = resolveEffectiveTheme(state.themePref, state.systemTheme)
  const themeIcon = state.themePref === 'system' ? 'autoTheme' : effectiveTheme === 'light' ? 'sun' : 'moon'
  const themeTip = `主题：${themePrefLabel(state.themePref, effectiveTheme)}（点击切换）`

  const summary = getNodeSummary(state.snapshot)

  let bodyHtml = ''

  if (state.bridgeStatus === 'disconnected') {
    bodyHtml += `<div class="notice-banner bad">
      ${ic('warn', 'sm')}
      <span class="grow">${escapeHtml(state.bridgeError || '未连接到 Orca 中的「Bot 指挥台」插件，请确认 Orca 正在运行并已启用插件。')}</span>
      <button type="button" class="retry-btn" data-action="refresh">重试</button>
    </div>`
  } else if (state.snapshot?.rosterError) {
    bodyHtml += `<div class="notice-banner warn">
      ${ic('warn', 'sm')}
      <span class="grow">${escapeHtml(state.snapshot.rosterError.message)}</span>
      <button type="button" class="retry-btn" data-action="refresh">刷新</button>
    </div>`
  }

  if (state.bridgeStatus !== 'disconnected') {
    bodyHtml += catalogNotices(state.snapshot).map((text) => `<div class="notice-banner warn catalog-notice" role="status" title="${escapeHtml(text)}">
      ${ic('warn', 'sm')}<span class="grow">${escapeHtml(text)}</span>
    </div>`).join('')
  }

  const stale = state.bridgeStatus === 'disconnected' ? '' : staleNote(state.snapshot)
  if (stale) bodyHtml += `<div class="dk-stale" role="status">${escapeHtml(stale)}</div>`

  bodyHtml += `<div id="openNotice">${noticeHtml()}</div>`

  if (!state.snapshot && state.bridgeStatus === 'connecting') {
    bodyHtml += `<div class="empty-hint" style="padding:22px 8px;text-align:center">正在连接 Orca Bot 指挥台…</div>`
  } else if (state.snapshot) {
    bodyHtml += state.tab === 'needs' ? renderNeedsTab() : state.tab === 'working' ? renderWorkingTab()
      : state.tab === 'bots' ? renderBotsTab() : renderHomeTab()
  }

  // Footer status summary
  const nodeBtnText = summary.offlineCount > 0
    ? `${summary.onlineCount} 在线 · ${summary.offlineCount} 离线`
    : `${summary.onlineCount} 台在线`

  const asking = summary.waitingCount + needsQueue(state.snapshot).open
  const waitingFoot = asking > 0
    ? `<span class="line small warn"><i class="dot"></i>${asking} ${summary.waitingCount === asking ? '个' : '件'}等你</span>`
    : summary.workingCount > 0
      ? `<span class="line small ok"><i class="dot"></i>${summary.workingCount} 工作中</span>`
      : `<span class="small mut">${summary.totalBots} 个 Bot</span>`

  return `<aside class="floater${docked ? ' docked-left' : ''}${docked && state.sideBySide ? ' wing' : ''}${docked && state.drawer ? ' drawer' : ''}">
    <header class="grip between" data-drag-handle="1">
      <div class="line grow" style="min-width:0">
        ${docked ? '' : ic('pull', 'mut')}
        <span class="grip-title trim">Bot 指挥台</span>
      </div>
      <div class="grip-actions">
        ${docked ? '' : `<button type="button" class="pin-btn ${state.pinned ? 'pinned' : ''}" data-action="toggle-pin" aria-label="始终置顶" aria-pressed="${state.pinned}" title="${state.pinned ? '当前始终置顶，点击取消置顶' : '当前未置顶，点击开启始终置顶'}">
          ${ic('pin', 'xs', state.pinned)}
          <span>${state.pinned ? '置顶' : '置顶关'}</span>
        </button>`}
        ${docked && state.drawer ? `<button type="button" class="opt drawer-pin ${state.drawerPinned ? 'pinned' : ''}" data-action="toggle-drawer-pin" aria-label="固定抽屉" aria-pressed="${state.drawerPinned}" title="${state.drawerPinned ? '已固定，点击后移开鼠标会自动收起' : '固定抽屉，移开鼠标也不收起'}">
          ${ic('pin', 'sm', state.drawerPinned)}
        </button>` : ''}
        <button type="button" class="opt" data-action="cycle-theme" aria-label="切换主题" title="${escapeHtml(themeTip)}">
          ${ic(themeIcon, 'sm')}
        </button>
        <button type="button" class="opt" data-action="refresh" aria-label="刷新" title="刷新 Bot 状态 (⌘R)">
          <span class="spin-icon ${refreshing ? 'spinning' : ''}">${ic('refresh', 'sm')}</span>
        </button>
        ${docked ? `<button type="button" class="opt" data-action="mode-float" aria-label="切回自由小窗" title="切回自由小窗，也可拖动标题脱离">
          ${ic('detach', 'sm')}
        </button>` : `<button type="button" class="opt dock-btn" data-action="mode-dock-left" aria-label="融合左侧" title="融合左侧，与 Orca 并排">
          ${ic('sidebar')}
        </button>`}
        <button type="button" class="opt" data-action="mode-mini" ${docked && state.drawer ? 'aria-label="收起到屏幕左缘" title="收起到屏幕左缘（鼠标碰左缘细条即可滑出）"' : 'aria-label="收起为迷你头像条" title="收起为迷你头像条（点击边缘细条可随时展开）"'}>
          ${ic('collapse', 'sm')}
        </button>
        ${closeWindowButton('opt')}
      </div>
    </header>
    ${docked ? renderWingTools() : ''}
    ${state.snapshot ? `<div class="tabs-row">${deskTabs({ ...state.snapshot.counts, all: summary.totalBots, waiting: summary.waitingCount, working: summary.workingCount },
      needsQueue(state.snapshot).open, state.tab)}</div>` : ''}
    <main class="panes" id="panesScroll">${bodyHtml}</main>
    ${renderNodesPopover(summary)}
    <footer class="panefoot between">
      <button type="button" class="foot-btn" data-action="open-search" title="快速查找 (⌘K / ⌥K)">
        ${ic('search', 'xs')}
        <span>快搜</span>
        <span class="kbd">⌘K</span>
      </button>
      <div class="line" style="gap:6px">
        ${waitingFoot}
        <button type="button" class="foot-btn ${summary.offlineCount > 0 ? 'warn' : ''}" data-action="toggle-nodes" title="查看在线与离线节点状态">
          ${ic('lcd', 'xs')}
          <span>${escapeHtml(nodeBtnText)}</span>
        </button>
      </div>
    </footer>
    ${docked ? '' : '<div class="bottom-height-edge" data-resize-toggle-height="1" title="双击贴齐屏幕满高 / 恢复原高度" aria-hidden="true"></div>'}
    ${renderSearchOverlay()}
  </aside>`
}

function collapseToMini() {
  const desiredHeight = computeMiniWindowHeight(getMiniItems(state.snapshot, displayWorkspaceId(state), 12).length)
  lastMiniHeight = desiredHeight
  postNative('setMode', { mode: 'mini', miniHeight: desiredHeight })
}

function renderPeekPill() {
  return `<button type="button" class="peek-pill" data-action="return-dock" title="返回指挥台">
    ${ic('sidebar', 'sm')}<span>返回指挥台</span>
  </button>`
}

function renderMiniMode() {
  if (state.searchOpen) {
    // When search is triggered from mini mode, Swift expands the panel temporarily so the search dialog fits cleanly.
    return `<aside class="floater">${renderSearchOverlay()}</aside>`
  }

  const items = getMiniItems(state.snapshot, displayWorkspaceId(state), 12)
  const desiredHeight = computeMiniWindowHeight(items.length)
  if (state.snapshot && desiredHeight !== lastMiniHeight) {
    lastMiniHeight = desiredHeight
    postNative('miniHeight', { height: desiredHeight })
  }

  const itemsHtml = items.map((entry) => {
    const busy = state.busyTargetKey === `${entry.kind}::${entry.id}`
    if (entry.kind === 'group') {
      const g = entry.group
      const tip = `${g.hostLabel} · ${g.name}（${(g.bots || []).length} 位成员）· 打开群工作区`
      return `<button type="button" class="tiny-item ${entry.active ? 'active' : ''} ${busy ? 'busy' : ''}" data-open-group="${escapeHtml(g.id)}" ${targetAttributes(g, busy)} title="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}">
        ${renderGroupAvatar(deriveGroupMiniTag(g.name))}
      </button>`
    }
    const b = entry.bot
    const label = botStatusLabel(b)
    const tip = `${b.name} · ${b.isRemote ? `远端 ${b.hostLabel || b.host}` : '本机'} · ${label}`
    return `<button type="button" class="tiny-item ${entry.active ? 'active' : ''} ${busy ? 'busy' : ''}" data-open-bot="${escapeHtml(botKey(b))}" ${targetAttributes(b, busy)} title="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}">
      ${renderBotAvatar(b, true)}
    </button>`
  }).join('')

  return `<aside class="tinybar">
    <div class="tiny-drag" data-drag-handle="1" title="拖动移动头像条">
      <span class="tiny-pill-handle"></span>
      <button type="button" class="tiny-action" data-action="expand" aria-label="展开指挥台" title="${state.lastExpandedMode === 'dock-left' ? '返回左侧指挥台' : '展开自由小窗'}">
        ${ic('expand', 'sm')}
      </button>
    </div>
    <span class="tiny-sep"></span>
    <div class="tiny-list">${itemsHtml || `<span class="sub" title="等待连接 Orca">…</span>`}</div>
    <span class="tiny-sep"></span>
    <button type="button" class="tiny-action" data-action="open-search" aria-label="快搜" title="快搜 (⌘K / ⌥K)">
      ${ic('search', 'sm')}
    </button>
    ${closeWindowButton('tiny-action')}
  </aside>`
}

function render(preserveScroll = true) {
  closeContextMenu()
  applyTheme()
  const scrollContainer = () => elApp.querySelector('#panesScroll, .tiny-list')
  const prevScroll = preserveScroll ? (scrollContainer()?.scrollTop || 0) : 0
  const previousPane = document.getElementById('panesScroll')
  if (previousPane) savedPaneScroll = previousPane.scrollTop
  elApp.innerHTML = state.peekingNative ? renderPeekPill() : state.mode === 'mini' ? renderMiniMode() : renderFloatMode()
  if (preserveScroll) {
    const nextScroll = scrollContainer()
    if (nextScroll) nextScroll.scrollTop = prevScroll
  } else if (!state.peekingNative && state.mode !== 'mini') {
    document.getElementById('panesScroll').scrollTop = savedPaneScroll
  }
  heldRender = false
  if (state.wallPoint) markPointed()
  fitWall()
  if (state.wallEdit && !state.searchOpen) document.getElementById('wallName')?.focus({ preventScroll: true })
  if (state.searchOpen) {
    const input = document.getElementById('quickSearchInput')
    if (input) {
      input.focus({ preventScroll: true })
      const len = input.value.length
      input.setSelectionRange(len, len)
    }
  }
}

function renderSearchResultsOnly() {
  const container = document.getElementById('searchResults')
  if (!container) return
  container.innerHTML = renderSearchRows()
  const hint = document.getElementById('searchHint')
  if (hint) hint.textContent = searchHint()
  const selectedEl = container.querySelector('.search-row.selected')
  if (selectedEl) selectedEl.scrollIntoView({ block: 'nearest' })
}

function openSearch() {
  closeContextMenu()
  state.searchOpen = true
  state.searchQuery = ''
  state.searchIndex = -1
  state.nodesPopoverOpen = false
  postNative('setSearchOpen', { open: true })
  render(true)
}

function closeSearch() {
  if (!state.searchOpen) return
  state.searchOpen = false
  state.searchQuery = ''
  state.searchIndex = -1
  postNative('setSearchOpen', { open: false })
  render(true)
}

function findGroupById(groupId) {
  return findRoom(state.snapshot, groupId)
}

function findBotByKey(key) {
  return getAllBots(state.snapshot).find((b) => botKey(b) === key) || null
}

function triggerOpen(type, target, req) {
  if (!req.ok) {
    state.inlineNotice = { message: req.message, isError: true }
    showToast(req.message, true)
    syncNotice()
    return
  }
  const key = type === 'openGroup' ? `group::${target.id}` : `bot::${botKey(target)}`
  const openRequestSeq = beginOpen(state, key, target.folderWorkspaceId)
  if (openRequestSeq === null) return
  if (state.searchOpen) closeSearch()
  else {
    syncNotice()
    syncOpenIndicators()
  }
  postNative(type, { payload: req.payload, openRequestSeq })
}

function triggerOpenGroup(group) {
  triggerOpen('openGroup', group, buildOpenGroupRequest(group))
}

function triggerOpenBot(bot) {
  triggerOpen('openBot', bot, buildOpenBotRequest(bot))
}

function triggerOpenNeed(key) {
  const need = findNeed(state.snapshot, key)
  const target = needTarget(need, getAllBots(state.snapshot), getGroups(state.snapshot))
  const request = buildOpenNeedRequest(target)
  triggerOpen(target?.kind === 'group' ? 'openGroup' : 'openBot', target?.group || target?.bot, request)
  if (request.ok) setNeedSeen(key, true)
}

function setNeedSeen(key, seen) {
  const changed = markSeen(state.snapshot, key, seen)
  if (!changed.length) return
  state.undoSeen = Array.isArray(key) && seen ? changed : []
  postNative('needSeen', { payload: Array.isArray(key) ? { keys: changed, seen } : { key, seen } })
  render(true)
}

function togglePeek(key) {
  state.peekKey = state.peekKey === key ? null : key
  render(true)
  for (const button of elApp.querySelectorAll('[data-peek]')) {
    if (button.dataset.peek === key) { button.focus({ preventScroll: true }); break }
  }
}

function pickSearchMatch(index) {
  const matches = searchTargets(state.snapshot, state.searchQuery)
  const chosen = matches[index]
  if (!chosen) return
  if (chosen.kind === 'group') triggerOpenGroup(chosen.group)
  else triggerOpenBot(chosen.bot)
}

// Event delegation
elApp.addEventListener('contextmenu', (e) => {
  if (state.mode === 'mini' || state.peekingNative || state.searchOpen) return
  if (e.target.closest('.grip')) {
    e.preventDefault()
    closeContextMenu()
    postNative('layoutMenu')
    return
  }
  const botEl = e.target.closest('[data-open-bot]')
  if (botEl) {
    const bot = findBotByKey(botEl.getAttribute('data-open-bot'))
    if (!bot) return
    e.preventDefault()
    openContextMenu('bot', bot, e.clientX, e.clientY)
    return
  }
  const wallEl = e.target.closest('[data-wall-key]')
  if (wallEl) {
    const bot = findBotByKey(wallEl.dataset.wallKey)
    e.preventDefault()
    if (bot) openContextMenu('bot', bot, e.clientX, e.clientY)
    return
  }
  const grpEl = e.target.closest('[data-group-id]')
  if (grpEl && !e.target.closest('.memberbox')) {
    const group = findGroupById(grpEl.getAttribute('data-group-id'))
    if (!group) return
    e.preventDefault()
    openContextMenu('group', group, e.clientX, e.clientY)
  }
})

elApp.addEventListener('dblclick', (e) => {
  if (e.target.closest('[data-resize-toggle-height]')) {
    e.preventDefault()
    postNative('toggleFullHeight')
  }
})

document.addEventListener('mousedown', (e) => {
  if (contextMenuState && !e.target.closest('#bccContextMenu')) {
    closeContextMenu()
  }
})

document.addEventListener('wheel', () => {
  if (contextMenuState) closeContextMenu()
}, { passive: true })

document.addEventListener('scroll', () => {
  if (contextMenuState) closeContextMenu()
}, true)

window.addEventListener('blur', () => {
  closeContextMenu()
})

elApp.addEventListener('click', (e) => {
  if (contextMenuState) closeContextMenu()
  if (e.isTrusted && state.mode === 'dock-left' && e.target.closest('.grip,.wing-tools')) postNative('recheckWing')
  if (e.target.id === 'searchBackdrop') {
    closeSearch()
    return
  }

  const tabBtn = e.target.closest('[data-tab]')
  if (tabBtn) {
    state.tab = tabBtn.dataset.tab
    state.peekKey = null
    if (state.wallMode) setWallMode(null)
    state.undoSeen = []
    render(false)
    document.getElementById('panesScroll').scrollTop = 0
    return
  }
  const modeBtn = e.target.closest('[data-wall-mode]')
  if (modeBtn) {
    if (modeBtn.dataset.wallMode === 'keys') openWallKeys()
    else setWallMode(modeBtn.dataset.wallMode || null)
    return
  }
  const wallBtn = e.target.closest('[data-wall-remove], [data-wall-add]')
  if (wallBtn) {
    if (wallBtn.dataset.wallAdd) changeWall('pin', wallBtn.dataset.wallAdd)
    else changeWall('unpin', wallBtn.dataset.wallRemove)
    return
  }
  const wallTile = e.target.closest('[data-wall-key]')
  if (wallTile) {
    if (!justDragged) editWallName(wallTile.dataset.wallKey)
    return
  }
  const membersBtn = e.target.closest('[data-show-members]')
  if (membersBtn) {
    showMembers(membersBtn.dataset.showMembers)
    return
  }
  const siteBtn = e.target.closest('[data-site]')
  if (siteBtn) {
    state.site = siteBtn.dataset.site
    state.undoSeen = []
    render(true)
    return
  }
  if (e.target.closest('[data-toggle-older]')) {
    state.olderOpen = !state.olderOpen
    render(true)
    return
  }
  if (e.target.closest('[data-toggle-seen]')) {
    state.seenOpen = !state.seenOpen
    render(true)
    return
  }
  if (e.target.closest('[data-seen-all]')) {
    setNeedSeen(unseenKeys(state.snapshot, state.site), true)
    return
  }
  if (e.target.closest('[data-undo-seen]')) {
    setNeedSeen(state.undoSeen, false)
    return
  }
  const seenBtn = e.target.closest('[data-seen-need]')
  if (seenBtn) {
    setNeedSeen(seenBtn.dataset.seenNeed, !findNeed(state.snapshot, seenBtn.dataset.seenNeed)?.seen)
    return
  }
  const needBtn = e.target.closest('[data-open-need]')
  if (needBtn) {
    triggerOpenNeed(needBtn.dataset.openNeed)
    return
  }
  const peekBtn = e.target.closest('[data-peek]')
  if (peekBtn) {
    togglePeek(peekBtn.dataset.peek)
    return
  }

  const pickBtn = e.target.closest('[data-search-pick]')
  if (pickBtn) {
    pickSearchMatch(Number(pickBtn.getAttribute('data-search-pick')))
    return
  }

  const toggleGroupBtn = e.target.closest('[data-toggle-group]')
  if (toggleGroupBtn) {
    e.stopPropagation()
    const gid = toggleGroupBtn.getAttribute('data-toggle-group')
    if (gid) {
      state.collapsedGroups[gid] = !isGroupCollapsed(state, gid)
      saveCollapsedGroups(state.collapsedGroups)
      render(true)
    }
    return
  }

  const blocked = e.target.closest('[data-room-hint]')
  if (blocked) {
    showToast(blocked.dataset.roomHint, true)
    return
  }
  const openGroupBtn = e.target.closest('[data-open-group]')
  if (openGroupBtn) {
    const group = findGroupById(openGroupBtn.getAttribute('data-open-group'))
    triggerOpenGroup(group)
    return
  }

  const openBotBtn = e.target.closest('[data-open-bot]')
  if (openBotBtn) {
    const bot = findBotByKey(openBotBtn.getAttribute('data-open-bot'))
    triggerOpenBot(bot)
    return
  }

  if (e.target.closest('.tinybar') && !e.target.closest('button')) {
    if (dragOrigin && Math.hypot(e.screenX - dragOrigin.x, e.screenY - dragOrigin.y) > 3) return
    postNative('expand')
    return
  }
  const actionBtn = e.target.closest('[data-action]')
  if (actionBtn) {
    const action = actionBtn.getAttribute('data-action')
    if (action === 'close-window') {
      postNative('closeWindow')
    } else if (action === 'toggle-pin') {
      state.pinned = !state.pinned
      postNative('setPinned', { pinned: state.pinned })
      render(true)
      showToast(state.pinned ? '已开启始终置顶' : '已取消置顶')
    } else if (action === 'toggle-drawer-pin') {
      state.drawerPinned = !state.drawerPinned
      postNative('setDrawerPinned', { pinned: state.drawerPinned })
      render(true)
      showToast(state.drawerPinned ? '抽屉已固定' : '抽屉会自动收起')
    } else if (action === 'cycle-theme') {
      state.themePref = cycleThemePref(state.themePref)
      postNative('setThemePref', { themePref: state.themePref })
      render(true)
      const eff = resolveEffectiveTheme(state.themePref, state.systemTheme)
      showToast(`主题：${themePrefLabel(state.themePref, eff)}`)
    } else if (action === 'refresh') {
      refreshing = true
      state.inlineNotice = null
      render(true)
      postNative('refresh', { force: true })
    } else if (action === 'mode-mini') {
      collapseToMini()
    } else if (action === 'expand' || action === 'return-dock') {
      postNative('expand')
    } else if (action === 'enable-wing') {
      if (e.isTrusted && state.mode === 'dock-left' && state.showPermissionGuide) postNative('requestWingPermission')
    } else if (action === 'restart-wing') {
      if (e.isTrusted && state.showPermissionGuide && state.permissionAttempted) postNative('restartWing')
    } else if (action === 'retry-wing') {
      if (state.mode === 'dock-left') postNative('recheckWing')
    } else if (state.mode === 'dock-left' && wingCommand(action)) {
      postNative('orcaCommand', { action: wingCommand(action) })
    } else if (action === 'mode-dock-left') {
      postNative('setMode', { mode: 'dock-left' })
    } else if (action === 'mode-float') {
      postNative('setMode', { mode: 'float' })
    } else if (action === 'open-search') {
      openSearch()
    } else if (action === 'close-search') {
      closeSearch()
    } else if (action === 'toggle-nodes') {
      state.nodesPopoverOpen = !state.nodesPopoverOpen
      render(true)
    } else if (action === 'close-nodes') {
      state.nodesPopoverOpen = false
      render(true)
    } else if (action === 'dismiss-notice') {
      state.inlineNotice = null
      syncNotice()
    }
  }
})

elApp.addEventListener('input', (e) => {
  if (e.target.id === 'quickSearchInput') {
    state.searchQuery = e.target.value || ''
    state.searchIndex = initialSearchIndex(searchTargets(state.snapshot, state.searchQuery), state.searchQuery)
    renderSearchResultsOnly()
  }
})

elApp.addEventListener('submit', (e) => {
  if (e.target.id !== 'wallEditor') return
  e.preventDefault()
  saveWallName()
})

elApp.addEventListener('mouseover', (e) => pointAt(e.target))
elApp.addEventListener('focusin', (e) => { if (e.target.matches('[data-point]:focus-visible')) pointAt(e.target) })
document.documentElement.addEventListener('mouseleave', () => pointAt(null))

// Reordering follows the pointer itself: the system drag would leave the panel.
let justDragged = false
elApp.addEventListener('pointerdown', (e) => {
  justDragged = false
  const tile = e.button === 0 && !e.target.closest('.wl-rm') && e.target.closest('[data-wall-key]')
  if (!tile || state.wallEdit) return
  state.wallDrag = { key: tile.dataset.wallKey, x: e.clientX, y: e.clientY, tile, id: e.pointerId, moved: false, before: undefined }
})

document.addEventListener('pointermove', (e) => {
  const drag = state.wallDrag
  if (!drag || e.pointerId !== drag.id) return
  if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) return
  if (!drag.moved) {
    drag.moved = true
    drag.tile.classList.add('dragging')
  }
  drag.tile.style.transform = `translate(${e.clientX - drag.x}px, ${e.clientY - drag.y}px)`
  const over = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-wall-key]')
  for (const el of elApp.querySelectorAll('.drop-before, .drop-after')) el.classList.remove('drop-before', 'drop-after')
  drag.before = undefined
  if (!over || over === drag.tile) return
  const box = over.getBoundingClientRect()
  const after = e.clientX > box.left + box.width / 2
  over.classList.add(after ? 'drop-after' : 'drop-before')
  drag.before = after ? over.nextElementSibling?.dataset.wallKey ?? null : over.dataset.wallKey
})

function endDrag(commit) {
  const drag = state.wallDrag
  if (!drag) return
  state.wallDrag = null
  justDragged = drag.moved
  if (commit && drag.moved && drag.before !== undefined) changeWall('place', drag.key, drag.before)
  else if (drag.moved) render(true)
  // Let the click that follows find its tile first.
  else if (heldRender) setTimeout(renderUpdate)
}
document.addEventListener('pointerup', () => endDrag(true))
document.addEventListener('pointercancel', () => endDrag(false))

// Keys are only live while they are on screen. Leaving the window ends that,
// but Orca coming forward for a moment on the way in does not.
let keysTimer = null
window.addEventListener('blur', () => {
  endDrag(false)
  clearTimeout(keysTimer)
  if (state.wallMode === 'keys') keysTimer = setTimeout(() => { if (!document.hasFocus() && state.wallMode === 'keys') setWallMode(null) }, 700)
})
window.addEventListener('focus', () => clearTimeout(keysTimer))

// Native window drag initiation from title bar or mini strip handle
elApp.addEventListener('mousedown', (e) => {
  dragOrigin = null
  if (e.button !== 0) return
  if (e.target.closest('button, input')) return
  if (e.target.closest('[data-drag-handle]')) {
    dragOrigin = { x: e.screenX, y: e.screenY }
    e.preventDefault()
    postNative('startDrag')
  }
})

// Keyboard shortcuts inside window
document.addEventListener('keydown', (e) => {
  if (e.metaKey && !e.altKey && !e.shiftKey && !e.ctrlKey && e.code === 'KeyW') {
    e.preventDefault()
    postNative('closeWindow')
    return
  }
  if ((e.metaKey || e.altKey) && e.code === 'KeyK') {
    e.preventDefault()
    if (state.peekingNative) postNative('quickSearch')
    else if (state.searchOpen) closeSearch()
    else openSearch()
    return
  }
  if (e.metaKey && e.code === 'KeyR') {
    e.preventDefault()
    refreshing = true
    render(true)
    postNative('refresh', { force: true })
    return
  }
  if (state.wallMode === 'keys' && !state.searchOpen && !e.metaKey && !e.ctrlKey && !e.altKey && !e.repeat) {
    const view = wallView(state.snapshot)
    const index = keyIndex(e.code, view.columns, view.slots.length)
    if (index >= 0) {
      e.preventDefault()
      const { bot } = view.slots[index]
      setWallMode(null)
      if (bot) triggerOpenBot(bot)
      else showToast('这个 Bot 所在的电脑没连上', true)
      return
    }
  }
  if (e.target.matches?.('[data-wall-key]') && (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault()
    editWallName(e.target.dataset.wallKey)
    return
  }
  if (e.key === 'Escape') {
    if (contextMenuState) {
      e.preventDefault()
      closeContextMenu()
      return
    }
    if (!state.searchOpen && (state.wallEdit || state.wallMode)) {
      e.preventDefault()
      if (e.isComposing) return
      if (state.wallDrag) endDrag(false)
      else if (state.wallEdit) { state.wallEdit = null; render(true) }
      else setWallMode(null)
      return
    }
    if (state.searchOpen) {
      e.preventDefault()
      closeSearch()
      return
    }
    if (state.nodesPopoverOpen) {
      e.preventDefault()
      state.nodesPopoverOpen = false
      render(true)
      return
    }
  }
  if (!state.searchOpen && e.key === ' ') {
    // Space previews the focused row, Enter opens it.
    const eye = e.target.closest?.('.dk-row')?.querySelector(':scope > .dk-eye')
    if (eye && e.target !== eye && e.target.matches('[data-open-bot], [data-open-group]')) {
      e.preventDefault()
      togglePeek(eye.dataset.peek)
      return
    }
  }
  if (state.searchOpen) {
    const matches = searchTargets(state.snapshot, state.searchQuery)
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (matches.length > 0) {
        state.searchIndex = moveHit(state.searchIndex, matches.length, 1)
        renderSearchResultsOnly()
      }
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (matches.length > 0) {
        state.searchIndex = moveHit(state.searchIndex, matches.length, -1)
        renderSearchResultsOnly()
      }
      return
    }
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault()
      if (state.searchIndex < 0) document.getElementById('searchHint')?.classList.add('warn')
      else pickSearchMatch(state.searchIndex)
    }
  }
})

// Bridge called from Swift native layer
window.__bccReceive = function (msg) {
  if (!msg || typeof msg !== 'object') return

  if (msg.type === 'init') {
    Object.assign(state, windowState(state, msg), wingState(msg))
    if (msg.miniHeight !== undefined) lastMiniHeight = msg.miniHeight
    if (typeof msg.pinned === 'boolean') state.pinned = msg.pinned
    if (['system', 'dark', 'light'].includes(msg.themePref)) state.themePref = msg.themePref
    if (msg.systemTheme === 'dark' || msg.systemTheme === 'light') state.systemTheme = msg.systemTheme
    render(false)
    return
  }

  if (msg.type === 'systemTheme') {
    state.systemTheme = msg.systemTheme === 'light' ? 'light' : 'dark'
    applyTheme()
    if (state.themePref === 'system') render(true)
    return
  }

  if (msg.type === 'wingLayout') {
    const layout = wingState(msg)
    const changed = Object.keys(layout).some(key => layout[key] !== state[key])
    Object.assign(state, layout)
    if (changed && state.mode === 'dock-left') render(true)
    return
  }

  if (msg.type === 'setConfig') {
    const next = windowState(state, msg)
    const sameMode = next.mode === state.mode && next.peekingNative === state.peekingNative
    if (msg.mode || msg.peekingNative !== undefined) {
      // Native mode changes dismiss a temporary mini-search panel as well.
      state.searchOpen = false
      state.searchQuery = ''
      state.searchIndex = -1
      state.nodesPopoverOpen = false
      if (!sameMode) Object.assign(state, { wallMode: null, wallEdit: null, wallDrag: null, wallPoint: null })
      Object.assign(state, next, wingState(msg))
      if (msg.miniHeight !== undefined) lastMiniHeight = msg.miniHeight
    }
    if (typeof msg.pinned === 'boolean') state.pinned = msg.pinned
    if (['system', 'dark', 'light'].includes(msg.themePref)) state.themePref = msg.themePref
    render(sameMode)
    return
  }

  if (msg.type === 'collapse') {
    collapseToMini()
    return
  }

  if (msg.type === 'toast') {
    showToast(msg.message, false, msg.commandFailure ? 4000 : undefined)
    return
  }

  if (msg.type === 'openSearch') {
    openSearch()
    return
  }

  if (msg.type === 'wallKeys') {
    if (state.snapshot) openWallKeys()
    return
  }

  // Where the pointer is while another app has the keyboard. WebKit itself
  // only follows it in the key window. Absent means it has left.
  if (msg.type === 'pointer') {
    if (!state.wallDrag) pointAt(msg.x === undefined ? null : document.elementFromPoint(msg.x, msg.y))
    return
  }

  if (msg.type === 'snapshot') {
    refreshing = false
    state.bridgeStatus = 'connected'
    state.bridgeError = null
    if (msg.snapshot) {
      if (!acceptAvatarAssets(state, msg.snapshot)) {
        postNative('refresh', { force: false, fullAssets: true })
        return
      }
      state.snapshot = msg.snapshot
    }
    if (msg.activeWorkspaceId !== undefined) {
      updateWorkspaceFocus(state, msg.activeWorkspaceId)
    } else if (msg.snapshot?.activeWorkspaceId !== undefined) {
      updateWorkspaceFocus(state, msg.snapshot.activeWorkspaceId)
    }
    renderUpdate()
    return
  }

  if (msg.type === 'workspace') {
    updateWorkspaceFocus(state, msg.activeWorkspaceId)
    syncOpenIndicators()
    return
  }

  if (msg.type === 'bridgeDisconnected') {
    refreshing = false
    state.bridgeStatus = 'disconnected'
    state.bridgeError = msg.message || '无法连接到 Orca 中的「Bot 指挥台」插件。'
    render(true)
    return
  }

  if (msg.type === 'openResult' && finishOpen(state, msg)) {
    syncOpenIndicators()
    syncReadout()
    syncNotice()
    if (msg.ok && msg.message) showToast(msg.message)
    if (!msg.ok) showToast(state.inlineNotice.message, true)
    return
  }

  if (msg.type === 'pinnedResult') {
    if (msg.ok && msg.snapshot) {
      if (acceptAvatarAssets(state, msg.snapshot)) {
        state.snapshot = msg.snapshot
        renderUpdate()
      }
    } else if (!msg.ok) {
      showToast(msg.message || '没有保存成功，请稍后重试。', true)
      postNative('refresh', { force: false })
    }
  }
}

render(false)
postNative('ready')
