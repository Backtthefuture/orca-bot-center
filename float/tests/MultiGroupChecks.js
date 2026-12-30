// Executed in the real app page by WindowChecks.swift, with a test-only native
// message sink so a click cannot reach an Orca installation.
(() => {
  const sink = window.webkit.messageHandlers.bcc
  const original = Object.getOwnPropertyDescriptor(sink, 'postMessage')
  const saved = localStorage.getItem('bccFloat.collapsedGroups')
  const posted = []
  const all = (selector) => Array.from(document.querySelectorAll(selector))
  const expect = (condition, message) => { if (!condition) throw new Error(message) }
  const send = (msg) => window.__bccReceive(msg)
  const bot = { id: 'shared', name: '设计', host: 'local', status: 'waiting', avatarKey: 'pic', folderWorkspaceId: 'home' }
  const groups = ['甲组', '乙组'].map((name, i) => ({
    id: `db:test-${i}`, source: 'db', name, folderWorkspaceId: `room-${i}`,
    bots: [{ ...bot }, ...(i ? [{ id: 'other', host: 'local', name: '开发', status: 'working' }] : [])]
  }))
  const selector = '[data-open-bot="local::shared"]'
  try {
    Object.defineProperty(sink, 'postMessage', { configurable: true, value: (msg) => posted.push(msg) })
    const snapshot = {
      groups, soloBots: [], avatarAssetsHash: 'test',
      avatarAssets: { pic: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' }
    }
    send({ type: 'snapshot', snapshot, activeWorkspaceId: 'folder:room-0' })
    const tab = (id) => document.querySelector(`[data-tab="${id}"]`).click()
    const eye = () => document.querySelector('.grp > .dk-eye')
    tab('bots')
    eye().click()
    expect(document.querySelector('.dk-peek')?.textContent.includes('「群组设置」中添加 Bot'), 'native membership guidance')
    eye().click()
    expect(!document.querySelector('.dk-peek') && !posted.length, 'a preview never opens a chat')
    for (const group of groups) {
      const button = document.querySelector(`[data-toggle-group="${group.id}"]`)
      if (button.getAttribute('aria-expanded') === 'false') button.click()
    }
    expect(all('.grp-count').map((el) => el.textContent).join() === '1,2', 'member counts')
    expect(all('.grp-meta').map((el) => el.textContent).join() === '1 待确认,1 待确认 · 1 工作中', 'group status')
    expect(all('.memberbox').length === 2, 'expanded groups')
    const rows = all(selector)
    const photos = rows.map((row) => row.querySelector('img'))
    expect(rows.length === 3 && photos.every(Boolean), 'avatars on all copies')
    rows[2].querySelector('img').click()
    rows[1].click()
    expect(posted.length === 1 && posted[0].type === 'openBot' && posted[0].payload.botId === 'shared', 'one Bot request')
    expect(rows.every((row) => row.matches('.busy.active[aria-busy=true]') &&
      row.querySelector('[data-status-label]').textContent === '切入中…'), 'optimistic state on every copy')
    send({ type: 'openResult', openRequestSeq: posted[0].openRequestSeq, ok: true, workspaceId: 'folder:home' })
    expect(rows.every((row) => row.matches('.active:not(.busy)[aria-busy=false]')), 'all copies confirmed')
    for (const [i, button] of all('[data-open-group]').entries()) {
      button.querySelector('.grp-cta').click()
      const { type, payload, openRequestSeq } = posted.at(-1)
      expect(type === 'openGroup' && payload.groupId === groups[i].id &&
        payload.folderWorkspaceId === groups[i].folderWorkspaceId && !payload.botId, 'exact group target')
      expect(all('.grp.busy.active').length === 1 && button.closest('.grp').matches('.active'), 'one active room')
      send({ type: 'openResult', openRequestSeq, ok: true, workspaceId: `folder:room-${i}` })
      expect(!all(`${selector}.active`).length && !all('.busy').length, 'room clears every Bot row')
      rows[i + 1].click()
      const click = posted.at(-1)
      expect(click.type === 'openBot' && click.payload.botId === 'shared' && !click.payload.groupId, 'Bot from either room')
      send({ type: 'openResult', openRequestSeq: click.openRequestSeq, ok: false, message: 'test rollback' })
      expect(button.closest('.grp').matches('.active') && !all('.item.active, .busy').length, 'rollback')
    }
    send({ type: 'workspace', activeWorkspaceId: 'folder:home' })
    expect(all(`${selector}.active`).length === 3, 'SSE focus on every copy')
    expect(all(selector).every((row, i) => row === rows[i] && row.querySelector('img') === photos[i]), 'avatars preserved')
    send({ type: 'openSearch' })
    const input = document.getElementById('quickSearchInput')
    for (const query of ['甲组', '乙组', '设计']) {
      input.value = query
      input.dispatchEvent(new Event('input', { bubbles: true }))
      const results = all('.search-row').filter((el) => el.querySelector('.item-name').textContent === bot.name)
      expect(results.length === 1 && results[0].querySelector('.item-sub').textContent.includes('甲组、乙组'), 'search matches both')
    }
    document.querySelector('[data-action=close-search]').click()
    // Simulate authoritative snapshots before and after native edits, including
    // a duplicate entry and an unchanged avatar hash (no inline images).
    for (const copies of [0, 1, 2, 0]) {
      const current = [groups[0], { ...groups[1], bots: [groups[1].bots[1], ...Array(copies).fill(bot)] }]
      send({ type: 'snapshot', snapshot: { groups: current, avatarAssetsHash: 'test' } })
      expect(all('.grp-count').map((el) => el.textContent).join() === (copies ? '1,2' : '1,1'), 'room counts after edit')
      expect(document.querySelector('.panefoot').textContent.includes('1 个等你'), 'unique total')
      expect(all('.memberbox').every((box, i) => box.querySelectorAll(selector).length === Number(!i || !!copies)), 'only second room changes')
      expect(all(`${selector}.active img`).length === (copies ? 3 : 2), 'cached avatars and focus across edit')
      send({ type: 'openSearch' })
      const query = document.getElementById('quickSearchInput')
      query.value = '乙组'
      query.dispatchEvent(new Event('input', { bubbles: true }))
      const hits = all('.search-row .item-name').filter((el) => el.textContent === bot.name)
      expect(hits.length === Number(!!copies), 'refresh removes stale search hits')
      document.querySelector('[data-action=close-search]').click()
    }
    all('[data-open-group]')[1].click()
    const failed = posted.at(-1)
    send({ type: 'openResult', openRequestSeq: failed.openRequestSeq, ok: false, message: '无法打开群聊' })
    expect(failed.type === 'openGroup' && failed.payload.folderWorkspaceId === 'room-1' &&
      all(`${selector}.active`).length === 2 && !all('.busy').length, 'failed navigation preserves focus and membership')
    send({ type: 'snapshot', snapshot })
    document.querySelector('[data-toggle-group]').click()
    expect(all('.memberbox').length === 1 && all(`${selector}.active`).length === 2, 'independent collapse')
    const hosts = [{ id: 'studio', label: 'Mac Studio' }, { id: 'mini', label: 'Mac Mini' }]
    const twins = hosts.map(({ id, label }) => ({
      host: id, hostLabel: label, name: '同名项目', source: 'db', id: 'db:same', groupId: 'same',
      folderWorkspaceId: 'same-' + id, canOpenGroupChat: true, catalogStatus: 'ready', freshUntil: Date.now() + 60_000,
      bots: [{ id: 'same-bot', host: id, hostLabel: label, name: '同名助手', status: 'idle', isRemote: true, avatarKey: 'pic' }]
    }))
    send({ type: 'snapshot', snapshot: { hosts, groups: twins, avatarAssetsHash: 'test' } })
    expect(all('.grp-host').map(s => s.textContent).join() === 'Studio,Mini', 'short node names')
    const keys = hosts.map(h => JSON.stringify(['room', h.id, 'same']))
    expect(all('[data-toggle-group]').map(el => el.dataset.toggleGroup).join() === keys.join(), 'scoped collapse')
    for (const key of keys) {
      const button = all('[data-toggle-group]').find(el => el.dataset.toggleGroup === key)
      if (button.getAttribute('aria-expanded') === 'false') button.click()
    }
    expect(all('.memberbox img').length === 2, 'same bot IDs show separate, cached portraits')
    all('[data-open-group]')[1].click()
    const remote = posted.at(-1)
    expect(remote.type === 'openGroup' && remote.payload.host === 'mini' && remote.payload.groupId === keys[1], 'scoped open')
    send({ type: 'openResult', openRequestSeq: remote.openRequestSeq, ok: true, workspaceId: 'folder:same-mini' })
    send({ type: 'workspace', activeWorkspaceId: null })
    expect(all('.grp.active').length === 1 && all('.grp.active .grp-host')[0]?.textContent === 'Mini', 'remote group receipt')
    const blocked = [{ ...twins[0], freshUntil: 1 }, { ...twins[1], catalogStatus: 'unreachable' }]
    send({ type: 'snapshot', snapshot: { hosts, groups: blocked, avatarAssetsHash: 'test' } })
    const count = posted.length
    expect(!all('[data-open-group]').length && all('[data-room-hint]').length === 2, 'expired and offline links disabled')
    all('[data-room-hint]')[0].click()
    expect(posted.length === count, 'no member fallback')
    // Context menu & pinning DOM checks inside real WKWebView
    send({
      type: 'snapshot',
      snapshot: {
        groups: [
          { id: 'db:g1', source: 'db', name: '群一', host: 'local', folderWorkspaceId: 'r1', canOpenGroupChat: true, bots: [] },
          { id: 'db:g2', source: 'db', name: '群二', host: 'local', folderWorkspaceId: 'r2', canOpenGroupChat: true, bots: [] }
        ],
        soloBots: [
          { id: 's1', name: '独立甲', host: 'local', status: 'idle', folderWorkspaceId: 's1' },
          { id: 's2', name: '独立乙', host: 'local', status: 'working', folderWorkspaceId: 's2' }
        ],
        pinnedTargets: { groups: ['db:g2'], bots: ['local::s1'] },
        avatarAssetsHash: 'test'
      }
    })
    expect(all('.grp-name').map((el) => el.textContent).join() === '群二,群一', 'pinned group rendered first')
    expect(all('.pinned-divider').length === 2 && all('.item').length === 2, 'dividers between pinned and unpinned')
    tab('working')
    expect(!document.getElementById('panesScroll').textContent.includes('等待你的回应'), 'a busy Bot is not waiting for the owner')
    tab('home')
    expect(all('.wl-gn').map((el) => el.textContent).join() === '群二,群一', 'same order on the overview')
    expect(all('[data-open-bot="local::s1"]').length === 1 && all('[data-open-bot="local::s2"]').length === 1, 'overview lists each once')
    // Right-click pinned group -> menu shows 取消置顶, 打开群工作区, 展开成员 (no moveTop when only 1 pinned)
    document.querySelector('[data-group-id="db:g2"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 80 }))
    const groupMenuActions = all('#bccContextMenu [data-ctx-action]').map((el) => el.dataset.ctxAction)
    expect(groupMenuActions.join() === 'unpin,openGroup,toggleCollapse', 'group context menu actions: ' + groupMenuActions.join())
    document.querySelector('#bccContextMenu [data-ctx-action="unpin"]').click()
    expect(posted.at(-1).type === 'updatePinned' && posted.at(-1).payload.kind === 'group' && posted.at(-1).payload.key === 'db:g2' && posted.at(-1).payload.action === 'unpin', 'group unpin message')
    expect(!document.getElementById('bccContextMenu'), 'menu closes after click')
    // Right-click bot -> copy @Bot名 sends native copyText
    document.querySelector('[data-open-bot="local::s1"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 160 }))
    document.querySelector('#bccContextMenu [data-ctx-action="copyMention"]').click()
    expect(posted.at(-1).type === 'copyText' && posted.at(-1).text === '@独立甲 ', 'copyText native fallback')
    // Questions from Bots: exact target, own mark, no answer sent, no guessing.
    const now = Date.now()
    const ask = (key, extra) => ({ key, host: 'local', botId: 's1', botName: '独立甲', title: '事项' + key, question: '选哪个？' + key,
      detail: '', options: ['甲', '乙'], decisions: 1, askedAt: now - 60_000, stamp: 'e1', chatId: 'c-' + key, home: false, ...extra })
    const asking = {
      groups: [{ id: 'db:g1', source: 'db', name: '精读项目', host: 'local', folderWorkspaceId: 'r1', canOpenGroupChat: true, bots: [] },
        { id: 'db:g2', source: 'db', name: '经典解读', host: 'local', folderWorkspaceId: 'r2', canOpenGroupChat: true, bots: [] }],
      soloBots: [{ id: 's1', name: '独立甲', host: 'local', status: 'idle', folderWorkspaceId: 's1' },
        { id: 's2', name: '文档助手', host: 'local', status: 'idle', folderWorkspaceId: 's2' }],
      needs: { total: 3, failedHosts: [], items: [ask('1', {}), ask('2', { groupId: 'db:g2', chatId: null }), ask('3', { askedAt: now - 9e8 })] },
      counts: { all: 2, waiting: 0, working: 0, idle: 2, paused: 0 }, avatarAssetsHash: 'test'
    }
    send({ type: 'snapshot', snapshot: asking })
    expect(document.querySelector('#wallReadout [data-open-need="1"]') && document.querySelector('[data-tab=needs]').textContent === '等我2', 'the next question is on the strip')
    expect(document.querySelector('.wl-row[data-open-bot="local::s1"]').matches('.waiting') && !document.querySelector('.wl-row[data-open-bot="local::s2"]').matches('.waiting'), 'who asked')
    expect(document.querySelector('.wl-g[data-group-id="db:g2"]').matches('.waiting') && all('.wl-g.waiting').length === 1, 'a room question marks the room')
    expect(document.querySelector('.panefoot').textContent.includes('2 件等你'), 'footer counts questions')
    tab('needs')
    document.querySelector('[data-toggle-older]').click()
    expect(all('.dk-need').length === 3, 'backlog on request')
    let before = posted.length
    document.querySelector('[data-seen-need="1"]').click()
    expect(posted.length === before + 1 && posted.at(-1).type === 'needSeen' && posted.at(-1).payload.seen === true, 'a mark is only a mark')
    expect(!document.querySelector('[data-open-need="1"]') && document.querySelector('[data-tab=needs]').textContent === '等我1', 'seen leaves the queue')
    document.querySelector('[data-toggle-seen]').click()
    expect(document.querySelector('[data-open-need="1"]').closest('.dk-need').matches('.seen'), 'seen is folded, not answered')
    // Everything at once, the backlog included, and back again.
    const all3 = document.querySelector('[data-seen-all]')
    expect(all3.textContent === '全部看过（2）', 'says how many')
    all3.click()
    expect(posted.at(-1).type === 'needSeen' && posted.at(-1).payload.keys.join() === '2,3' && posted.at(-1).payload.seen === true, 'one request, only what was unseen')
    expect(document.querySelector('[data-tab=needs]').textContent === '等我' + 0 && all('.dk-need.seen').length === 3 && !document.querySelector('[data-seen-all]'), 'nothing left to mark')
    document.querySelector('[data-undo-seen]').click()
    expect(posted.at(-1).payload.keys.join() === '2,3' && posted.at(-1).payload.seen === false, 'undo restores exactly those')
    expect(document.querySelector('[data-tab=needs]').textContent === '等我1' && all('.dk-need.seen').length === 1, 'the earlier mark stays')
    document.querySelector('[data-open-need="1"]').click()
    const chat = posted.at(-1)
    expect(chat.type === 'openBot' && chat.payload.chatId === 'c-1' && chat.payload.targetType === 'chat' &&
      chat.payload.fallback === 'bot' && chat.payload.botId === 's1', 'the chat it was asked in')
    send({ type: 'openResult', openRequestSeq: chat.openRequestSeq, ok: true })
    before = posted.length
    document.querySelector('[data-open-need="2"]').click()
    const room = posted.slice(before).find(m => m.type.startsWith('open'))
    expect(room.type === 'openGroup' && room.payload.groupId === 'db:g2' && !room.payload.botId, 'a room question opens the room')
    send({ type: 'openResult', openRequestSeq: room.openRequestSeq, ok: true })
    send({ type: 'openSearch' })
    const field = document.getElementById('quickSearchInput')
    const type = (value) => { field.value = value; field.dispatchEvent(new Event('input', { bubbles: true })) }
    const enter = () => field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    before = posted.length
    type('jd')
    expect(all('.search-row').length === 2 && !document.querySelector('.search-row.selected'), 'pinyin initials, nothing preselected')
    enter()
    expect(posted.length === before && document.querySelector('#searchHint.warn'), 'Enter never guesses')
    type('wdzs')
    enter()
    expect(posted.slice(before).find(m => m.type === 'openBot')?.payload.botId === 's2', 'a single match opens')
    send({ type: 'openResult', openRequestSeq: posted.findLast(m => m.type === 'openBot').openRequestSeq, ok: true })
    // The wall: places, exact rooms, keys that only act while shown, edits that are requests.
    tab('home')
    const pinned = { ...asking, needs: { total: 0, failedHosts: [], items: [] }, pinnedTargets: { groups: [], bots: ['local::s2', 'local::s1'], names: { 'local::s1': '甲' } } }
    send({ type: 'snapshot', snapshot: pinned })
    const labels = () => all('.wl-nm').map(el => el.textContent).join()
    expect(labels() === '文档助手,甲', 'saved order and names: ' + labels())
    pinned.soloBots[1].status = 'working'
    send({ type: 'snapshot', snapshot: { ...pinned } })
    expect(labels() === '文档助手,甲' && document.querySelector('.wl-tile.working .wl-ring'), 'a state change moves nobody')
    const at = document.querySelector('.wl-tile[data-open-bot="local::s1"]').getBoundingClientRect()
    send({ type: 'pointer', x: at.x + at.width / 2, y: at.y + at.height / 2 })
    expect(document.querySelector('#wallReadout b').textContent === '独立甲' && all('.pointed').length === 1, 'the strip follows the pointer without focus')
    send({ type: 'pointer' })
    expect(document.querySelector('#wallReadout b').textContent === '现在没有事等你', 'and lets go')
    before = posted.length
    document.querySelector('.wl-g[data-group-id="db:g1"]').click()
    const wallRoom = posted.at(-1)
    expect(wallRoom.type === 'openGroup' && wallRoom.payload.groupId === 'db:g1' && !wallRoom.payload.botId, 'a room tile opens the room')
    send({ type: 'openResult', openRequestSeq: wallRoom.openRequestSeq, ok: true })
    const press = (code) => document.body.dispatchEvent(new KeyboardEvent('keydown', { code, key: code.slice(-1), bubbles: true, cancelable: true }))
    before = posted.length
    press('Digit2')
    expect(posted.length === before, 'keys rest until asked for')
    send({ type: 'wallKeys' })
    expect(all('.wl-av kbd').map(el => el.textContent).join() === '1,2' && posted.at(-1).type === 'setKeysOpen' && posted.at(-1).open === true, 'keys on show')
    press('Digit2')
    const jump = posted.at(-1)
    expect(jump.type === 'openBot' && jump.payload.botId === 's1' && !all('.wl-av kbd').length, 'one key, one Bot')
    send({ type: 'openResult', openRequestSeq: jump.openRequestSeq, ok: true })
    document.querySelector('[data-wall-mode=tidy]').click()
    document.querySelector('[data-wall-key="local::s2"]').click()
    document.getElementById('wallName').value = '文档'
    document.querySelector('#wallEditor button').click()
    expect(posted.at(-1).payload.action === 'rename' && posted.at(-1).payload.name === '文档' && labels() === '文档,甲', 'renamed at once')
    document.querySelector('[data-wall-remove="local::s2"]').click()
    expect(posted.at(-1).payload.action === 'unpin' && labels() === '甲', 'taken off')
    document.querySelector('[data-wall-add="local::s2"]').click()
    expect(posted.at(-1).payload.action === 'pin' && labels() === '甲,文档', 'added last')
    document.querySelector('[data-wall-mode=""]').click()
    return 'ok'
  } catch (error) {
    return String(error)
  } finally {
    if (original) Object.defineProperty(sink, 'postMessage', original)
    else delete sink.postMessage
    if (saved === null) localStorage.removeItem('bccFloat.collapsedGroups')
    else localStorage.setItem('bccFloat.collapsedGroups', saved)
  }
})()
