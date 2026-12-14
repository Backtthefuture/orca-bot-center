// WKWebView UI controller for Bot 指挥台 v1.3 常驻小窗.
import {
  acceptAvatarAssets,
  beginOpen,
  botKey,
  botStatusLabel,
  botStatusTone,
  botSubtitle,
  buildOpenBotRequest,
  buildOpenGroupRequest,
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
  getWaitingBots,
  isBotActive,
  isGroupActive,
  isGroupCollapsed,
  resolveAvatarUrl,
  resolveEffectiveTheme,
  searchTargets,
  themePrefLabel,
  updateWorkspaceFocus
} from './core.mjs'

const ICONS = {
  pull: 'M7 7h.2m4.8 0h.2M7 12h.2m4.8 0h.2M7 17h.2m4.8 0h.2',
  pin: 'M14 3l7 7M13 4 6 9l-2-1-1 2 10 10 2-1-1-3 6-7M8.5 15.5 3 21',
  minus: 'M5 12h14',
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

const elApp = document.getElementById('app')
const elToast = document.getElementById('toast')

function postNative(type, payload = {}) {
  try {
    window.webkit?.messageHandlers?.bcc?.postMessage({ type, ...payload })
  } catch {
    // Running outside WKWebView.
  }
}

function showToast(message, isError = false) {
  if (!elToast || !message) return
  elToast.textContent = message
  elToast.classList.toggle('error', Boolean(isError))
  elToast.classList.add('show')
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    elToast.classList.remove('show')
  }, isError ? 3400 : 2200)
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

function targetAttributes(item, busy) {
  return `data-workspace-id="${escapeHtml(normalizeWorkspaceId(item.folderWorkspaceId))}" aria-busy="${busy}"`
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
    const row = button.closest('.grp') || button
    if (row.classList.contains('active') === active && row.classList.contains('busy') === busy) continue
    row.classList.toggle('active', active)
    row.classList.toggle('busy', busy)
    button.setAttribute('aria-busy', String(busy))
    const label = button.querySelector('[data-status-label]')
    if (label) label.textContent = busy ? '切入中…' : label.dataset.statusLabel
    const cta = button.querySelector('.grp-cta')
    if (cta && !row.classList.contains('custom')) cta.textContent = busy ? '切入中…' : active ? '当前群聊' : '进群聊 ↗'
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
  const active = isBotActive(bot, displayWorkspaceId(state))
  const busy = state.busyTargetKey === `bot::${key}`
  const tone = botStatusTone(bot)
  const label = botStatusLabel(bot)
  const sub = botSubtitle(bot, options)
  const cardCls = options.waitingCard ? 'waiting-card' : ''
  const remoteBadge = bot.isRemote
    ? `<span class="remote-tag">远端 · ${escapeHtml(bot.hostLabel || bot.host)}</span>`
    : ''
  const subText = options.showWaitingContext && bot.activeSessionTitle
    ? escapeHtml(bot.activeSessionTitle)
    : options.showWaitingContext && !bot.isRemote
      ? '等待你的回应'
      : ''

  return `<button type="button" class="item ${cardCls} ${active ? 'active' : ''} ${busy ? 'busy' : ''}" data-open-bot="${escapeHtml(key)}" ${targetAttributes(bot, busy)} title="${escapeHtml(bot.name)}${bot.isRemote ? ` · 远端 ${bot.hostLabel || bot.host}` : ' · 本机'} · ${escapeHtml(label)}">
    ${renderBotAvatar(bot, false)}
    <span class="item-body">
      <span class="line" style="gap:5px">
        <span class="item-name trim">${escapeHtml(bot.name)}</span>
        ${bot.unread ? '<i class="unread-pill" title="有未读更新"></i>' : ''}
      </span>
      ${(remoteBadge || subText) ? `<span class="item-sub trim">${remoteBadge}${subText ? `<span class="trim">${subText}</span>` : ''}</span>` : (sub && !bot.isRemote ? `<span class="item-sub trim">${escapeHtml(sub)}</span>` : '')}
    </span>
    <span class="item-status ${tone}">
      <i class="dot"></i>
      <span data-status-label="${escapeHtml(label)}">${escapeHtml(busy ? '切入中…' : label)}</span>
    </span>
  </button>`
}

function renderGroupBlock(group) {
  const collapsed = isGroupCollapsed(state, group.id)
  const active = isGroupActive(group, displayWorkspaceId(state))
  const busy = state.busyTargetKey === `group::${group.id}`
  const isCustom = group.source === 'custom'
  const members = Array.isArray(group.bots) ? group.bots : []
  const workingCount = members.filter((b) => b.status === 'working').length
  const waitingCount = members.filter((b) => b.status === 'waiting').length
  const metaParts = []
  if (waitingCount > 0) metaParts.push(`${waitingCount} 待确认`)
  if (workingCount > 0) metaParts.push(`${workingCount} 工作中`)
  const ctaText = busy ? '切入中…' : isCustom ? '分组' : active ? '当前群聊' : '进群聊 ↗'

  return `<div class="grp-wrap">
    <div class="grp ${active ? 'active' : ''} ${busy ? 'busy' : ''} ${isCustom ? 'custom' : ''}">
      <button type="button" class="grp-fold" data-toggle-group="${escapeHtml(group.id)}" aria-label="${collapsed ? '展开群成员' : '折叠群成员'}" title="${collapsed ? '展开成员列表' : '收起成员列表'}">
        ${ic(collapsed ? 'right' : 'down', 'sm')}
      </button>
      <button type="button" class="grp-main" data-open-group="${escapeHtml(group.id)}" ${targetAttributes(group, busy)} title="${isCustom ? '自定义分组（无共享群聊）' : `点击进入「${escapeHtml(group.name)}」真实群聊`}">
        ${renderGroupAvatar()}
        <span class="item-body">
          <span class="line" style="gap:0">
            <span class="grp-name trim">${escapeHtml(group.name)}</span>
            <span class="grp-count">${members.length}</span>
          </span>
          ${metaParts.length > 0 ? `<span class="grp-meta trim">${escapeHtml(metaParts.join(' · '))}</span>` : ''}
        </span>
        <span class="grp-cta">${escapeHtml(ctaText)}</span>
      </button>
    </div>
    ${!collapsed && members.length > 0 ? `<div class="memberbox">${members.map((m) => renderBotRow(m, { showWaitingContext: m.status === 'waiting' })).join('')}</div>` : ''}
  </div>`
}

function renderNodesPopover(summary) {
  if (!state.nodesPopoverOpen) return ''
  const rows = [
    ...summary.onlineHosts.map((h) => ({
      label: h.isRemote ? `${h.label}（远端）` : `${h.label}（本机）`,
      sub: `${h.count} 个 Bot`,
      badge: '在线',
      tone: 'ok'
    })),
    ...summary.offlineHosts.map((h) => ({
      label: `${h.label}（远端）`,
      sub: '当前不可达 · 不计入空闲',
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

function renderSearchOverlay() {
  if (!state.searchOpen) return ''
  const matches = searchTargets(state.snapshot, state.searchQuery)
  if (state.searchIndex >= matches.length) state.searchIndex = Math.max(0, matches.length - 1)

  const rowsHtml = matches.length === 0
    ? `<div class="search-empty">没有找到匹配项<br><span class="sub">试试输入 Bot 名称、群组名或节点名</span></div>`
    : matches.map((m, idx) => {
        const selected = idx === state.searchIndex
        const avatar = m.kind === 'group' ? renderGroupAvatar() : renderBotAvatar(m.bot, false)
        return `<button type="button" class="search-row ${selected ? 'selected' : ''}" data-search-pick="${idx}">
          ${avatar}
          <span class="item-body">
            <span class="item-name trim">${escapeHtml(m.title)}</span>
            <span class="item-sub trim">${escapeHtml(m.subtitle)}</span>
          </span>
          <span class="item-status ${m.tone}">
            ${m.kind === 'bot' ? '<i class="dot"></i>' : ''}
            <span>${escapeHtml(m.badge)}</span>
          </span>
        </button>`
      }).join('')

  return `<div class="search-overlay" id="searchBackdrop">
    <div class="search-dialog" role="dialog" aria-label="快速查找 Bot 与群聊">
      <div class="search-head">
        <div class="between">
          <strong style="font-size:12.5px">快速查找</strong>
          <button type="button" class="opt" data-action="close-search" aria-label="关闭快搜">${ic('cross', 'sm')}</button>
        </div>
        <div class="search-box">
          ${ic('search', 'sm')}
          <input id="quickSearchInput" type="search" autocomplete="off" value="${escapeHtml(state.searchQuery)}" placeholder="搜 Bot / 群组 / 节点（如 100.115）…" />
        </div>
        <div class="search-hints">
          <span>↑↓ 选择 · ⏎ 直达</span>
          <span>Esc 关闭</span>
        </div>
      </div>
      <div class="search-results" id="searchResults">${rowsHtml}</div>
    </div>
  </div>`
}

function closeWindowButton(style) {
  return `<button type="button" class="${style} close-window" data-action="close-window" aria-label="关闭小窗" title="关闭小窗" aria-keyshortcuts="Meta+W">
    ${ic('cross')}
  </button>`
}

function renderFloatMode() {
  const effectiveTheme = resolveEffectiveTheme(state.themePref, state.systemTheme)
  const themeIcon = state.themePref === 'system' ? 'autoTheme' : effectiveTheme === 'light' ? 'sun' : 'moon'
  const themeTip = `主题：${themePrefLabel(state.themePref, effectiveTheme)}（点击切换）`

  const waitingBots = getWaitingBots(state.snapshot)
  const groups = getGroups(state.snapshot)
  const otherBots = getOtherBots(state.snapshot)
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

  bodyHtml += `<div id="openNotice">${noticeHtml()}</div>`

  if (!state.snapshot && state.bridgeStatus === 'connecting') {
    bodyHtml += `<div class="empty-hint" style="padding:22px 8px;text-align:center">正在连接 Orca Bot 指挥台…</div>`
  } else if (state.snapshot) {
    // 1. 等我回应区
    bodyHtml += `<div class="sectitle between">
      <span>等我回应</span>
      <span class="sub">${waitingBots.length} 个</span>
    </div>`
    if (waitingBots.length > 0) {
      bodyHtml += waitingBots.map((b) => renderBotRow(b, { waitingCard: true, showWaitingContext: true })).join('')
    } else {
      bodyHtml += `<div class="empty-hint">暂无待回应的 Bot</div>`
    }

    // 2. 群组管理区（术语严格叫「群组管理」）
    if (groups.length > 0) {
      bodyHtml += `<div class="sectitle between">
        <span>群组管理</span>
        <span class="sub">${groups.length} 个群聊</span>
      </div>`
      bodyHtml += groups.map((g) => renderGroupBlock(g)).join('')
    }

    // 3. 其他 / 独立 Bot 区
    bodyHtml += `<div class="sectitle between">
      <span>其他 Bot</span>
      <span class="sub">${otherBots.length} 个</span>
    </div>`
    if (otherBots.length > 0) {
      bodyHtml += otherBots.map((b) => renderBotRow(b)).join('')
    } else {
      bodyHtml += `<div class="empty-hint">暂无独立 Bot</div>`
    }
  }

  // Footer status summary
  const nodeBtnText = summary.offlineCount > 0
    ? `${summary.onlineCount} 在线 · ${summary.offlineCount} 离线`
    : `${summary.onlineCount} 台在线`

  const waitingFoot = summary.waitingCount > 0
    ? `<span class="line small warn"><i class="dot"></i>${summary.waitingCount} 个等你</span>`
    : summary.workingCount > 0
      ? `<span class="line small ok"><i class="dot"></i>${summary.workingCount} 工作中</span>`
      : `<span class="small mut">${summary.totalBots} 个 Bot</span>`

  return `<aside class="floater">
    <header class="grip between" data-drag-handle="1">
      <div class="line grow" style="min-width:0">
        ${ic('pull', 'mut')}
        <span class="grip-title trim">Bot 指挥台</span>
      </div>
      <div class="grip-actions">
        <button type="button" class="pin-btn ${state.pinned ? 'pinned' : ''}" data-action="toggle-pin" title="${state.pinned ? '当前始终置顶，点击取消置顶' : '当前未置顶，点击开启始终置顶'}">
          ${ic('pin', 'xs', state.pinned)}
          <span>${state.pinned ? '置顶' : '置顶关'}</span>
        </button>
        <button type="button" class="opt" data-action="cycle-theme" aria-label="切换主题" title="${escapeHtml(themeTip)}">
          ${ic(themeIcon, 'sm')}
        </button>
        <button type="button" class="opt" data-action="refresh" aria-label="刷新" title="刷新 Bot 状态 (⌘R)">
          <span class="spin-icon ${refreshing ? 'spinning' : ''}">${ic('refresh', 'sm')}</span>
        </button>
        <button type="button" class="opt" data-action="mode-mini" aria-label="收起成迷你头像条" title="收起成迷你头像条">
          ${ic('minus', 'sm')}
        </button>
        ${closeWindowButton('opt')}
      </div>
    </header>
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
    ${renderSearchOverlay()}
  </aside>`
}

function renderMiniMode() {
  if (state.searchOpen) {
    // When search is triggered from mini mode, Swift expands the panel temporarily so the search dialog fits cleanly.
    return `<aside class="floater">${renderSearchOverlay()}</aside>`
  }

  const items = getMiniItems(state.snapshot, displayWorkspaceId(state), 12)
  const desiredHeight = computeMiniWindowHeight(items.length)
  if (desiredHeight !== lastMiniHeight) {
    lastMiniHeight = desiredHeight
    postNative('miniHeight', { height: desiredHeight })
  }

  const itemsHtml = items.map((entry) => {
    const busy = state.busyTargetKey === `${entry.kind}::${entry.id}`
    if (entry.kind === 'group') {
      const g = entry.group
      const tip = `群聊：${g.name}（${(g.bots || []).length} 位成员）· 点击进群聊`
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
      <button type="button" class="tiny-action" data-action="mode-float" aria-label="展开独立小窗" title="展开独立小窗">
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
  applyTheme()
  const scrollContainer = () => elApp.querySelector('#panesScroll, .tiny-list')
  const prevScroll = preserveScroll ? (scrollContainer()?.scrollTop || 0) : 0
  elApp.innerHTML = state.mode === 'mini' ? renderMiniMode() : renderFloatMode()
  if (preserveScroll) {
    const nextScroll = scrollContainer()
    if (nextScroll) nextScroll.scrollTop = prevScroll
  }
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
  const matches = searchTargets(state.snapshot, state.searchQuery)
  if (state.searchIndex >= matches.length) state.searchIndex = Math.max(0, matches.length - 1)
  if (matches.length === 0) {
    container.innerHTML = `<div class="search-empty">没有找到匹配项<br><span class="sub">试试输入 Bot 名称、群组名或节点名</span></div>`
    return
  }
  container.innerHTML = matches.map((m, idx) => {
    const selected = idx === state.searchIndex
    const avatar = m.kind === 'group' ? renderGroupAvatar() : renderBotAvatar(m.bot, false)
    return `<button type="button" class="search-row ${selected ? 'selected' : ''}" data-search-pick="${idx}">
      ${avatar}
      <span class="item-body">
        <span class="item-name trim">${escapeHtml(m.title)}</span>
        <span class="item-sub trim">${escapeHtml(m.subtitle)}</span>
      </span>
      <span class="item-status ${m.tone}">
        ${m.kind === 'bot' ? '<i class="dot"></i>' : ''}
        <span>${escapeHtml(m.badge)}</span>
      </span>
    </button>`
  }).join('')
  const selectedEl = container.querySelector('.search-row.selected')
  if (selectedEl) selectedEl.scrollIntoView({ block: 'nearest' })
}

function openSearch() {
  state.searchOpen = true
  state.searchQuery = ''
  state.searchIndex = 0
  state.nodesPopoverOpen = false
  postNative('setSearchOpen', { open: true })
  render(true)
}

function closeSearch() {
  if (!state.searchOpen) return
  state.searchOpen = false
  state.searchQuery = ''
  state.searchIndex = 0
  postNative('setSearchOpen', { open: false })
  render(true)
}

function findGroupById(groupId) {
  return (state.snapshot?.groups || []).find((g) => g.id === groupId) || null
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

function pickSearchMatch(index) {
  const matches = searchTargets(state.snapshot, state.searchQuery)
  const chosen = matches[index]
  if (!chosen) return
  if (chosen.kind === 'group') triggerOpenGroup(chosen.group)
  else triggerOpenBot(chosen.bot)
}

// Event delegation
elApp.addEventListener('click', (e) => {
  if (e.target.id === 'searchBackdrop') {
    closeSearch()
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
      state.mode = 'mini'
      state.nodesPopoverOpen = false
      lastMiniHeight = 0
      postNative('setMode', { mode: 'mini' })
      render(false)
    } else if (action === 'mode-float') {
      state.mode = 'float'
      postNative('setMode', { mode: 'float' })
      render(false)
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
    state.searchIndex = 0
    renderSearchResultsOnly()
  }
})

// Native window drag initiation from title bar or mini strip handle
elApp.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return
  if (e.target.closest('button, input')) return
  if (e.target.closest('[data-drag-handle]')) {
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
    if (state.searchOpen) closeSearch()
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
  if (e.key === 'Escape') {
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
  if (state.searchOpen) {
    const matches = searchTargets(state.snapshot, state.searchQuery)
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (matches.length > 0) {
        state.searchIndex = (state.searchIndex + 1) % matches.length
        renderSearchResultsOnly()
      }
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (matches.length > 0) {
        state.searchIndex = (state.searchIndex - 1 + matches.length) % matches.length
        renderSearchResultsOnly()
      }
      return
    }
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault()
      pickSearchMatch(state.searchIndex)
    }
  }
})

// Bridge called from Swift native layer
window.__bccReceive = function (msg) {
  if (!msg || typeof msg !== 'object') return

  if (msg.type === 'init') {
    if (msg.mode === 'mini' || msg.mode === 'float') state.mode = msg.mode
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

  if (msg.type === 'setConfig') {
    const sameMode = msg.mode === state.mode
    if (msg.mode === 'mini' || msg.mode === 'float') {
      // Native mode changes dismiss a temporary mini-search panel as well.
      state.searchOpen = false
      state.searchQuery = ''
      state.searchIndex = 0
      state.nodesPopoverOpen = false
      state.mode = msg.mode
      lastMiniHeight = 0
    }
    if (typeof msg.pinned === 'boolean') state.pinned = msg.pinned
    if (['system', 'dark', 'light'].includes(msg.themePref)) state.themePref = msg.themePref
    render(sameMode)
    return
  }

  if (msg.type === 'openSearch') {
    openSearch()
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
    render(true)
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
    syncNotice()
    if (msg.ok && msg.message) showToast(msg.message)
    if (!msg.ok) showToast(state.inlineNotice.message, true)
  }
}

render(false)
postNative('ready')
