import assert from 'node:assert/strict'
import { test } from 'node:test'
import { activityLine, botSubtitle } from '../web/core.mjs'
import { botTone, describeBot, describeGroup, keyCode, keyIndex, keyLabel, mostUrgent, placeKey, shortNames, wallView } from '../web/wall.mjs'

const now = 1_800_000_000_000
const bot = (id, extra = {}) => ({ id, name: id, host: 'local', status: 'idle', groupIds: [], groupNames: [], ...extra })
const need = (key, extra = {}) => ({ key, host: 'local', botId: 'a', botName: 'a', title: 't', question: 'q' + key, askedAt: now - 60_000, ...extra })
const snap = (bots, pins, extra = {}) => ({ groups: [], soloBots: bots, hosts: [{ id: 'local', label: '本机', rosterStatus: 'ready' }],
  pinnedTargets: { groups: [], bots: pins }, ...extra })

test('places follow the saved order whatever the Bots are doing', () => {
  const bots = [bot('a'), bot('b', { status: 'waiting' }), bot('c', { status: 'working' })]
  const keys = ['local::c', 'local::a', 'local::b']
  assert.deepEqual(wallView(snap(bots, keys), now).slots.map(s => s.key), keys)
  assert.deepEqual(wallView(snap(bots.map(b => ({ ...b, status: 'idle' })), keys), now).slots.map(s => s.key), keys)
})

test('an unreadable computer leaves a hole, a deleted Bot does not', () => {
  const pins = ['mini::x', 'local::gone', 'local::a']
  const mini = { id: 'mini', label: 'Mini', rosterStatus: 'unreachable', unreachable: true }
  const off = snap([bot('a')], pins, { hosts: [{ id: 'local', label: '本机', rosterStatus: 'ready' }, mini] })
  assert.deepEqual(wallView(off, now).slots.map(s => [s.key, !!s.bot]), [['mini::x', false], ['local::a', true]])
  const on = { ...off, hosts: [off.hosts[0], { ...mini, rosterStatus: 'ready', unreachable: false }] }
  assert.deepEqual(wallView(on, now).slots.map(s => s.key), ['local::a'])
  assert.equal(wallView({ ...off, rosterStale: { starting: true } }, now).slots.length, 3, 'a saved roster proves nothing')
})

test('whoever is off the wall and waiting, then working, leads the recent list', () => {
  const bots = [bot('old', { lastActivityAt: 1 }), bot('new', { lastActivityAt: 9 }), bot('w', { status: 'working' }), bot('a'), bot('p')]
  const view = wallView(snap(bots, ['local::p'], { needs: { items: [need('1')] } }), now)
  assert.deepEqual(view.recent.map(b => b.id), ['a', 'w', 'new', 'old'])
  assert.equal(view.urgentCount, 1)
})

test('a question asked in a room marks the room, not the member', () => {
  const s = snap([bot('a')], ['local::a'], { needs: { items: [need('1', { groupId: 'db:g' }), need('2', { roomName: '旧群' }),
    need('3', { seen: true }), need('4', { stale: true }), need('5', { askedAt: now - 9e8 })] } })
  const { asked } = wallView(s, now)
  assert.deepEqual([asked.bots.size, [...asked.groups.keys()]], [0, ['db:g']])
})

test('the strip names the next thing to deal with', () => {
  assert.equal(mostUrgent(snap([bot('a', { status: 'working' })], []), now), null)
  const s = snap([bot('a'), bot('b')], [], { needs: { items: [need('1'), need('2', { askedAt: now - 1000 })] } })
  assert.equal(mostUrgent(s, now).need.key, '2')
  assert.equal(mostUrgent({ ...s, soloBots: [bot('a'), bot('b', { status: 'waiting' })] }, now).bot.id, 'b')
})

test('only a Bot that has stopped is said to wait for the owner', () => {
  const busy = bot('a', { status: 'working', lastAsked: '[Image #1] 改一下\n标题' })
  assert.equal(activityLine(busy), '改一下 标题')
  assert.equal(activityLine(bot('a', { status: 'working' })), '')
  assert.equal(activityLine(bot('a', { status: 'waiting' })), '等待你的回应')
  assert.doesNotMatch(botSubtitle({ ...busy, lastAsked: '' }, { showWaitingContext: true }), /等待/)
  assert.equal(describeBot(busy, [], { now }).state, '工作中')
  assert.equal(describeBot(bot('a', { status: 'waiting' }), [], { now }).state, '等你确认')
})

test('one tone at a time, the most important first', () => {
  assert.equal(botTone(bot('a', { status: 'working', unread: true }), [need('1')]), 'waiting')
  assert.equal(botTone(bot('a', { status: 'working', unread: true })), 'working')
  assert.equal(botTone(bot('a', { unread: true })), 'unread')
  assert.equal(botTone(bot('a', { status: 'waiting', hostUnreachable: true })), 'offline')
  assert.equal(botTone(null), 'offline')
  assert.equal(describeGroup({ name: 'g', bots: [bot('a', { status: 'working' })] }).state, '1 位在工作')
})

test('keys lie over the grid for both widths', () => {
  assert.deepEqual([0, 5, 15, 16].map(i => keyLabel(keyCode(i, 4))), ['1', 'W', 'V', ''])
  assert.deepEqual([4, 5, 19, 20].map(i => keyLabel(keyCode(i, 5))), ['5', 'Q', 'B', ''])
  assert.equal(keyIndex('KeyW', 4, 14), 5)
  assert.equal(keyIndex('KeyT', 4, 14), -1)
  assert.equal(keyIndex('KeyV', 4, 14), -1, 'an empty place')
})

test('a drop moves one Bot', () => {
  assert.deepEqual(placeKey(['a', 'b', 'c'], 'c', 'a'), ['c', 'a', 'b'])
  assert.deepEqual(placeKey(['a', 'b', 'c'], 'a', null), ['b', 'c', 'a'])
  assert.deepEqual(placeKey(['a', 'b'], 'a', 'a'), ['a', 'b'])
  assert.deepEqual(placeKey(['a'], 'n', 'gone'), ['a', 'n'])
})

test('short names fit, differ, and give way to typed ones', () => {
  const names = ['26年年终复盘', '1月闭门会课程策划', '黄叔精读制作 BOT', '黄叔精读爆款选题Bot', '制片执行-Opus', '制片执行', 'Bot', '开发']
  const bots = names.map((name, i) => bot(String(i), { name }))
  const short = shortNames(bots, { 'local::7': '研发' })
  assert.deepEqual(bots.map(b => short.get('local::' + b.id)), ['年终复盘', '闭门会', '精读制作', '爆款选题', 'Opus', '制片执行', 'Bot', '研发'])
})
