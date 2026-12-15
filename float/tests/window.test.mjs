import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const isMac = process.platform === 'darwin'
const cwd = fileURLToPath(new URL('../', import.meta.url))
const dir = await mkdtemp(join(tmpdir(), 'bcc-window-'))
const binary = join(dir, 'check')

before(async () => {
  if (!isMac) return
  await run('swiftc', ['-D', 'BCC_WINDOW_TEST', 'swift/main.swift', 'tests/WindowChecks.swift', '-o', binary], { cwd })
})
after(() => rm(dir, { recursive: true, force: true }))

for (const [scenario, description] of Object.entries({
  float: 'expanded launch overrides saved mini mode and the rightmost × saves preferences and exits',
  mini: 'mini strip × below search saves preferences without overwriting the full panel size',
  expand: 'SSE expand replaces the mini strip with the full panel and a working ×',
  shared: 'WKWebView syncs busy, focus and rollback across both rooms and the waiting card without remounting avatars',
  reopen: 'Launch Services reopen expands the same panel while disconnected',
  shortcut: 'SSE expand dismisses mini quick search and ⌘W closes the window'
})) {
  test(description, { skip: !isMac && 'requires macOS and WebKit' }, async () => {
    const result = await run(binary, [scenario, join(dir, 'no-bridge.json')], { cwd, timeout: 15000 })
      .catch((err) => { throw new Error([err.message, err.stdout, err.stderr].join('\n')) })
    assert.equal(result.stdout.trim(), 'closed ' + scenario)
  })
}
