import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ageText, defaultHit, initialsOf, markSeen, matchesQuery, moveHit, needsQueue, needsTitle, needTarget, RECENT_MS, renderNeed, renderNeeds,
  renderPeek, staleNote, unseenKeys } from '../web/desk.mjs'
import { buildOpenNeedRequest, overview, searchTargets } from '../web/core.mjs'

const now = 1_800_000_000_000
const need = (key, extra = {}) => ({ key, host: 'local', botId: 'b', botName: 'Bot', title: 't' + key, question: 'q' + key,
  detail: '', options: [], decisions: 1, askedAt: now - 60_000, stamp: 'e', chatId: null, home: true, ...extra })

test('pinyin initials cover every letter boundary and keep ASCII', () => {
  assert.equal(initialsOf('文档助手mini'), 'wdzsmini')
  assert.equal(initialsOf('每周精读选题Bot'), 'mzjdxtbot')
  assert.equal(initialsOf('游戏 3D总监'), 'yx3dzj')
  assert.equal(initialsOf('内容'), 'nr')
  assert.equal(initialsOf('阿波次得鹅佛歌喝鸡科勒摸呢哦坡期日思特屋西衣资'), 'abcdefghjklmnopqrstwxyz')
})

test('every word must match, and initials apply to names only', () => {
  assert.ok(matchesQuery('mini 文档', '远端 Mini', ['文档助手mini']))
  assert.ok(!matchesQuery('air 文档', '远端 Mini', ['文档助手mini']))
  assert.ok(matchesQuery('wdzs', '', ['文档助手']))
  assert.ok(!matchesQuery('wdzs', '文档助手', ['素材官']), 'a description is not matched by initials')
  assert.ok(!matchesQuery('z', '', ['文档助手']), 'one letter is too little')
  assert.ok(matchesQuery('', '', []))
})

test('Enter has a target only when there is exactly one', () => {
  const hits = [{ title: '精读' }, { title: '经典' }]
  assert.equal(defaultHit(hits, 'jd'), -1)
  assert.equal(defaultHit(hits, '精读'), 0)
  assert.equal(defaultHit([hits[1]], 'jd'), 0)
  assert.equal(defaultHit([{ title: '同名' }, { title: '同名' }], '同名'), -1)
  assert.equal(defaultHit(hits, ''), -1)
  assert.equal(moveHit(-1, 2, 1), 0)
  assert.equal(moveHit(-1, 2, -1), 1)
  assert.equal(moveHit(1, 2, 1), 0)
  assert.equal(moveHit(-1, 0, 1), -1)
})

test('the queue holds a day of unseen questions, folds the rest and never counts an unreachable copy', () => {
  const items = [need('seen', { seen: true, askedAt: now }), need('new'), need('newer', { askedAt: now - 1000 }),
    need('off', { host: 'mini', stale: true, askedAt: now }), need('old', { askedAt: now - RECENT_MS - 1 })]
  const queue = needsQueue({ needs: { items } }, { now })
  assert.deepEqual(queue.recent.map(n => n.key), ['newer', 'new', 'off'])
  assert.deepEqual(queue.older.map(n => n.key), ['old'])
  assert.deepEqual(queue.seen.map(n => n.key), ['seen'], 'looking at a question does not answer it')
  assert.equal(queue.open, 2)
  assert.deepEqual(needsQueue({ needs: { items } }, { now, host: 'mini' }).recent.map(n => n.key), ['off'])
  assert.equal(needsQueue(null).open, 0)
  assert.equal(ageText(now - 5 * 60_000, now), '5 分钟')
  assert.equal(ageText(now - 3 * 86_400_000, now), '3 天')
})

test('marking all covers the filtered node with its backlog, and an undo restores only what changed', () => {
  const snapshot = { needs: { failedHosts: [], items: [need('a', { seen: true }), need('b'), need('old', { askedAt: now - 9e8 }), need('m', { host: 'mini' })] } }
  assert.match(needsTitle(snapshot, { host: 'local' }), /全部看过（2）/)
  const keys = unseenKeys(snapshot, 'local')
  assert.deepEqual(markSeen(snapshot, keys, true).sort(), ['b', 'old'])
  assert.deepEqual(unseenKeys(snapshot), ['m'], 'another node is not touched')
  assert.match(needsTitle(snapshot, { host: 'local', undo: keys }), /data-undo-seen/)
  assert.doesNotMatch(needsTitle(snapshot, { host: 'local' }), /button/)
  assert.match(renderNeeds(snapshot, { host: 'local', now, draw: n => n.key }), /都看过了.*看过、还没回复的 3 件/)
  markSeen(snapshot, keys, false)
  assert.deepEqual(needsQueue(snapshot, { now, host: 'local' }).seen.map(n => n.key), ['a'])
})

test('a stale roster is explained only once it matters', () => {
  assert.equal(staleNote({}), '')
  assert.equal(staleNote({ rosterStale: { at: now - 20_000 } }, now), '')
  assert.match(staleNote({ rosterStale: { at: now - 300_000 } }, now), /5 分钟前/)
  assert.match(staleNote({ rosterStale: { starting: true } }, now), /正在更新/)
  assert.match(staleNote({ rosterStale: {} }, now), /上次保存/)
})

test('not read yet, partly read and nothing waiting are three different messages', () => {
  const draw = n => n.key
  assert.match(renderNeeds({}, { draw }), /正在读取/)
  assert.match(renderNeeds({ needs: { items: [], failedHosts: [] } }, { draw }), /没有新的问题/)
  const partial = { hosts: [{ id: 'm', label: 'Mini' }], needs: { items: [], failedHosts: ['m'] } }
  assert.match(renderNeeds(partial, { draw }), /Mini 有部分事项没读到/)
})

test('text from chats is escaped wherever it is shown', () => {
  const bad = '<img src=x onerror=alert(1)>'
  for (const html of [renderNeed(need('"><s>', { question: bad, title: bad, botName: bad, options: [bad] })),
    renderPeek({ lastSaid: bad, lastAsked: bad, specialty: bad, groupNames: [bad] }, { needs: [need('k', { question: bad })] }),
    renderPeek({ latestAuthor: bad, latestPreview: bad, bots: [{ name: bad }] }, { kind: 'group' })]) {
    assert.ok(!html.includes('<img') && !html.includes('"><s>'))
  }
})

test('a question opens its room or its chat, and never another Bot', () => {
  const bots = [{ id: 'b', name: 'Bot', host: 'local' }, { id: 'b', name: 'Bot', host: 'mini', isRemote: true }]
  const room = { id: 'db:g', source: 'db', name: '群', host: 'local', folderWorkspaceId: 'r', canOpenGroupChat: true }
  assert.deepEqual(needTarget(need('a', { groupId: 'db:g' }), bots, [room]), { kind: 'group', group: room })
  assert.equal(needTarget(need('a', { groupId: 'db:gone' }), bots, [room]), null, 'no fallback to a member')
  const lost = buildOpenNeedRequest(needTarget(need('a', { roomName: '旧群' }), bots, [room]))
  assert.equal(lost.ok, false)
  assert.match(lost.message, /旧群/)
  const chat = buildOpenNeedRequest(needTarget(need('a', { chatId: 'c', home: false }), bots, []))
  assert.deepEqual(chat.payload, { targetType: 'chat', botName: 'Bot', botId: 'b', host: 'local', chatId: 'c', fallback: 'bot' })
  const home = buildOpenNeedRequest(needTarget(need('a', { host: 'mini', chatId: 'c' }), bots, []))
  assert.equal(home.payload.host, 'mini')
  assert.equal(home.payload.chatId, undefined)
  assert.equal(buildOpenNeedRequest(needTarget(need('a', { botId: 'gone' }), bots, [])).ok, false)
  const offline = [{ ...bots[1], hostUnreachable: true }]
  assert.equal(buildOpenNeedRequest(needTarget(need('a', { host: 'mini' }), offline, [])).ok, false)
})

test('the overview shows a busy pinned Bot once, and rooms found through a member come last', () => {
  const bot = (id, name, status = 'idle') => ({ id, name, host: 'local', status, groupIds: [], groupNames: [] })
  const snapshot = {
    groups: [{ id: 'db:1', groupId: '1', source: 'db', name: '日报', host: 'local', bots: [bot('m', '精读制作')] },
      { id: 'db:2', groupId: '2', source: 'db', name: '精读项目', host: 'local', bots: [bot('n', '开源')] }],
    soloBots: [bot('w', '在忙', 'working'), bot('p', '常用')],
    pinnedTargets: { groups: [], bots: ['local::w', 'local::p'] }, hosts: [{ id: 'local', label: '本机' }]
  }
  const view = overview(snapshot, now)
  assert.deepEqual([view.working.map(b => b.id), view.pinned.map(b => b.id)], [['w'], ['p']])
  const hits = searchTargets(snapshot, '精读')
  assert.deepEqual(hits.filter(h => h.kind === 'group').map(h => h.title), ['精读项目', '日报'])
  assert.match(hits.find(h => h.title === '日报').subtitle, /有匹配的成员/)
  assert.deepEqual(searchTargets(snapshot, 'jdzz').map(h => h.title), ['精读制作', '日报'])
})
