// Localhost-only authenticated bridge for the companion floating window app.
// Reuses the trusted worker's authorized Orca host APIs without adding any new capabilities.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { constants } from 'node:fs'
import { access, chmod, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  BotsSnapshot,
  ListChatsInput,
  ListChatsOutput,
  OpenChatInput,
  OpenChatOutput,
  OpenGroupChatInput,
  OpenGroupChatOutput
} from './protocol'

export const BRIDGE_VERSION = 1
export const DEFAULT_BRIDGE_DIR = join(homedir(), '.orca')
export const DEFAULT_BRIDGE_FILE = join(DEFAULT_BRIDGE_DIR, 'bot-command-center-bridge.json')
const MAX_BODY_BYTES = 64 * 1024
const SSE_PING_INTERVAL_MS = 25_000

export interface BridgeDiscoveryInfo {
  version: number
  port: number
  token: string
  pid: number
  orcaAppPath: string | null
  updatedAt: number
}

export interface LocalBridgeHandlers {
  getSnapshot: (force: boolean) => Promise<BotsSnapshot>
  openChat: (input: OpenChatInput) => Promise<OpenChatOutput>
  openGroupChat: (input: OpenGroupChatInput) => Promise<OpenGroupChatOutput>
  listChats: (input: ListChatsInput) => Promise<ListChatsOutput>
  getActiveWorkspaceId: () => string | null
  onFloatConnectionChange?: (connected: boolean) => void
  log?: (message: string) => void
}

export interface LocalBridgeOptions {
  discoveryFile?: string
  orcaAppPath?: string | null
}

export interface LocalBridgeHandle {
  readonly port: number
  readonly token: string
  readonly discoveryFile: string
  readonly floatConnected: boolean
  broadcast: (event: string, data: unknown) => boolean
  close: () => Promise<void>
}

export function resolveOrcaAppPath(ctx: {
  platform?: string
  resourcesPath?: string
  workerEntry?: string
  execPath?: string
} = {
  platform: process.platform,
  resourcesPath: (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
  workerEntry: process.argv[1],
  execPath: process.execPath
}): string | null {
  if (ctx.platform !== 'darwin') return null

  const fromResources = ctx.resourcesPath?.match(/^(\/.+\.app)\/Contents\/Resources\/?$/)
  if (fromResources) return fromResources[1]

  const fromEntry = ctx.workerEntry?.match(/^(\/.+\.app)\/Contents\/Resources\/app\.asar(?:\.unpacked)?\//)
  if (fromEntry) return fromEntry[1]

  const exec = ctx.execPath
  if (exec && posix.isAbsolute(exec)) {
    for (const suffix of [
      '/Contents/MacOS/Orca',
      '/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper',
      '/Contents/Helpers/Orca Agents.app/Contents/MacOS/Orca Agents'
    ]) {
      if (exec.endsWith('.app' + suffix)) {
        return exec.slice(0, -suffix.length)
      }
    }
  }
  return null
}

export async function resolveFloatAppPath(overridePath?: string, moduleUrl = import.meta.url): Promise<string | null> {
  const appName = 'Bot指挥台小窗.app'
  const candidates: string[] = []
  const envPath = (overridePath ?? process.env.BCC_FLOAT_APP_PATH ?? '').trim()
  if (envPath && isAbsolute(envPath)) {
    candidates.push(envPath)
  }

  try {
    const pluginRoot = fileURLToPath(new URL('../', moduleUrl))
    candidates.push(
      resolve(pluginRoot, '..', 'bot-command-center-float', 'dist', appName),
      join(pluginRoot, 'float', 'dist', appName)
    )
  } catch {
    // Ignore import.meta.url resolution issues in non-file bundlers.
  }

  candidates.push(join('/Applications', appName), join(homedir(), 'Applications', appName))

  const seen = new Set<string>()
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue
    seen.add(candidate)
    try {
      // A partially built sibling must not hide a working in-repo bundle.
      const binary = join(candidate, 'Contents', 'MacOS', 'BotCommandCenterFloat')
      if (!(await stat(binary)).isFile()) continue
      await access(binary, constants.X_OK)
      await access(join(candidate, 'Contents', 'Info.plist'))
      return candidate
    } catch {
      // Try next candidate.
    }
  }
  return null
}

function isLoopbackAddress(addr: string | undefined): boolean {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

function tokensEqual(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(provided, 'utf8')
  if (a.byteLength !== b.byteLength) return false
  return timingSafeEqual(a, b)
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload, 'utf8')
  })
  res.end(payload)
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.byteLength
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error('Request body too large'), { statusCode: 413 })
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    throw Object.assign(new Error('Invalid JSON body'), { statusCode: 400 })
  }
}

async function writeDiscoveryFileAtomically(filePath: string, info: BridgeDiscoveryInfo): Promise<void> {
  const dir = dirname(filePath)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tmpFile = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  const content = `${JSON.stringify(info, null, 2)}\n`
  await writeFile(tmpFile, content, { encoding: 'utf8', mode: 0o600 })
  try {
    await chmod(tmpFile, 0o600)
  } catch {
    // Ignore chmod error on platforms without POSIX permissions.
  }
  await rename(tmpFile, filePath)
}

async function removeDiscoveryFileIfOwned(filePath: string, expectedToken: string): Promise<void> {
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<BridgeDiscoveryInfo>
    if (typeof parsed.token === 'string' && tokensEqual(expectedToken, parsed.token)) {
      await unlink(filePath)
    }
  } catch {
    // Already removed, unreadable, or owned by a newer worker instance.
  }
}

// Include keys as well as data, with a stable order independent of parallel
// disk reads or Bot sorting. Sending {} explicitly also clears removed images.
function hashAvatarAssets(assets: BotsSnapshot['avatarAssets']): string {
  const hash = createHash('sha256')
  for (const key of Object.keys(assets).sort()) {
    hash.update(key).update('\0').update(assets[key]).update('\0')
  }
  return hash.digest('hex')
}

function snapshotForClient(snapshot: BotsSnapshot, hash: string, known?: string | null) {
  const { avatarAssets, ...rest } = snapshot
  return { ...rest, avatarAssetsHash: hash, ...(hash === known ? {} : { avatarAssets }) }
}

export async function startLocalBridge(
  handlers: LocalBridgeHandlers,
  options?: LocalBridgeOptions
): Promise<LocalBridgeHandle> {
  const discoveryFile = options?.discoveryFile ?? DEFAULT_BRIDGE_FILE
  const orcaAppPath = options?.orcaAppPath !== undefined ? options.orcaAppPath : resolveOrcaAppPath()
  const token = randomBytes(32).toString('hex')
  // Each connection starts independently. A new client has no cached images.
  const sseClients = new Map<ServerResponse, { isFloat: boolean; avatarHash?: string }>()
  let floatCount = 0
  let closed = false

  function removeClient(client: ServerResponse): void {
    const state = sseClients.get(client)
    if (!state) return
    sseClients.delete(client)
    if (state.isFloat) {
      floatCount -= 1
      if (floatCount === 0) handlers.onFloatConnectionChange?.(false)
    }
  }

  function writeFrame(client: ServerResponse, frame: string): boolean {
    if (!client.destroyed && !client.writableEnded) {
      try {
        // A false write result indicates backpressure, not a failed delivery.
        client.write(frame)
        return true
      } catch {
        client.destroy()
      }
    }
    removeClient(client)
    return false
  }

  const server: Server = createServer(async (req, res) => {
    try {
      if (!isLoopbackAddress(req.socket.remoteAddress)) {
        sendJson(res, 403, { ok: false, error: 'loopback_only' })
        return
      }

      // Reject browser cross-origin requests to prevent CSRF / DNS rebinding attacks.
      if (req.headers.origin) {
        sendJson(res, 403, { ok: false, error: 'origin_not_allowed' })
        return
      }

      const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : ''
      const providedToken = authHeader.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : ''
      if (!providedToken || !tokensEqual(token, providedToken)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' })
        return
      }

      const method = req.method ?? 'GET'
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const pathname = url.pathname

      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, {
          ok: true,
          version: BRIDGE_VERSION,
          pid: process.pid,
          orcaAppPath,
          floatConnected: floatCount > 0,
          activeWorkspaceId: handlers.getActiveWorkspaceId()
        })
        return
      }

      if (method === 'GET' && pathname === '/snapshot') {
        const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true'
        const snapshot = await handlers.getSnapshot(force)
        sendJson(res, 200, {
          ok: true,
          snapshot: snapshotForClient(snapshot, hashAvatarAssets(snapshot.avatarAssets), url.searchParams.get('avatarAssetsHash')),
          activeWorkspaceId: handlers.getActiveWorkspaceId(),
          orcaAppPath
        })
        return
      }

      if (method === 'GET' && pathname === '/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive'
        })
        res.write(': connected\n\n')
        // A diagnostic subscriber must not suppress launching the actual app.
        const isFloat = url.searchParams.get('client') === 'float'
        sseClients.set(res, { isFloat })
        res.once('close', () => removeClient(res))
        if (isFloat) {
          floatCount += 1
          if (floatCount === 1) handlers.onFloatConnectionChange?.(true)
        }
        // Opt-in bootstrap for WKWebView. The first frame replaces the parallel
        // HTTP fetch and also primes this connection's per-client asset hash.
        if (url.searchParams.get('snapshot') === '1') {
          const snapshot = await handlers.getSnapshot(false)
          if (sseClients.has(res) && sseClients.get(res)?.avatarHash === undefined) {
            broadcast('snapshot', { snapshot, activeWorkspaceId: handlers.getActiveWorkspaceId() }, res)
          }
        }
        return
      }

      if (method === 'POST' && pathname === '/open-chat') {
        const body = (await readJsonBody(req)) as OpenChatInput
        const result = await handlers.openChat(body)
        sendJson(res, 200, {
          ...result,
          activeWorkspaceId: handlers.getActiveWorkspaceId()
        })
        return
      }

      if (method === 'POST' && pathname === '/open-group') {
        const body = (await readJsonBody(req)) as OpenGroupChatInput
        const result = await handlers.openGroupChat(body)
        sendJson(res, 200, {
          ...result,
          activeWorkspaceId: handlers.getActiveWorkspaceId()
        })
        return
      }

      if (method === 'POST' && pathname === '/list-chats') {
        const body = (await readJsonBody(req)) as ListChatsInput
        const result = await handlers.listChats(body)
        sendJson(res, 200, result)
        return
      }

      sendJson(res, 404, { ok: false, error: 'not_found' })
    } catch (err) {
      const statusCode = (err as { statusCode?: number } | null)?.statusCode ?? 500
      const message = err instanceof Error ? err.message : String(err)
      if (!res.headersSent) {
        sendJson(res, statusCode, { ok: false, error: message })
      } else {
        res.end()
      }
    }
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (err: Error) => {
      server.off('listening', onListening)
      rejectListen(err)
    }
    const onListening = () => {
      server.off('error', onError)
      resolveListen()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(0, '127.0.0.1')
  })

  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('Failed to resolve local bridge port')
  }
  const port = address.port

  const pingTimer = setInterval(() => {
    for (const client of sseClients.keys()) {
      writeFrame(client, ': ping\n\n')
    }
  }, SSE_PING_INTERVAL_MS)
  if (typeof pingTimer.unref === 'function') {
    pingTimer.unref()
  }

  await writeDiscoveryFileAtomically(discoveryFile, {
    version: BRIDGE_VERSION,
    port,
    token,
    pid: process.pid,
    orcaAppPath,
    updatedAt: Date.now()
  })

  function broadcast(event: string, data: unknown, only?: ServerResponse): boolean {
    if (closed || sseClients.size === 0) return false
    let sent = false
    const payload = data as { snapshot?: BotsSnapshot }
    const snapshot = event === 'snapshot' ? payload?.snapshot : undefined
    const hash = snapshot && hashAvatarAssets(snapshot.avatarAssets)
    // At most two encodings for a fan-out, and no base64 serialization when
    // all clients have already received this exact set of avatars.
    const frames = new Map<boolean, string>()
    for (const [client, state] of sseClients) {
      if (only && client !== only) continue
      if (event === 'control' && !state.isFloat) continue
      const known = state.avatarHash
      const omit = hash !== undefined && hash === known
      let frame = frames.get(omit)
      if (!frame) {
        const body = snapshot && hash
          ? { ...payload, snapshot: snapshotForClient(snapshot, hash, known) }
          : data
        frame = `event: ${event}\ndata: ${JSON.stringify(body)}\n\n`
        frames.set(omit, frame)
      }
      if (writeFrame(client, frame)) {
        sent = true
        if (hash) state.avatarHash = hash
      }
    }
    return sent
  }

  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    clearInterval(pingTimer)
    for (const client of sseClients.keys()) {
      removeClient(client)
      try {
        client.end()
      } catch {
        // Ignore stream shutdown errors.
      }
    }
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose())
    })
    await removeDiscoveryFileIfOwned(discoveryFile, token)
  }

  return { port, token, discoveryFile, get floatConnected() { return floatCount > 0 }, broadcast, close }
}
