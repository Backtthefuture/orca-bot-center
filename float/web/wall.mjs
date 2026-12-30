// The wall of frequent Bots: fixed places, state on the portrait, one strip that
// says who the pointer is on. Pure functions only. app.js draws and handles input.
import { botKey, getAllBots, getGroups, getPinnedTargets, isBotPinned, plainLine } from './core.mjs'
import { ageText, escapeHtml, needsQueue } from './desk.mjs'

export const WALL_NAME_MAX = 12

// ---- Short names ----------------------------------------------------------

// About four Chinese characters fit under a portrait.
const NAME_WIDTH = 4.4
const HAN = /\p{Script=Han}/u
const LEADING = /^(?:\d+\s*[年月](?=.{2})|[和从给把用跟与为])/u
const TRAILING = /(?:[\s\-_·]*(?:bot|mini|studio)|[\s\-_·]+)$/iu
let segmenter

function widthOf(text) {
  let width = 0
  for (const char of text) width += HAN.test(char) ? 1 : /[A-Z0-9]/.test(char) ? 0.65 : char === ' ' ? 0.3 : 0.55
  return width
}

function wordsOf(text) {
  if (segmenter === undefined) segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'word' }) : null
  return segmenter ? Array.from(segmenter.segment(text), s => s.segment) : Array.from(text)
}

function coreName(name) {
  let core = String(name ?? '').trim()
  for (const [pattern, times] of [[TRAILING, 3], [LEADING, 2]]) {
    for (let i = 0; i < times; i++) {
      const next = core.replace(pattern, '')
      if (next === core || widthOf(next) < 1.5) break
      core = next
    }
  }
  return core
}

function take(words) {
  let out = ''
  for (const word of words) {
    if (widthOf(out + word) > NAME_WIDTH) break
    out += word
  }
  return out
}

const tidyEnds = (text) => text.replace(/^[\s\-_·的与和]+|[\s\-_·的与和到]+$/gu, '')

function cut(text) {
  return take(Array.from(text))
}

function headName(name) {
  const core = coreName(name)
  const head = tidyEnds(take(wordsOf(core)))
  if (widthOf(head) >= 2 || head === core) return head
  return tailName(name) || cut(core)
}

function tailName(name) {
  const words = wordsOf(coreName(name))
  const kept = []
  while (words.length && widthOf([words.at(-1), ...kept].join('')) <= NAME_WIDTH) kept.unshift(words.pop())
  return tidyEnds(kept.join('')) || cut(coreName(name))
}

/** Short names by Bot key. The start of a name, unless another Bot starts the same way. */
export function shortNames(bots, custom = {}) {
  const heads = bots.map(b => headName(b.name))
  const uses = new Map()
  for (const head of heads) uses.set(head, (uses.get(head) || 0) + 1)
  return new Map(bots.map((bot, i) => [botKey(bot), custom[botKey(bot)] ||
    (uses.get(heads[i]) > 1 ? tailName(bot.name) : heads[i]) || cut(String(bot.name ?? ''))]))
}

// ---- What is on the wall --------------------------------------------------

/** The same rule as the worker, so a drop shows at once. */
export function placeKey(keys, key, before) {
  if (key === before) return [...keys]
  const next = keys.filter(k => k !== key)
  const at = before ? next.indexOf(before) : -1
  next.splice(at < 0 ? next.length : at, 0, key)
  return next
}

function hostIsCurrent(snapshot, host) {
  if (host === 'local') return !snapshot.rosterError && !snapshot.rosterStale
  const node = (snapshot.hosts || []).find(h => h.id === host)
  return node?.rosterStatus === 'ready' && !node.unreachable && !snapshot.unreachableHosts?.includes(host)
}

/** Questions the owner has not looked at, by who asked. A room's question belongs to the room. */
function askedBy(queue) {
  const bots = new Map()
  const groups = new Map()
  for (const need of queue.recent) {
    if (need.stale) continue
    const [map, key] = need.groupId ? [groups, need.groupId] : need.roomName ? [null] : [bots, `${need.host}::${need.botId}`]
    if (map) map.set(key, [...(map.get(key) || []), need])
  }
  return { bots, groups }
}

export function wallView(snapshot, now = Date.now()) {
  const all = getAllBots(snapshot)
  const byKey = new Map(all.map(b => [botKey(b), b]))
  const targets = getPinnedTargets(snapshot)
  const names = shortNames(all, snapshot?.pinnedTargets?.names || {})
  const asked = askedBy(needsQueue(snapshot, { now }))
  // An unread computer leaves a hole instead of moving everyone behind it.
  // Only a Bot that a current roster no longer lists is really gone.
  const slots = targets.bots.flatMap(key => byKey.has(key) ? [{ key, bot: byKey.get(key) }]
    : hostIsCurrent(snapshot, key.split('::')[0]) ? [] : [{ key, bot: null }])
  const rank = (bot) => bot.status === 'waiting' || asked.bots.has(botKey(bot)) ? 2 : bot.status === 'working' ? 1 : 0
  const recent = all.filter(b => !isBotPinned(snapshot, b)).sort((a, b) => rank(b) - rank(a) ||
    (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) || String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN'))
  return { slots, names, asked, recent, urgentCount: recent.filter(b => rank(b) === 2).length, groups: getGroups(snapshot),
    columns: slots.length > 16 ? 5 : 4 }
}

/** waiting | working | unread | paused | offline | idle, in that order of importance. */
export function botTone(bot, needs = []) {
  if (!bot || bot.hostUnreachable) return 'offline'
  if (bot.status === 'waiting' || needs.length) return 'waiting'
  if (bot.status === 'working') return 'working'
  if (bot.unread) return 'unread'
  return bot.status === 'paused' ? 'paused' : 'idle'
}

const since = (at, now) => { const text = ageText(at, now); return text && text !== '刚刚' ? `${text}前` : text }

/** One Bot in the strip: full name, state and the last thing worth knowing. */
export function describeBot(bot, needs = [], { current = false, now = Date.now() } = {}) {
  const tone = botTone(bot, needs)
  if (!bot) return { tone, title: '暂时读不到', state: '节点离线', line: '那台电脑连上后会自动恢复，位置给它留着' }
  const state = tone === 'waiting' ? (needs.length ? `等你 ${ageText(needs[0].askedAt, now)}` : '等你确认')
    : tone === 'working' ? '工作中' : tone === 'offline' ? '节点离线' : current ? '当前' : tone === 'unread' ? '新回复'
      : tone === 'paused' ? '已暂停' : since(bot.lastActivityAt, now) || '空闲'
  const line = plainLine(needs[0]?.question || needs[0]?.title || (bot.status === 'waiting' && bot.activeSessionTitle) ||
    bot.lastSaid || bot.activeSessionTitle || bot.specialty) || '还没有对话'
  return { tone, title: bot.name, state, line }
}

export function describeGroup(group, needs = [], now = Date.now()) {
  const members = group.bots || []
  const working = members.filter(b => b.status === 'working').length
  const tone = needs.length ? 'waiting' : working ? 'working' : 'idle'
  return { tone, title: group.name,
    state: needs.length ? `等你 ${ageText(needs[0].askedAt, now)}` : working ? `${working} 位在工作` : `${members.length} 位成员`,
    line: plainLine(needs[0]?.question || needs[0]?.title || group.latestPreview) || members.map(b => b.name).join('、') || '还没有消息' }
}

/** What the strip says while the pointer is elsewhere: the one thing to deal with next. */
export function mostUrgent(snapshot, now = Date.now()) {
  const stopped = getAllBots(snapshot).filter(b => b.status === 'waiting' && !b.hostUnreachable)
    .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))[0]
  if (stopped) return { bot: stopped }
  const need = needsQueue(snapshot, { now }).recent.find(n => !n.stale)
  return need ? { need } : null
}

// ---- Keys -----------------------------------------------------------------

const ROWS = [['Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5'], ['KeyQ', 'KeyW', 'KeyE', 'KeyR', 'KeyT'],
  ['KeyA', 'KeyS', 'KeyD', 'KeyF', 'KeyG'], ['KeyZ', 'KeyX', 'KeyC', 'KeyV', 'KeyB']]

/** The left hand of the keyboard, laid over the grid. Physical keys, so an input method does not matter. */
export function keyCode(index, columns) {
  return ROWS[Math.floor(index / columns)]?.[index % columns]
}

export const keyLabel = (code) => code ? code.slice(-1) : ''

export function keyIndex(code, columns, count) {
  for (let i = 0; i < Math.min(count, ROWS.length * columns); i++) if (keyCode(i, columns) === code) return i
  return -1
}

// ---- Markup ---------------------------------------------------------------

export function readoutHtml({ tone, title, state, line }, { openNeed = '', openBot = '' } = {}) {
  const body = `<b>${escapeHtml(title)}</b><em>${escapeHtml(state)}</em><span>${escapeHtml(line)}</span>`
  if (openNeed) {
    return `<button type="button" class="wl-ro ${tone}" data-open-need="${escapeHtml(openNeed)}">${body}</button>` +
      `<button type="button" class="dk-seen" data-seen-need="${escapeHtml(openNeed)}" title="只标记看过，不会替你回复">看过</button>`
  }
  if (openBot) return `<button type="button" class="wl-ro ${tone}" data-open-bot="${escapeHtml(openBot)}">${body}</button>`
  return `<div class="wl-ro ${tone}">${body}</div>`
}
