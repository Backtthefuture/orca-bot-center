// Browser frame controller for Bot Command Center HTML panel.
import {
  botKey,
  botOpenError,
  buildListChatsPayload,
  buildOpenChatPayload,
  buildOpenGroupChatPayload,
  createAvatarFetcher,
  createInitialPanelState,
  draftMemberships,
  escapeHtml,
  viewPreference,
  findPanelBot,
  getAllBotsFromSnapshot,
  getPinnedTargets,
  getVisibleSections,
  isSectionCollapsed,
  panelHits,
  pinnedBotIndex,
  pinnedGroupIndex,
  renderChatsDrawerHtml,
  renderHitsHtml,
  renderHomeHtml,
  renderHostOptionsHtml,
  renderManagerHtml,
  renderNeedsHtml,
  renderSectionsHtml,
  renderStatusPillsHtml,
  renderTabsHtml,
  renderWorkingHtml,
  roomKey,
  selectPanelWorkspace,
  toggleDraftMembership
} from './panel-core.js'

import { canOpenRoom, catalogNotices, findRoom, membershipIndex, roomHint } from '../float/web/membership.mjs'
import { buildOpenNeedRequest } from '../float/web/core.mjs'
import { defaultHit, findNeed, markSeen, moveHit, needTarget, staleNote, unseenKeys } from '../float/web/desk.mjs'

const STORAGE_VIEW_KEY = 'ui.viewMode'
// The companion window follows Orca's appearance through the worker.
const STORAGE_SCHEME_KEY = 'ui.colorScheme'
const STORAGE_COLLAPSED_KEY = 'ui.collapsedGroups'

const state = createInitialPanelState('list')
state.tab = 'home'

const elGridBtn = document.getElementById('gridBtn')
const elListBtn = document.getElementById('listBtn')
const elRefreshBtn = document.getElementById('refreshBtn')
const elFloatNotice = document.getElementById('floatNotice')
const elCatalogNotice = document.getElementById('catalogNotice')
const elFloatBtn = document.getElementById('floatBtn')
const elManagerBtn = document.getElementById('managerBtn')
const elSearchInput = document.getElementById('searchInput')
const elHostSelect = document.getElementById('hostSelect')
const elStatusPills = document.getElementById('statusPills')
const elDeskTabs = document.getElementById('deskTabs')
const elBotTools = document.getElementById('botTools')
const elPanelScroll = document.getElementById('panelScroll')
const elChatsDrawer = document.getElementById('chatsDrawer')
const elManagerDrawer = document.getElementById('managerDrawer')
const elManagerList = document.getElementById('managerList')
const elNewGroupIcon = document.getElementById('newGroupIcon')
const elNewGroupName = document.getElementById('newGroupName')
const elAddGroupBtn = document.getElementById('addGroupBtn')
const elSaveGroupsBtn = document.getElementById('saveGroupsBtn')
const elCloseManagerBtn = document.getElementById('closeManagerBtn')
const elToast = document.getElementById('toast')

let toastTimer = null
let connectTimer = null
let openSequence = 0
let focusedWorkspace
let contextMenuState = null

const CTX_ICONS = {
  pin: 'M14 3l7 7M13 4 6 9l-2-1-1 2 10 10 2-1-1-3 6-7M8.5 15.5 3 21',
  arrowUp: 'M12 19V5M5 12l7-7 7 7',
  copy: 'M9 9h10v10H9zM5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1',
  external: 'M14 5h5v5M10 14 19 5M19 14v5H5V5h5',
  down: 'M6 9l6 6 6-6',
  right: 'M9 6l6 6-6 6'
}

function ctxIcon(name) {
  return `<svg aria-hidden="true" class="ctx-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="${CTX_ICONS[name]}"/></svg>`
}

function closeContextMenu() {
  if (!contextMenuState) return
  contextMenuState = null
  const existing = document.getElementById('bccPanelContextMenu')
  if (existing) existing.remove()
}

async function copyText(text) {
  let copied = false
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text)
      copied = true
    } catch {
      // Fallback below
    }
  }
  if (!copied) {
    try {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.setAttribute('readonly', '')
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      copied = document.execCommand('copy')
      ta.remove()
    } catch {
      copied = false
    }
  }
  return copied
}

async function copyBotMention(bot) {
  if (!bot?.name) return
  const copied = await copyText(`@${bot.name} `)
  showToast(copied ? `已复制 @${bot.name}` : `复制失败，请手动输入 @${bot.name}`, !copied)
}

async function updatePinnedTarget(kind, key, action, label) {
  if (typeof orca === 'undefined' || !orca?.plugin || !key) return
  try {
    const res = await orca.plugin.request('bots.updatePinnedTarget', { kind, key, action })
    if (!res?.ok) {
      showToast(res?.message || '更新置顶失败，请稍后重试。', true)
      return
    }
    if (res.snapshot) {
      acceptSnapshot(res.snapshot)
      render()
    }
    if (action === 'pin') showToast(`已置顶「${label}」`)
    else if (action === 'unpin') showToast(`已取消置顶「${label}」`)
    else if (action === 'moveTop') showToast(`已将「${label}」移到置顶最前`)
  } catch (err) {
    showToast(`更新置顶失败：${err?.message || String(err)}`, true)
  }
}

function openContextMenu(kind, target, clientX, clientY) {
  closeContextMenu()
  const items = []
  if (kind === 'group') {
    const pinnedList = getPinnedTargets(state.snapshot).groups
    const pinIdx = pinnedGroupIndex(state.snapshot, target)
    const pinned = pinIdx >= 0
    const collapsed = isSectionCollapsed(state, target.id)
    items.push({ id: pinned ? 'unpin' : 'pin', label: pinned ? '取消置顶' : '置顶群组', icon: 'pin', primary: true })
    if (pinned && pinnedList.length >= 2 && pinIdx > 0) {
      items.push({ id: 'moveTop', label: '移到置顶最前', icon: 'arrowUp' })
    }
    items.push({ sep: true })
    if (canOpenRoom(target)) {
      items.push({ id: 'openGroup', label: '打开群工作区', icon: 'external' })
    }
    items.push({ id: 'toggleCollapse', label: collapsed ? '展开成员' : '收起成员', icon: collapsed ? 'down' : 'right' })
  } else {
    const pinnedList = getPinnedTargets(state.snapshot).bots
    const pinIdx = pinnedBotIndex(state.snapshot, target)
    const pinned = pinIdx >= 0
    items.push({ id: pinned ? 'unpin' : 'pin', label: pinned ? '取消置顶' : '置顶 Bot', icon: 'pin', primary: true })
    if (pinned && pinnedList.length >= 2 && pinIdx > 0) {
      items.push({ id: 'moveTop', label: '移到置顶最前', icon: 'arrowUp' })
    }
    items.push({ sep: true })
    items.push({ id: 'openBot', label: '打开主会话', icon: 'external' })
    items.push({ id: 'copyMention', label: '复制 @Bot名', icon: 'copy' })
  }

  contextMenuState = { kind, target }
  const menu = document.createElement('div')
  menu.id = 'bccPanelContextMenu'
  menu.className = 'ctx-menu'
  menu.setAttribute('role', 'menu')
  menu.innerHTML = items.map((item) => {
    if (item.sep) return '<div class="ctx-sep" role="separator"></div>'
    return `<button type="button" class="ctx-item${item.primary ? ' primary' : ''}" role="menuitem" data-ctx-action="${escapeHtml(item.id)}">${ctxIcon(item.icon)}<span>${escapeHtml(item.label)}</span></button>`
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
      if (action === 'pin' || action === 'unpin' || action === 'moveTop') {
        void updatePinnedTarget('group', roomKey(t), action, t.name)
      } else if (action === 'openGroup') {
        void openGroup(t)
      } else if (action === 'toggleCollapse') {
        const collapsedMap = state.search.trim() ? state.searchCollapsed : state.collapsed
        collapsedMap[t.id] = !isSectionCollapsed(state, t.id)
        if (collapsedMap === state.collapsed) persistCollapsed()
        render()
      }
    } else if (k === 'bot') {
      if (action === 'pin' || action === 'unpin' || action === 'moveTop') {
        void updatePinnedTarget('bot', botKey(t), action, t.name)
      } else if (action === 'openBot') {
        void openBot(t)
      } else if (action === 'copyMention') {
        void copyBotMention(t)
      }
    }
  })
}

function showToast(message, isError = false) {
  if (!elToast) return
  elToast.textContent = message
  elToast.classList.toggle('error', isError)
  elToast.classList.remove('hidden')
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    elToast.classList.add('hidden')
  }, 3200)
}

function persistCollapsed() {
  if (typeof orca === 'undefined' || !orca?.storage) return
  void orca.storage.set(STORAGE_COLLAPSED_KEY, { ...state.collapsed }).catch(() => {})
}

function persistView(view) {
  if (typeof orca === 'undefined' || !orca?.storage) return
  void orca.storage.set(STORAGE_VIEW_KEY, view).catch(() => {})
}

function botFromCard(card) {
  return findPanelBot(state.snapshot, card?.getAttribute('data-open-bot'), card?.getAttribute('data-bot-host'))
}

function handleGroupClick(target) {
  const blocked = target.closest('[data-room-hint]')
  if (blocked) {
    showToast(blocked.dataset.roomHint, true)
    return true
  }
  const button = target.closest('[data-open-group]')
  if (!button) return false
  const group = findRoom(state.snapshot, button.dataset.openGroup)
  if (group) void openGroup(group)
  else showToast('未找到对应的群组，请刷新后重试。', true)
  return true
}

function acceptSnapshot(snapshot) {
  if (snapshot?.avatarAssets && typeof snapshot.avatarAssets === 'object') {
    Object.assign(state.avatarCache, snapshot.avatarAssets)
  }
  state.snapshot = snapshot
  void loadAvatars(snapshot)
  const workspaceId = focusedWorkspace === undefined ? snapshot.activeWorkspaceId : focusedWorkspace
  if (workspaceId !== undefined) selectPanelWorkspace(state, workspaceId)
}

// Focus changes are independent of roster changes. Patch every occurrence
// without remounting the cards or disturbing the custom group editor.
function syncSelection() {
  if (!elPanelScroll) return
  for (const card of elPanelScroll.querySelectorAll('[data-open-bot]')) {
    card.classList.toggle('selected', card.dataset.openBot === state.selectedBotId &&
      card.dataset.botHost === state.selectedBotHost)
  }
  for (const button of elPanelScroll.querySelectorAll('[data-open-group]')) {
    button.closest('.group-header-a')?.classList.toggle('selected', button.dataset.openGroup === state.selectedGroupId)
  }
}

// Replace only placeholders. Preserve selection, scroll and unsaved inputs.
const loadAvatars = createAvatarFetcher(state.avatarCache, keys =>
  orca.plugin.request('bots.avatarAssets', { keys }), () => {
  for (const slot of document.querySelectorAll('[data-avatar-key]')) {
    const src = state.avatarCache[slot.dataset.avatarKey]
    if (!src) continue
    const image = document.createElement('img')
    image.className = slot.dataset.mini === 'true' ? 'mini-avatar-img' : 'avatar-img'
    image.alt = slot.dataset.alt
    image.src = src
    slot.replaceWith(image)
  }
})

function render() {
  closeContextMenu()
  elGridBtn?.classList.toggle('active', state.view === 'grid')
  elListBtn?.classList.toggle('active', state.view === 'list')
  elManagerBtn?.classList.toggle('active', state.managerOpen)

  if (elStatusPills) {
    const unavailable = state.snapshot?.rosterError ||
      (state.snapshot?.counts?.all === 0 && state.snapshot?.unreachableHosts?.length)
    elStatusPills.innerHTML = renderStatusPillsHtml(unavailable ? null : state.snapshot?.counts, state.statusFilter)
  }

  if (elCatalogNotice) {
    const notices = [staleNote(state.snapshot), ...catalogNotices(state.snapshot)].filter(Boolean)
    elCatalogNotice.classList.toggle('hidden', !notices.length)
    elCatalogNotice.innerHTML = notices.map(t => `<div title="${escapeHtml(t)}">${escapeHtml(t)}</div>`).join('')
  }

  if (elHostSelect) {
    const hostIds = new Set((state.snapshot?.hosts || []).map((h) => h.id))
    if (state.hostFilter !== 'all' && !hostIds.has(state.hostFilter)) {
      state.hostFilter = 'all'
    }
    elHostSelect.innerHTML = renderHostOptionsHtml(state.snapshot?.hosts || [], state.hostFilter)
  }

  if (elDeskTabs) elDeskTabs.innerHTML = renderTabsHtml(state)
  const searching = Boolean(state.search.trim())
  elBotTools?.classList.toggle('hidden', state.tab !== 'bots' || searching)

  if (elPanelScroll) {
    const top = elPanelScroll.scrollTop
    // An unreadable or empty roster has one explanation, whatever the view.
    const ready = state.snapshot && !state.snapshot.rosterError && state.snapshot.counts?.all > 0
    elPanelScroll.innerHTML = ready && searching ? renderHitsHtml(state)
      : ready && state.tab === 'home' ? renderHomeHtml(state)
      : ready && state.tab === 'needs' ? renderNeedsHtml(state)
      : ready && state.tab === 'working' ? renderWorkingHtml(state)
      : renderSectionsHtml(getVisibleSections(state.snapshot, state), state)
    elPanelScroll.scrollTop = top
  }

  if (elChatsDrawer) {
    if (state.expandedChatsBot) {
      elChatsDrawer.classList.remove('hidden')
      elChatsDrawer.innerHTML = renderChatsDrawerHtml(state)
    } else {
      elChatsDrawer.classList.add('hidden')
      elChatsDrawer.innerHTML = ''
    }
  }

  if (elManagerDrawer) {
    elManagerDrawer.classList.toggle('hidden', !state.managerOpen)
    if (state.managerOpen && elManagerList) {
      elManagerList.innerHTML = renderManagerHtml(
        state.draftGroups,
        getAllBotsFromSnapshot(state.snapshot),
        state.snapshot,
        state.avatarCache
      )
    }
  }
}

async function fetchSnapshot(force = false) {
  if (typeof orca === 'undefined' || !orca?.plugin) return
  elRefreshBtn?.classList.add('spinning')
  try {
    const snapshot = await orca.plugin.request('bots.snapshot', { force: Boolean(force) })
    acceptSnapshot(snapshot)
    state.loading = false
    if (!state.managerOpen) {
      state.draftGroups = (snapshot.customGroups || []).map((g) => ({ ...g, botIds: [...g.botIds] }))
    }
    render()
    state.connectFailures = 0
  } catch {
    // The worker may still be starting. Keep asking until there is a list, and
    // leave a list that is already on screen alone.
    state.connectFailures++
    if (!state.snapshot) {
      clearTimeout(connectTimer)
      connectTimer = setTimeout(() => { void fetchSnapshot(false) }, Math.min(500 * 2 ** state.connectFailures, 10_000))
      render()
    } else if (force) showToast('这次没有刷新成功，仍显示之前的名单。', true)
  } finally {
    elRefreshBtn?.classList.remove('spinning')
  }
}

async function openNeed(key) {
  const { bots, groups } = membershipIndex(state.snapshot)
  const target = needTarget(findNeed(state.snapshot, key), bots, groups)
  const request = buildOpenNeedRequest(target)
  if (!request.ok) return showToast(request.message, true)
  void setNeedSeen(key, true)
  if (target.kind === 'group') return openGroup(target.group)
  return openBot(target.bot, target.chatId, 'bot')
}

async function setNeedSeen(key, seen) {
  if (typeof orca === 'undefined') return
  const changed = markSeen(state.snapshot, key, seen)
  if (!changed.length) return
  state.undoSeen = Array.isArray(key) && seen ? changed : []
  render()
  const res = await orca.plugin.request('bots.markNeedSeen', Array.isArray(key) ? { keys: changed, seen } : { key, seen }).catch(() => null)
  if (!res?.ok) showToast(res?.message || '「看过」标记没有保存，请稍后重试。', true)
}

async function saveHostAlias(host) {
  const input = [...document.querySelectorAll('[data-host-alias]')].find(el => el.dataset.hostAlias === host)
  if (!input) return
  const res = await orca.plugin.request('bots.setHostAlias', { host, alias: input.value }).catch(() => null)
  if (!res?.ok) return showToast(res?.message || '名称没有保存成功，请重试。', true)
  if (res.snapshot) acceptSnapshot(res.snapshot)
  render()
  showToast(input.value.trim() ? '节点名称已保存' : '已恢复原来的节点名称')
}

async function openBot(bot, chatId, fallback) {
  const error = botOpenError(bot, chatId)
  if (error) {
    showToast(error, true)
    return
  }
  if (typeof orca === 'undefined' || !orca?.plugin) return
  const sequence = ++openSequence
  try {
    const payload = { ...buildOpenChatPayload(bot, chatId), ...(chatId && fallback ? { fallback } : {}) }
    const res = await orca.plugin.request('bots.openChat', payload)
    if (sequence !== openSequence) return
    if (!res?.ok) {
      showToast(res?.message || `无法打开「${bot.name}」的会话`, true)
      return
    }
    state.selectedBotId = bot.id
    state.selectedBotHost = bot.host
    state.selectedGroupId = null
    if (res.workspaceId) focusedWorkspace = res.workspaceId
    syncSelection()
    if (res.message) showToast(res.message)
  } catch (err) {
    if (sequence !== openSequence) return
    showToast(`打开会话失败：${err?.message || String(err)}`, true)
  }
}

async function openGroup(group) {
  if (!group || typeof orca === 'undefined' || !orca?.plugin) return
  if (!canOpenRoom(group)) return showToast(roomHint(group), true)
  const sequence = ++openSequence
  try {
    const payload = buildOpenGroupChatPayload(group)
    const res = await orca.plugin.request('bots.openGroupChat', payload)
    if (sequence !== openSequence) return
    if (res?.ok) {
      state.selectedGroupId = group.id
      state.selectedBotId = null
      state.selectedBotHost = null
      if (res.workspaceId) focusedWorkspace = res.workspaceId
      syncSelection()
    } else {
      showToast(res?.message || `无法打开「${group.name}」群聊`, true)
    }
  } catch (err) {
    if (sequence !== openSequence) return
    showToast(roomHint(group), true)
  }
}

async function toggleBotChats(bot) {
  if (!bot || typeof orca === 'undefined' || !orca?.plugin) return
  if (state.expandedChatsBot?.id === bot.id && state.expandedChatsBot.host === bot.host) {
    state.expandedChatsBot = null
    state.expandedChats = []
    state.expandedChatsError = ''
    render()
    return
  }

  state.expandedChatsBot = bot
  state.expandedChats = []
  state.expandedChatsError = ''
  state.expandedChatsLoading = true
  render()

  try {
    const payload = buildListChatsPayload(bot)
    const res = await orca.plugin.request('bots.listChats', payload)
    if (state.expandedChatsBot !== bot) return
    state.expandedChatsLoading = false
    if (res?.ok) {
      state.expandedChats = res.chats || []
    } else {
      state.expandedChatsError = res?.message || '拉取会话失败'
    }
  } catch {
    if (state.expandedChatsBot !== bot) return
    state.expandedChatsLoading = false
    state.expandedChatsError = '读取会话列表失败，请稍后刷新。'
  }
  render()
}

function openManager() {
  state.managerOpen = !state.managerOpen
  if (state.managerOpen) {
    state.draftGroups = draftMemberships(state.snapshot)
  }
  render()
}

async function saveDraftGroups() {
  if (typeof orca === 'undefined' || !orca?.plugin) return
  try {
    const cleaned = state.draftGroups
      .map((g) => ({
        id: g.id,
        name: (g.name || '').trim(),
        icon: (g.icon || '👥').trim() || '👥',
        botIds: [...g.botIds]
      }))
      .filter((g) => g.name.length > 0)

    const res = await orca.plugin.request('bots.saveCustomGroups', { groups: cleaned })
    if (!res?.ok || !res.snapshot) {
      showToast(res?.message || '无法确认自定义分组是否已保存，请刷新核对。', true)
      return
    }
    acceptSnapshot(res.snapshot)
    state.draftGroups = (res.snapshot.customGroups || []).map((g) => ({ ...g, botIds: [...g.botIds] }))
    state.managerOpen = false
    render()
    showToast('自定义分组已保存')
  } catch (err) {
    showToast(`保存自定义分组失败，${err?.message || String(err)}`, true)
  }
}

// Bind static UI listeners
elGridBtn?.addEventListener('click', () => {
  state.view = 'grid'
  persistView('grid')
  render()
})

elListBtn?.addEventListener('click', () => {
  state.view = 'list'
  persistView('list')
  render()
})

elRefreshBtn?.addEventListener('click', () => {
  void fetchSnapshot(true)
})

function showFloatStatus({ connected, phase, message, command }) {
  if (!elFloatBtn || !elFloatNotice) return
  const busy = phase === 'building' || phase === 'opening'
  elFloatBtn.classList.toggle('active', connected)
  elFloatBtn.disabled = busy
  elFloatBtn.textContent = phase === 'building' ? '构建中…' : phase === 'opening' ? '连接中…' : '小窗'
  elFloatBtn.title = message || (connected ? '小窗已打开，点击展开并置前' : '打开小窗，首次使用时按需在本机构建')
  elFloatNotice.classList.toggle('hidden', !message)
  elFloatNotice.classList.toggle('guide', Boolean(command))
  elFloatNotice.textContent = message || ''
  if (command) {
    const code = document.createElement('code')
    code.textContent = command
    const copy = document.createElement('button')
    copy.type = 'button'
    copy.textContent = '复制命令'
    copy.addEventListener('click', async () => {
      const copied = await copyText(command)
      showToast(copied ? '已复制，请粘贴到「终端」运行' : `请在「终端」手动输入 ${command}`, !copied)
    })
    elFloatNotice.append(code, copy)
  }
  if (phase === 'failed') {
    const retry = document.createElement('button')
    retry.textContent = '重试'
    retry.type = 'button'
    retry.addEventListener('click', openFloatWindow)
    elFloatNotice.append(retry)
  }
}

async function openFloatWindow() {
  if (typeof orca === 'undefined' || !orca?.plugin) return
  try {
    const res = await orca.plugin.request('bots.openFloatWindow')
    if (!res?.ok) showFloatStatus({ phase: 'failed', message: res?.message || '无法打开小窗' })
    else if (res.via === 'building') showFloatStatus(await orca.plugin.request('bots.floatWindowStatus'))
  } catch {
    showFloatStatus({ phase: 'failed', message: '无法连接到插件，请刷新后重试。' })
  }
}
elFloatBtn?.addEventListener('click', openFloatWindow)

elManagerBtn?.addEventListener('click', openManager)
elCloseManagerBtn?.addEventListener('click', () => {
  state.managerOpen = false
  render()
})

elAddGroupBtn?.addEventListener('click', () => {
  const name = (elNewGroupName?.value || '').trim()
  const icon = (elNewGroupIcon?.value || '👥').trim() || '👥'
  if (!name) {
    showToast('请输入群组名称', true)
    return
  }
  state.draftGroups.push({
    id: `group-${Date.now().toString(36)}`,
    name,
    icon,
    botIds: []
  })
  if (elNewGroupName) elNewGroupName.value = ''
  render()
})

elSaveGroupsBtn?.addEventListener('click', () => {
  void saveDraftGroups()
})

elSearchInput?.addEventListener('input', (e) => {
  state.search = e.target.value || ''
  state.searchCollapsed = {}
  state.searchIndex = defaultHit(panelHits(state), state.search)
  if (elPanelScroll) elPanelScroll.scrollTop = 0
  render()
})

elSearchInput?.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return
  if (e.key === 'Escape' && state.search) {
    e.preventDefault()
    elSearchInput.value = state.search = ''
    render()
    return
  }
  if (!state.search.trim()) return
  const hits = panelHits(state)
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault()
    // Follow the order on screen: rooms first, then private chats.
    const order = [...hits.keys()].sort((a, b) => Number(hits[a].kind === 'bot') - Number(hits[b].kind === 'bot') || a - b)
    state.searchIndex = order[moveHit(order.indexOf(state.searchIndex), order.length, e.key === 'ArrowDown' ? 1 : -1)] ?? -1
    render()
    elPanelScroll?.querySelector('.picked')?.scrollIntoView({ block: 'nearest' })
  } else if (e.key === 'Enter') {
    e.preventDefault()
    const hit = hits[state.searchIndex]
    if (!hit) document.getElementById('hitNote')?.classList.add('warn')
    else if (hit.bot) void openBot(findPanelBot(state.snapshot, hit.bot.id, hit.bot.host))
    else if (hit.group.source === 'custom') showToast('自定义分组没有群聊，请选其中的 Bot。', true)
    else void openGroup(hit.group)
  }
})

function handleDeskClick(e) {
  const tab = e.target.closest('[data-tab]')
  if (tab) {
    state.tab = tab.dataset.tab
    state.peekKey = null
    state.undoSeen = []
    state.search = ''
    if (elSearchInput) elSearchInput.value = ''
    render()
    if (elPanelScroll) elPanelScroll.scrollTop = 0
    return true
  }
  if (e.target.closest('[data-toggle-older]')) {
    state.olderOpen = !state.olderOpen
    render()
    return true
  }
  if (e.target.closest('[data-toggle-seen]')) {
    state.seenOpen = !state.seenOpen
    render()
    return true
  }
  if (e.target.closest('[data-seen-all]')) {
    void setNeedSeen(unseenKeys(state.snapshot, state.hostFilter), true)
    return true
  }
  if (e.target.closest('[data-undo-seen]')) {
    void setNeedSeen(state.undoSeen, false)
    return true
  }
  const seen = e.target.closest('[data-seen-need]')
  if (seen) {
    void setNeedSeen(seen.dataset.seenNeed, !findNeed(state.snapshot, seen.dataset.seenNeed)?.seen)
    return true
  }
  const need = e.target.closest('[data-open-need]')
  if (need) {
    void openNeed(need.dataset.openNeed)
    return true
  }
  const peek = e.target.closest('[data-peek]')
  if (peek) {
    togglePeek(peek.dataset.peek)
    return true
  }
  if (e.target.closest('[data-custom-hit]')) {
    showToast('自定义分组没有群聊，请选其中的 Bot。', true)
    return true
  }
  return false
}

function togglePeek(key) {
  state.peekKey = state.peekKey === key ? null : key
  render()
  for (const button of elPanelScroll?.querySelectorAll('[data-peek]') ?? []) {
    if (button.dataset.peek === key) { button.focus({ preventScroll: true }); break }
  }
}

elDeskTabs?.addEventListener('click', handleDeskClick)

document.addEventListener('keydown', (e) => {
  if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.target.closest('input, select, textarea')) return
  if (e.key === '/') {
    e.preventDefault()
    elSearchInput?.focus()
    elSearchInput?.select()
    return
  }
  // Space previews the focused row, Enter opens it.
  const row = e.target.closest('.dk-row')
  const eye = row?.querySelector(':scope > .dk-eye')
  if (!eye || e.target === eye) return
  if (e.key === ' ' && e.target.matches('.bot-row, [data-open-group]')) {
    e.preventDefault()
    togglePeek(eye.dataset.peek)
  } else if (e.key === 'Enter' && e.target.matches('.bot-row')) {
    e.preventDefault()
    void openBot(botFromCard(e.target))
  }
})

elHostSelect?.addEventListener('change', (e) => {
  state.hostFilter = e.target.value || 'all'
  render()
})

elStatusPills?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-status]')
  if (!btn) return
  state.statusFilter = btn.getAttribute('data-status') || 'all'
  render()
})

elPanelScroll?.addEventListener('contextmenu', (e) => {
  const botEl = e.target.closest('[data-open-bot]')
  if (botEl) {
    const bot = botFromCard(botEl)
    if (!bot) return
    e.preventDefault()
    openContextMenu('bot', bot, e.clientX, e.clientY)
    return
  }
  const grpHeader = e.target.closest('[data-ctx-group]')
  if (grpHeader) {
    const gid = grpHeader.getAttribute('data-ctx-group')
    const group = findRoom(state.snapshot, gid)
    if (!group) return
    e.preventDefault()
    openContextMenu('group', group, e.clientX, e.clientY)
  }
})

document.addEventListener('mousedown', (e) => {
  if (contextMenuState && !e.target.closest('#bccPanelContextMenu')) {
    closeContextMenu()
  }
})

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && contextMenuState) {
    e.preventDefault()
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

elPanelScroll?.addEventListener('click', (e) => {
  if (contextMenuState) closeContextMenu()
  if (handleDeskClick(e)) return
  const chatsBtn = e.target.closest('[data-chats-bot]')
  if (chatsBtn) {
    e.stopPropagation()
    const bot = botFromCard(chatsBtn.closest('[data-open-bot]'))
    if (bot) void toggleBotChats(bot)
    else showToast(botOpenError(bot), true)
    return
  }

  const toggleEl = e.target.closest('[data-toggle-group]')
  if (toggleEl) {
    e.stopPropagation()
    const gid = toggleEl.getAttribute('data-toggle-group')
    if (gid) {
      const collapsed = state.search.trim() ? state.searchCollapsed : state.collapsed
      collapsed[gid] = !isSectionCollapsed(state, gid)
      if (collapsed === state.collapsed) persistCollapsed()
      render()
    }
    return
  }

  if (handleGroupClick(e.target)) return

  const botEl = e.target.closest('[data-open-bot]')
  if (botEl) {
    void openBot(botFromCard(botEl))
  }
})

elChatsDrawer?.addEventListener('click', (e) => {
  if (e.target.closest('[data-close-chats]')) {
    state.expandedChatsBot = null
    state.expandedChats = []
    render()
    return
  }
  const item = e.target.closest('[data-open-chat-id]')
  if (item && state.expandedChatsBot) {
    const chatId = item.getAttribute('data-open-chat-id')
    if (!chatId?.trim()) return showToast('缺少目标会话 ID，请刷新会话列表。', true)
    void openBot(state.expandedChatsBot, chatId)
  }
})

elManagerList?.addEventListener('click', (e) => {
  const alias = e.target.closest('[data-save-alias]')
  if (alias) {
    void saveHostAlias(alias.dataset.saveAlias)
    return
  }
  if (handleGroupClick(e.target)) return
  const delBtn = e.target.closest('[data-mgr-delete]')
  if (delBtn) {
    const gid = delBtn.getAttribute('data-mgr-delete')
    state.draftGroups = state.draftGroups.filter((g) => g.id !== gid)
    render()
    return
  }
  const chip = e.target.closest('[data-mgr-toggle-bot]')
  if (chip) {
    const gid = chip.closest('[data-mgr-group]')?.getAttribute('data-mgr-group')
    toggleDraftMembership(state.draftGroups, gid, chip.getAttribute('data-mgr-toggle-bot'))
    render()
  }
})

elManagerList?.addEventListener('input', (e) => {
  const iconInput = e.target.closest('[data-mgr-icon]')
  if (iconInput) {
    const gid = iconInput.getAttribute('data-mgr-icon')
    const g = state.draftGroups.find((x) => x.id === gid)
    if (g) g.icon = iconInput.value
    return
  }
  const nameInput = e.target.closest('[data-mgr-name]')
  if (nameInput) {
    const gid = nameInput.getAttribute('data-mgr-name')
    const g = state.draftGroups.find((x) => x.id === gid)
    if (g) g.name = nameInput.value
  }
})

async function init() {
  render()
  if (typeof orca === 'undefined') return

  // Theme listener. Orca sets the class on <html> before any script runs.
  let savedScheme
  function saveScheme(colorScheme) {
    if ((colorScheme !== 'light' && colorScheme !== 'dark') || colorScheme === savedScheme) return
    savedScheme = colorScheme
    void orca.storage?.set(STORAGE_SCHEME_KEY, colorScheme).catch(() => { savedScheme = undefined })
  }
  const root = document.documentElement.classList
  saveScheme(orca.env?.theme?.colorScheme ?? (root.contains('light') ? 'light' : root.contains('dark') ? 'dark' : undefined))
  if (typeof orca.on === 'function') {
    orca.on('theme', ({ colorScheme }) => {
      document.documentElement.dataset.theme = colorScheme
      saveScheme(colorScheme)
    })
    orca.on('workspace.changed', ({ context }) => {
      focusedWorkspace = context?.workspaceId ?? null
      selectPanelWorkspace(state, focusedWorkspace)
      syncSelection()
    })
  }

  // Restore persisted UI state & defaultView setting
  try {
    const [savedView, savedCollapsed, defaultView] = await Promise.all([
      orca.storage.get(STORAGE_VIEW_KEY).catch(() => null),
      orca.storage.get(STORAGE_COLLAPSED_KEY).catch(() => null),
      orca.settings.get('defaultView').catch(() => 'list')
    ])
    state.view = viewPreference(savedView, defaultView)
    if (savedCollapsed && typeof savedCollapsed === 'object' && !Array.isArray(savedCollapsed)) {
      state.collapsed = { ...savedCollapsed }
    }
  } catch {
    // Ignore storage read failures.
  }

  // Listen for live worker pushes
  if (orca.plugin && typeof orca.plugin.on === 'function') {
    let receivedFloatStatus = false
    orca.plugin.on('bots.floatWindowChanged', (status) => {
      receivedFloatStatus = true
      showFloatStatus(status)
    })
    void orca.plugin.request('bots.floatWindowStatus').then((status) => {
      if (!receivedFloatStatus) showFloatStatus(status)
    }).catch(() => {})

    orca.plugin.on('bots.invalidated', () => { void fetchSnapshot(false) })
    orca.plugin.on('bots.updated', (snapshot) => {
      acceptSnapshot(snapshot)
      state.loading = false
      if (!state.managerOpen) {
        state.draftGroups = (snapshot.customGroups || []).map((g) => ({ ...g, botIds: [...g.botIds] }))
      }
      render()
    })
  }

  await fetchSnapshot(false)
}

void init()
