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
    expect(document.querySelector('.group-help')?.textContent.includes('「群组设置」中添加 Bot'), 'native membership guidance')
    for (const group of groups) {
      const button = document.querySelector(`[data-toggle-group="${group.id}"]`)
      if (button.getAttribute('aria-expanded') === 'false') button.click()
    }
    expect(all('.grp-count').map((el) => el.textContent).join() === '1,2', 'member counts')
    expect(all('.grp-meta').map((el) => el.textContent).join() === '1 待确认,1 待确认 · 1 工作中', 'group status')
    expect(all('.waiting-card').length === 1 && all('.memberbox').length === 2, 'waiting and expanded groups')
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
      expect(all('.waiting-card').length === 1 && document.querySelector('.panefoot').textContent.includes('1 个等你'), 'unique total')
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
