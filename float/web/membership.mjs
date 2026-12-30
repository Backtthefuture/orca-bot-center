// Both HTML clients receive JSON copies of the same Bot in different rooms.
// Index each immutable snapshot once, keeping room order and Bot identity separate.
export function botKey(bot) {
  return `${bot?.host || 'local'}::${bot?.id || bot?.name || ''}`
}

export function shortHostBadge(name) {
  const label = String(name || '远端').trim()
  const ip = label.match(/^\d+\.\d+\.\d+\.(\d+)$/)
  if (ip) return '.' + ip[1]
  return label.replace(/^Mac(?:Book)?\s+(Studio|Mini|Air|Pro)$/i, '$1')
}

export function hostBadges(hosts) {
  const labels = new Map()
  const used = new Set()
  for (const { id, label } of [...hosts].sort((a, b) => a.id.localeCompare(b.id))) {
    const base = shortHostBadge(label)
    const collisions = hosts.filter(h => shortHostBadge(h.label).toLowerCase() === base.toLowerCase())
    let short = collisions.length === 1 ? base : label
    if (collisions.filter(h => h.label === label).length > 1) short = `${base}·${id.slice(-4)}`
    let i = 1
    while (used.has(short.toLowerCase())) short = `${base}·${++i}`
    used.add(short.toLowerCase())
    labels.set(id, short)
  }
  return labels
}

// Preserve the full, searchable display name. Duplicate names also need
// their disambiguator in tooltips, search subtitles and node selectors.
export function hostTitles(hosts, badges = hostBadges(hosts)) {
  return new Map(hosts.map(h => [h.id,
    hosts.some(other => other.id !== h.id && other.label === h.label)
      ? h.label + '（' + badges.get(h.id) + '）'
      : h.label]))
}

export const catalogText = {
  ready: '已同步', empty: '无群', syncing: '等待同步', unreachable: '不可达', unsupported: '版本受限'
}

// The worker words each line once. Both clients show exactly the same text.
export function catalogNotices(snapshot) {
  return (snapshot?.hosts || []).map(h => h.catalogNotice).filter(t => typeof t === 'string' && t)
}

export function roomKey(g) {
  const host = g?.host || 'local'
  if (g?.source !== 'db' || host === 'local') return g?.id
  if (!g.groupId && g.id?.startsWith('["room",')) return g.id
  return JSON.stringify(['room', host, g.groupId || g.id?.replace(/^db:/, '')])
}

export function canOpenRoom(g) {
  const folder = g?.folderWorkspaceId?.replace(/^folder:/, '')
  const room = g?.groupId || g?.id?.replace(/^db:/, '')
  if (g?.source !== 'db' || !room || !folder || !/^[a-zA-Z0-9_-]+$/.test(folder) ||
    [room, folder].some(id => /^(?:chat:)?bot-group-member-/.test(id)) || g.canOpenGroupChat === false ||
    g.hostUnreachable || (g.catalogStatus && g.catalogStatus !== 'ready') ||
    (g.freshUntil != null && g.freshUntil <= Date.now())) return false
  return !g.host || g.host === 'local' ||
    (g.canOpenGroupChat === true && g.catalogStatus === 'ready' && g.freshUntil > Date.now())
}

export function roomHint(g) {
  return `群工作区暂不可用，请从 Orca 左侧「${g?.hostLabel || g?.host || '本机'}」打开「${g?.name || '对应群组'}」。`
}

export function findRoom(snapshot, id) {
  const groups = membershipIndex(snapshot).groups.filter(g => g.id === id)
  return groups.length === 1 ? groups[0] : null
}

function normalizePinList(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  const seen = new Set()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

export function getPinnedTargets(snapshot) {
  const raw = snapshot?.pinnedTargets
  if (!raw || typeof raw !== 'object') return { groups: [], bots: [] }
  return {
    groups: normalizePinList(raw.groups),
    bots: normalizePinList(raw.bots)
  }
}

export function pinnedGroupIndex(snapshot, group) {
  if (!snapshot || !group) return -1
  const key = roomKey(group)
  if (!key) return -1
  return getPinnedTargets(snapshot).groups.indexOf(key)
}

export function pinnedBotIndex(snapshot, bot) {
  if (!snapshot || !bot) return -1
  const key = botKey(bot)
  if (!key) return -1
  return getPinnedTargets(snapshot).bots.indexOf(key)
}

export function isGroupPinned(snapshot, group) {
  return pinnedGroupIndex(snapshot, group) >= 0
}

export function isBotPinned(snapshot, bot) {
  return pinnedBotIndex(snapshot, bot) >= 0
}

export function comparePinnedOrder(indexA, indexB) {
  const aPinned = indexA >= 0
  const bPinned = indexB >= 0
  if (aPinned && bPinned) return indexA - indexB
  if (aPinned) return -1
  if (bPinned) return 1
  return 0
}

const indexes = new WeakMap()

export function membershipIndex(snapshot) {
  if (!snapshot) return { groups: [], bots: [], soloBots: [], byKey: new Map() }
  if (indexes.has(snapshot)) return indexes.get(snapshot)

  const source = snapshot.groups || snapshot.teams || []
  const hosts = snapshot.hosts || []
  const short = hostBadges(hosts)
  const titles = hostTitles(hosts, short)
  const groups = source.map(group => {
    const host = group.host || 'local'
    const node = hosts.find(h => h.id === host)
    const hostLabel = titles.get(host) || group.hostLabel || (host === 'local' ? '本机' : host)
    return { ...group, id: roomKey(group), hostLabel, hostShort: short.get(host) || shortHostBadge(hostLabel),
      hostUnreachable: group.hostUnreachable || node?.unreachable || snapshot.unreachableHosts?.includes(host),
      catalogStatus: group.catalogStatus || node?.catalogStatus, bots: [] }
  })
  const byKey = new Map()
  function remember(bot) {
    const key = botKey(bot)
    if (!byKey.has(key)) {
      byKey.set(key, { bot, groups: new Set(), ids: new Set(), names: new Set(), ambiguous: false })
    }
    const entry = byKey.get(key)
    if (entry.bot.name !== bot.name || (entry.bot.folderWorkspaceId && bot.folderWorkspaceId &&
      entry.bot.folderWorkspaceId !== bot.folderWorkspaceId)) entry.ambiguous = true
    for (const id of bot.groupIds || []) entry.ids.add(id)
    for (const name of bot.groupNames || []) entry.names.add(name)
    return entry
  }

  function link(entry, group) {
    if (!group || entry.groups.has(group)) return
    entry.groups.add(group)
    group.bots.push({ ...entry.bot, hostLabel: titles.get(entry.bot.host) || entry.bot.hostLabel,
      hostShort: short.get(entry.bot.host) || shortHostBadge(entry.bot.hostLabel || entry.bot.host) })
  }

  source.forEach((group, i) => {
    for (const bot of group.bots || []) link(remember(bot), groups[i])
  })
  for (const bot of snapshot.bots || []) remember(bot)
  for (const bot of snapshot.soloBots || []) {
    const entry = remember(bot)
    if (entry.inSolo) entry.ambiguous = true
    entry.inSolo = true
  }

  // Older and compact snapshots may carry only group.botIds or bot.groupIds.
  // Bare IDs / titles are used only when they resolve to a single target.
  const entries = [...byKey.values()]
  source.forEach((group, i) => {
    if (group.bots?.length) return
    for (const id of group.botIds || []) {
      const matches = entries.filter(({ bot }) => JSON.stringify([bot.host, bot.id]) === id ||
        (bot.id === id && (group.source !== 'db' || (group.host || 'local') === (bot.host || 'local'))))
      if (matches.length === 1) link(matches[0], groups[i])
    }
  })
  const bots = []
  const soloBots = []
  for (const entry of entries) {
    const { bot, ids, names } = entry
    // A legacy groupId only names one room. A list of titles may name more.
    if (!ids.size && !entry.groups.size && !names.size && bot.groupId) ids.add(bot.groupId)
    for (const id of ids) {
      if ([...entry.groups].some(group => group.id === id)) continue
      const matches = groups.filter(group => {
        if (group.source !== 'db') return group.id === id
        // Old db:<raw> IDs are relative to the Bot's host. Only a scoped
        // room ID or the room's explicit roster can link across computers.
        if (group.id === id && group.id.startsWith('["room",')) return true
        if ((group.host || 'local') !== (bot.host || 'local')) return false
        return group.id === id || group.groupId === id || (!!group.groupId && 'db:' + group.groupId === id)
      })
      if (matches.length === 1) link(entry, matches[0])
    }
    if (!ids.size) {
      for (const name of names) {
        const matches = groups.filter(group => group.name === name &&
          (group.source !== 'db' || (group.host || 'local') === (bot.host || 'local')))
        if (matches.length === 1) link(entry, matches[0])
      }
    }
    for (const group of entry.groups) {
      ids.add(group.id)
      names.add(group.name)
    }
    const displayGroups = [...entry.groups].map(g => g.source === 'db' && (g.host !== 'local' && g.host ||
      groups.some(other => other !== g && other.name === g.name)) ? `${g.name}（${g.hostShort}）` : g.name)
    entry.labels = displayGroups
    const item = { ...bot, hostLabel: titles.get(bot.host) || bot.hostLabel,
      hostShort: short.get(bot.host) || shortHostBadge(bot.hostLabel || bot.host),
      groupIds: entry.groups.size ? [...entry.groups].map(g => g.id) : [...ids],
      groupNames: displayGroups.length ? displayGroups : [...names] }
    bots.push(item)
    if (!entry.groups.size && !bot.groupIds?.length && !names.size) soloBots.push(item)
  }
  // The desktop opens bare folder selectors. Ambiguity must also clear
  // highlighting and disabled actions on both clients (including old data).
  const folders = new Map()
  for (const item of [...groups, ...bots]) {
    const key = item.folderWorkspaceId?.replace(/^folder:/, '')
    if (key) folders.set(key, (folders.get(key) || 0) + 1)
  }
  for (const g of groups) {
    if (folders.get(g.folderWorkspaceId?.replace(/^folder:/, '')) > 1 || groups.some(other => other !== g && other.id === g.id)) {
      g.canOpenGroupChat = false
      g.ambiguousWorkspace = true
    }
  }
  for (const bot of [...bots, ...groups.flatMap(g => g.bots)]) {
    if (folders.get(bot.folderWorkspaceId?.replace(/^folder:/, '')) > 1) bot.ambiguousWorkspace = true
  }
  const index = { groups, bots, soloBots, byKey }
  indexes.set(snapshot, index)
  return index
}
