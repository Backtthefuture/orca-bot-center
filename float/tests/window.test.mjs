import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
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
  await run('swiftc', ['-D', 'BCC_WINDOW_TEST', '-framework', 'Carbon', 'swift/main.swift', 'swift/WingBridge.swift', 'swift/DockPresentation.swift', 'tests/WindowChecks.swift', '-o', binary], { cwd })
})
after(() => rm(dir, { recursive: true, force: true }))

test('fixed panel style, prompt-free AX check, Carbon hotkey and workspace lifecycle are wired', async () => {
  const source = await readFile(join(cwd, 'swift/main.swift'), 'utf8')
  assert.doesNotMatch(source, /panel\.styleMask\s*(?:=|\.)/)
  assert.match(source, /\[\.nonactivatingPanel, \.borderless, \.resizable\]/)
  assert.match(source, /AXIsProcessTrustedWithOptions\(\[prompt: false\]/)
  assert.equal(source.match(/AXIsProcessTrustedWithOptions\(\[prompt: true\]/g)?.length, 1)
  assert.match(source, /case "requestWingPermission":[\s\S]*?message\.frameInfo\.isMainFrame[\s\S]*?requestWingPermission\(\)/)
  assert.match(source, /NSEvent\.pressedMouseButtons != 0/)
  assert.match(source, /axWriteCooldown = ProcessInfo\.processInfo\.systemUptime \+ 0\.25/)
  const page = await readFile(join(cwd, 'web/app.js'), 'utf8')
  assert.match(page, /e\.isTrusted && state\.mode === 'dock-left' && state\.showPermissionGuide/)
  assert.match(source, /RegisterEventHotKey\(UInt32\(kVK_ANSI_B\), UInt32\(optionKey \| shiftKey\)/)
  assert.match(source, /UnregisterEventHotKey/)
  for (const name of ['didActivateApplication', 'didHideApplication', 'didUnhideApplication',
    'activeSpaceDidChange', 'didTerminateApplication']) assert.ok(source.includes('NSWorkspace.' + name + 'Notification'))
})

for (const [scenario, description] of Object.entries({
  float: 'expanded launch overrides saved mini mode and the rightmost × saves preferences and exits',
  mini: 'mini strip × below search saves preferences without overwriting the full panel size',
  expand: 'SSE expand replaces the mini strip with the full panel and a working ×',
  shared: 'WKWebView syncs busy, focus and rollback across both rooms and the waiting card without remounting avatars',
  reopen: 'Launch Services reopen expands the same panel while disconnected',
  shortcut: 'SSE expand dismisses mini quick search and ⌘W closes the window',
  dock: 'dual-display geometry, real dock DOM, pinning, native pill, SSE restore, one-click undock and 80pt detachment',
  dockrestore: 'expanded cold launch restores dock-left with fallback insets and a clamped width',
  wingmanual: 'an untrusted user can manually make space, operate native controls, then return to fallback',
  wingauto: 'granting trust while docked waits for mouse-up, shifts once and restores on mini and float',
  wingbridge: 'wrong host is ignored, then bridge trust alone removes the guide and controls both directions',
  wingpriority: 'local AX wins when both work, then a revoked local grant switches to host restoration',
  wingwide: 'a host 20pt wider than the screen is clipped before moving and restores to usable width',
  wingresize: 'divider drags coalesce asynchronous writes, maintain a flush seam and preserve the original restore frame',
  wingrestart: 'a saved seam survives restart without blind toggles and restores the original width',
  wingguard: 'fullscreen, an ambiguous sidebar and moving the window away never trigger unsafe changes',
  wingquit: 'quitting a docked window restores position, width and the automatically collapsed sidebar',
  drawer: 'left-edge drawer opens on dwell, closes on leave, pins, never moves Orca, and swaps with the wing for full screen',
  zorder: 'real windows: the wing and its seam stay one block with Orca, front or back, within one frame',
  anchors: 'one atomic collapse locks the mini geometry, preserves styleMask and restores at either screen edge',
  fullheight: 'dynamic max height removes 860pt cap, restores >860pt height, clamps small screens, and toggles full height via bottom edge dblclick'
})) {
  test(description, { skip: !isMac && 'requires macOS and WebKit' }, async () => {
    const result = await run(binary, [scenario, join(dir, 'no-bridge.json')], { cwd, timeout: 15000 })
      .catch((err) => { throw new Error([err.message, err.stdout, err.stderr].join('\n')) })
    assert.equal(result.stdout.trim(), 'closed ' + scenario)
  })
}
