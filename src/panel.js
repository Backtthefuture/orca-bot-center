// Browser frame controller for Bot Command Center HTML panel.
import {
  botOpenError,
  buildListChatsPayload,
  buildOpenChatPayload,
  buildOpenGroupChatPayload,
  createInitialPanelState,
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

const STORAGE_VIEW_KEY = 'ui.viewMode'
const STORAGE_COLLAPSED_KEY = 'ui.collapsedGroups'

const state = createInitialPanelState('grid')

const elGridBtn = document.getElementById('gridBtn')
const elListBtn = document.getElementById('listBtn')
const elRefreshBtn = document.getElementById('refreshBtn')
const elFloatBtn = document.getElementById('floatBtn')
const elManagerBtn = document.getElementById('managerBtn')
const elSearchInput = document.getElementById('searchInput')
const elHostSelect = document.getElementById('hostSelect')
const elStatusPills = document.getElementById('statusPills')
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
let openSequence = 0
let focusedWorkspace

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

function findGroupById(groupId) {
  return (state.snapshot?.groups || state.snapshot?.teams || []).find((g) => g.id === groupId) || null
}

function handleGroupClick(target) {
  const button = target.closest('[data-open-group]')
  if (!button) return false
  const group = findGroupById(button.dataset.openGroup)
  if (group) void openGroup(group)
  else showToast('未找到对应的群组，请刷新后重试。', true)
  return true
}

function acceptSnapshot(snapshot) {
  if (snapshot?.avatarAssets && typeof snapshot.avatarAssets === 'object') {
    Object.assign(state.avatarCache, snapshot.avatarAssets)
  }
  state.snapshot = snapshot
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

function hasMissingAvatarAssets(snapshot) {
  const allBots = getAllBotsFromSnapshot(snapshot)
  for (const bot of allBots) {
    if (bot.avatarKey && !snapshot?.avatarAssets?.[bot.avatarKey] && !state.avatarCache[bot.avatarKey]) {
      return true
    }
  }
  return false
}

function render() {
  elGridBtn?.classList.toggle('active', state.view === 'grid')
  elListBtn?.classList.toggle('active', state.view === 'list')
  elManagerBtn?.classList.toggle('active', state.managerOpen)

  if (elStatusPills) {
    const unavailable = state.snapshot?.rosterError ||
      (state.snapshot?.counts?.all === 0 && state.snapshot?.unreachableHosts?.length)
    elStatusPills.innerHTML = renderStatusPillsHtml(unavailable ? null : state.snapshot?.counts, state.statusFilter)
  }

  if (elHostSelect) {
    const hostIds = new Set((state.snapshot?.hosts || []).map((h) => h.id))
    if (state.hostFilter !== 'all' && !hostIds.has(state.hostFilter)) {
      state.hostFilter = 'all'
    }
    elHostSelect.innerHTML = renderHostOptionsHtml(state.snapshot?.hosts || [], state.hostFilter)
  }

  if (elPanelScroll) {
    const sections = getVisibleSections(state.snapshot, state)
    elPanelScroll.innerHTML = renderSectionsHtml(sections, state)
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
  } catch {
    state.loading = false
    render()
    if (state.snapshot) showToast('读取 Bot 列表失败，请稍后刷新。', true)
  } finally {
    elRefreshBtn?.classList.remove('spinning')
  }
}

async function openBot(bot, chatId) {
  const error = botOpenError(bot, chatId)
  if (error) {
    showToast(error, true)
    return
  }
  if (typeof orca === 'undefined' || !orca?.plugin) return
  const sequence = ++openSequence
  try {
    const payload = buildOpenChatPayload(bot, chatId)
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
    showToast(`打开群聊失败：${err?.message || String(err)}`, true)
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
    state.draftGroups = (state.snapshot?.customGroups || []).map((g) => ({
      ...g,
      botIds: [...g.botIds]
    }))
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

function showFloatStatus({ connected }) {
  if (!elFloatBtn) return
  elFloatBtn.classList.toggle('active', connected)
  elFloatBtn.title = connected ? '小窗已打开，点击展开并置前' : '打开并展开小窗'
}

elFloatBtn?.addEventListener('click', async () => {
  if (typeof orca === 'undefined' || !orca?.plugin) return
  try {
    const res = await orca.plugin.request('bots.openFloatWindow')
    if (!res?.ok) {
      showToast(res?.message || '无法打开小窗', true)
    }
  } catch (err) {
    showToast(`打开小窗失败：${err?.message || String(err)}`, true)
  }
})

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
  render()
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

elPanelScroll?.addEventListener('click', (e) => {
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
      collapsed[gid] = !collapsed[gid]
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

  // Theme listener
  if (typeof orca.on === 'function') {
    orca.on('theme', ({ colorScheme }) => {
      document.documentElement.dataset.theme = colorScheme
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
      orca.settings.get('defaultView').catch(() => 'grid')
    ])
    if (savedView === 'grid' || savedView === 'list') {
      state.view = savedView
    } else if (defaultView === 'grid' || defaultView === 'list') {
      state.view = defaultView
    }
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

    orca.plugin.on('bots.updated', (snapshot) => {
      acceptSnapshot(snapshot)
      state.loading = false
      if (!state.managerOpen) {
        state.draftGroups = (snapshot.customGroups || []).map((g) => ({ ...g, botIds: [...g.botIds] }))
      }
      render()
      if (hasMissingAvatarAssets(snapshot)) {
        void fetchSnapshot(false)
      }
    })
  }

  await fetchSnapshot(false)
}

void init()
