import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const root = fileURLToPath(new URL('../', import.meta.url))

test('Swift reuses discovery, rotates on 401 and restores SSE after the worker closes its stream', {
  skip: process.platform !== 'darwin' && 'requires macOS and Swift'
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bcc-bridge-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const binary = join(dir, 'check')
  const file = join(dir, 'discovery.json')
  await run('swiftc', ['-D', 'BCC_BRIDGE_TEST', '-framework', 'Carbon', 'swift/main.swift', 'swift/WingBridge.swift', 'swift/DockPresentation.swift', 'tests/BridgeChecks.swift', '-o', binary], { cwd: root })

  const calls = []
  const commands = []
  function discover(token) {
    writeFileSync(file, JSON.stringify({ version: 1, port: server.address().port, token }), { mode: 0o600 })
  }
  const server = createServer((req, res) => {
    calls.push([req.method, req.url, req.headers.authorization])
    if (req.url === '/orca-command') {
      let payload = ''
      req.setEncoding('utf8')
      req.on('data', data => { payload += data })
      req.on('end', () => {
        const body = JSON.parse(payload)
        commands.push(body)
        res.end(JSON.stringify(body.action === 'sidebar.search.toggle'
          ? { ok: false, message: '请返回 Orca 工作区' }
          : { ok: true, action: body.action }))
      })
      return
    }
    req.resume()
    switch (calls.length) {
      case 1: unlinkSync(file); break
      case 2: discover('second'); break
      case 3: res.writeHead(401).end(); return
      case 9:
        discover('third')
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.end('event: snapshot\ndata: 1\n\n')
        return
      case 10:
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write('event: snapshot\ndata: 2\n\n')
        return
    }
    res.end('{}')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  discover('first')
  await run(binary, [file], { timeout: 10000 }).catch((err) => {
    throw new Error([err.message, err.stdout, err.stderr, JSON.stringify(calls)].join('\n'))
  })
  const first = ['POST', '/open-chat', 'Bearer first']
  assert.deepEqual(commands, ['sidebar.left.toggle', 'view.tasks', 'sidebar.search.toggle'].map(action => ({ action })))
  assert.deepEqual(calls, [
    first, first, first, ['POST', '/open-chat', 'Bearer second'],
    ['POST', '/pinned', 'Bearer second'],
    ...commands.map(() => ['POST', '/orca-command', 'Bearer second']),
    ['GET', '/events?snapshot=1&client=float', 'Bearer second'],
    ['GET', '/events?snapshot=1&client=float', 'Bearer third']
  ])
})
