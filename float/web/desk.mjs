// Shared by the sidebar panel and the companion window: what is waiting for the
// owner, how a query matches, and the markup of the pieces both clients show.
// Pure functions only. Each client supplies avatars and handles the clicks.

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

// ---- Query matching -------------------------------------------------------

// The first character of every pinyin initial in ICU's Chinese collation. The
// engine already ships the table, so no dictionary has to be bundled.
const BOUNDS = [...'阿八嚓咑妸发旮哈丌咔垃呣拏喔妑七呥仨他穵夕丫帀']
const LETTERS = 'abcdefghjklmnopqrstwxyz'
const HAN = /\p{Script=Han}/u
let collator
const letters = new Map()

function initialOf(char) {
  if (letters.has(char)) return letters.get(char)
  if (collator === undefined) {
    const candidate = new Intl.Collator('zh-CN-u-co-pinyin')
    // An engine without this collation must not produce made-up matches.
    collator = BOUNDS.every((c, i) => !i || candidate.compare(BOUNDS[i - 1], c) < 0) ? candidate : null
  }
  let letter = ''
  if (collator) for (let i = BOUNDS.length - 1; i >= 0; i--) {
    if (collator.compare(char, BOUNDS[i]) >= 0) { letter = LETTERS[i]; break }
  }
  letters.set(char, letter)
  return letter
}

/** 「文档助手mini」 -> "wdzsmini" */
export function initialsOf(text) {
  let out = ''
  for (const char of String(text ?? '').toLowerCase()) {
    if (HAN.test(char)) out += initialOf(char)
    else if (/[a-z0-9]/.test(char)) out += char
  }
  return out
}

export function normalizeText(text) {
  return String(text ?? '').toLowerCase().normalize('NFKC').replace(/\s+/g, ' ').trim()
}

export function queryWords(query) {
  return normalizeText(query).split(' ').filter(Boolean)
}

// Every word has to match somewhere. Initials only apply to names: applied to
// descriptions, two letters would match almost everything.
export function matchesQuery(query, text, names = []) {
  const words = queryWords(query)
  if (!words.length) return true
  const haystack = normalizeText([text, ...names].join(' '))
  if (haystack.includes(words.join(' '))) return true
  let initials
  return words.every(word => {
    if (haystack.includes(word)) return true
    if (!/^[a-z0-9]{2,}$/.test(word)) return false
    initials ??= names.map(initialsOf)
    return initials.some(value => value.includes(word))
  })
}

// How well a name itself answers the query. 0 means it matched elsewhere.
export function nameScore(query, name) {
  const q = normalizeText(query)
  const value = normalizeText(name)
  if (!q) return 0
  if (value === q) return 100
  if (value.startsWith(q)) return 85
  if (value.includes(q)) return 70
  const words = queryWords(q)
  if (words.length > 1 && words.some(w => value.includes(w))) return 62
  if (words.length !== 1 || !/^[a-z0-9]{2,}$/.test(q)) return 0
  const initials = initialsOf(name)
  return initials.startsWith(q) ? 60 : initials.includes(q) ? 55 : 0
}

// Enter must never guess between two targets. Only a single hit, or the one
// target whose full name was typed, is selected in advance.
export function defaultHit(hits, query) {
  const q = normalizeText(query)
  if (!q || !hits.length) return -1
  if (hits.length === 1) return 0
  const exact = hits.flatMap((hit, i) => normalizeText(hit.title) === q ? [i] : [])
  return exact.length === 1 ? exact[0] : -1
}

export function moveHit(index, count, step) {
  if (!count) return -1
  if (index < 0) return step > 0 ? 0 : count - 1
  return (index + step + count) % count
}

// ---- Waiting for the owner ------------------------------------------------

export const RECENT_MS = 24 * 60 * 60 * 1000

export function ageText(at, now = Date.now()) {
  if (!Number.isFinite(at)) return ''
  const minutes = Math.max(0, Math.floor((now - at) / 60_000))
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟`
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小时`
  return `${Math.floor(minutes / 1440)} 天`
}

// Unseen questions of the last day form the queue and the number on the tab.
// Older ones, and those the owner has looked at, stay one click away. A mark
// never answers anything, so a seen question is folded, not dropped.
export function needsQueue(snapshot, { host = 'all', now = Date.now() } = {}) {
  const all = (snapshot?.needs?.items || []).filter(n => host === 'all' || n.host === host)
  const recent = []
  const older = []
  const seen = []
  for (const need of all) (need.seen ? seen : now - need.askedAt <= RECENT_MS ? recent : older).push(need)
  const latest = (a, b) => b.askedAt - a.askedAt
  recent.sort((a, b) => Number(!!a.stale) - Number(!!b.stale) || latest(a, b))
  older.sort(latest)
  seen.sort(latest)
  // A copy from an unreachable computer is shown, but nothing can be done there.
  return { recent, older, seen, open: recent.filter(n => !n.stale).length }
}

export function findNeed(snapshot, key) {
  return (snapshot?.needs?.items || []).find(n => n.key === key) || null
}

export function needsOf(snapshot, bot) {
  return (snapshot?.needs?.items || []).filter(n => n.host === (bot?.host || 'local') && n.botId === bot?.id)
}

/** Returns the keys that actually changed, which is what an undo has to restore. */
export function markSeen(snapshot, keys, seen) {
  const wanted = new Set([].concat(keys))
  const changed = (snapshot?.needs?.items || []).filter(n => wanted.has(n.key) && Boolean(n.seen) !== seen)
  for (const need of changed) need.seen = seen
  return changed.map(n => n.key)
}

/** Every unseen question under the current filter, the older ones included. */
export function unseenKeys(snapshot, host = 'all') {
  const { recent, older } = needsQueue(snapshot, { host })
  return [...recent, ...older].map(n => n.key)
}

export function needsTitle(snapshot, { host = 'all', undo = [] } = {}) {
  const count = unseenKeys(snapshot, host).length
  const button = undo.length
    ? `<button type="button" class="dk-act" data-undo-seen="1" title="恢复刚才标记的 ${undo.length} 件">撤销</button>`
    : count ? `<button type="button" class="dk-act" data-seen-all="1" title="把这里的 ${count} 件都标记为看过，包括更早的。不会替你回复">全部看过（${count}）</button>` : ''
  return `<div class="dk-title"><span>等你拍板</span>${button}</div>`
}

// Say what is on screen while the live list is missing. A read that failed a
// moment ago is already being repeated and is not worth a word.
export function staleNote(snapshot, now = Date.now()) {
  const stale = snapshot?.rosterStale
  if (!stale) return ''
  if (stale.starting) return '正在更新，先显示上次的名单…'
  if (stale.at === undefined) return '暂时读不到最新名单，显示的是上次保存的，正在自动重试。'
  return now - stale.at < 60_000 ? '' : `暂时读不到最新名单，显示的是 ${ageText(stale.at, now)}前的，正在自动重试。`
}

// ---- Tabs -----------------------------------------------------------------

export function deskTabs(counts, open, active) {
  const defs = [
    ['home', '总览', null], ['needs', '等我', open + (counts?.waiting ?? 0)],
    ['working', '工作中', counts?.working ?? 0], ['bots', 'Bot', counts?.all ?? 0]
  ]
  return `<nav class="dk-tabs" aria-label="指挥台视图">${defs.map(([id, label, count]) =>
    `<button type="button" class="dk-tab${id === active ? ' on' : ''}${id === 'needs' && count ? ' hot' : ''}" data-tab="${id}" aria-pressed="${id === active}">${label}${
      count === null ? '' : `<span>${counts ? count : '—'}</span>`}</button>`).join('')}</nav>`
}

export function siteChips(hosts, active) {
  if (hosts.length < 2) return ''
  return `<div class="dk-sites" role="group" aria-label="按节点筛选">${[{ id: 'all', label: '全部' }, ...hosts].map(h =>
    `<button type="button" class="dk-site${h.id === active ? ' on' : ''}" data-site="${escapeHtml(h.id)}" aria-pressed="${h.id === active}">${escapeHtml(h.label)}</button>`).join('')}</div>`
}

export function sectionTitle(label, note = '') {
  return `<div class="dk-title"><span>${escapeHtml(label)}</span>${note ? `<span>${escapeHtml(note)}</span>` : ''}</div>`
}

// ---- Question cards -------------------------------------------------------

export function renderNeed(need, { face = '', hostShort = '', now = Date.now(), compact = false } = {}) {
  const key = escapeHtml(need.key)
  const question = need.question || need.title
  const state = need.stale ? '离线缓存' : need.seen ? '看过' : ageText(need.askedAt, now)
  const options = (need.options || []).join(' / ')
  const more = need.decisions > 1 ? `共 ${need.decisions} 问` : ''
  const tip = [need.title, need.detail].filter(Boolean).join('\n')
  return `<div class="dk-need${need.seen ? ' seen' : ''}${need.stale ? ' stale' : ''}${compact ? ' compact' : ''}">
    <button type="button" class="dk-need-main" data-open-need="${key}" title="${escapeHtml(tip)}">
      ${face}
      <span class="dk-body">
        <span class="dk-line"><b>${escapeHtml(need.botName)}</b>${hostShort ? `<i class="dk-host">${escapeHtml(hostShort)}</i>` : ''}<time>${escapeHtml(state)}</time></span>
        <span class="dk-q">${escapeHtml(question)}</span>
        ${need.roomName ? `<span class="dk-sub">群聊「${escapeHtml(need.roomName)}」${need.groupId ? '' : '（找不到了）'}</span>` : ''}
        ${!compact && question !== need.title ? `<span class="dk-sub">${escapeHtml(need.title)}</span>` : ''}
        ${!compact && (options || more) ? `<span class="dk-sub">${escapeHtml([more, options && '可选 ' + options].filter(Boolean).join(' · '))}</span>` : ''}
      </span>
    </button>
    <button type="button" class="dk-seen" data-seen-need="${key}" title="${need.seen ? '恢复为未看' : '只标记看过，不会替你回复'}">${need.seen ? '恢复' : '看过'}</button>
  </div>`
}

export function renderNeeds(snapshot, options) {
  const { limit = Infinity, older: showOlder = false, seenOpen = false, host = 'all', now = Date.now(), draw } = options
  const { recent, older, seen } = needsQueue(snapshot, { host, now })
  const compact = limit !== Infinity
  const shown = recent.slice(0, limit)
  let html = shown.map(n => draw(n, compact)).join('')
  const failed = (snapshot?.needs?.failedHosts || []).filter(h => host === 'all' || h === host)
  if (failed.length) {
    const names = failed.map(id => snapshot.hosts?.find(h => h.id === id)?.label || id).join('、')
    html += `<div class="dk-hint">${escapeHtml(names)} 有部分事项没读到，稍后自动重试。</div>`
  }
  if (compact) {
    if (recent.length + older.length > shown.length) {
      html += `<button type="button" class="dk-more" data-tab="needs">${recent.length > shown.length ? `还有 ${recent.length - shown.length} 件，` : ''}查看全部 ${recent.length + older.length} 件</button>`
    }
    return html
  }
  if (!recent.length) {
    html += `<div class="dk-hint">${!snapshot?.needs ? '正在读取各个 Bot 的提问…' : seen.length && !older.length ? '都看过了。' : '最近 24 小时没有新的问题。'}</div>`
  }
  if (older.length) {
    html += `<button type="button" class="dk-more" data-toggle-older="1" aria-expanded="${showOlder}">${showOlder ? '收起' : '展开'}更早的 ${older.length} 件</button>`
    if (showOlder) html += older.map(n => draw(n, true)).join('')
  }
  if (seen.length) {
    html += `<button type="button" class="dk-more mut" data-toggle-seen="1" aria-expanded="${seenOpen}">${seenOpen ? '收起' : '展开'}看过、还没回复的 ${seen.length} 件</button>`
    if (seenOpen) html += seen.map(n => draw(n, true)).join('')
  }
  return html
}

// ---- Inline preview -------------------------------------------------------

// Read what a Bot last said without leaving the current chat.
export function renderPeek(target, { kind, needs = [] } = {}) {
  const rows = []
  if (kind === 'group') {
    if (target.latestPreview) rows.push([target.latestAuthor || '最近', target.latestPreview])
    if (target.bots?.length) rows.push(['成员', target.bots.map(b => b.name).join('、')])
    if (target.source === 'db') rows.push(['加人', '进群后，在 Orca 的「群组设置」中添加 Bot，再回来刷新。'])
  } else {
    if (target.lastAsked) rows.push(['问', target.lastAsked])
    if (target.lastSaid) rows.push(['答', target.lastSaid])
    if (target.specialty) rows.push(['职责', target.specialty])
    if (target.groupNames?.length) rows.push(['群组', target.groupNames.join('、')])
  }
  const asks = needs.slice(0, 3).map(n =>
    `<button type="button" class="dk-ask" data-open-need="${escapeHtml(n.key)}">${escapeHtml(n.question || n.title)}</button>`).join('')
  return `<div class="dk-peek">${rows.map(([label, text]) =>
    `<div><b>${escapeHtml(label)}</b><span>${escapeHtml(text)}</span></div>`).join('')}${
    asks ? `<div><b>等你</b><span>${asks}${needs.length > 3 ? `<em>另有 ${needs.length - 3} 件</em>` : ''}</span></div>` : ''}${
    !rows.length && !asks ? '<div><span>还没有可预览的内容。</span></div>' : ''}</div>`
}

const EYE = '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Zm13 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z"/></svg>'

export function peekButton(key, open, name) {
  return `<button type="button" class="dk-eye${open ? ' on' : ''}" data-peek="${escapeHtml(key)}" aria-expanded="${open}" aria-label="${open ? '收起' : '预览'}${escapeHtml(name)}" title="${open ? '收起预览' : '预览，不切换会话'}">${EYE}</button>`
}

// ---- Opening a question ---------------------------------------------------

// A question asked in a shared room belongs to that room. Otherwise open the
// chat it was asked in; the worker falls back to the Bot when that has closed.
export function needTarget(need, bots, groups) {
  if (!need) return null
  if (need.groupId) {
    const rooms = groups.filter(g => g.id === need.groupId)
    return rooms.length === 1 ? { kind: 'group', group: rooms[0] } : null
  }
  // Never answer a room's question in one member's private chat.
  if (need.roomName) return { kind: 'lost', roomName: need.roomName, botName: need.botName }
  const matches = bots.filter(b => b.host === need.host && b.id === need.botId)
  if (matches.length !== 1) return null
  return { kind: 'bot', bot: matches[0], ...(need.chatId && !need.home ? { chatId: need.chatId } : {}) }
}
