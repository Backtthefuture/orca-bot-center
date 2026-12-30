// Optional, read-only compatibility adapter. All routing comes from the local
// environment list. No panel-provided path, RPC name, target or options.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { currentOrcaResources } from './cli'
import { parseDbBotGroups, parseMascotId, type LocalBotMeta, type ParsedDbGroup, type RawBotEntry } from './data'
import type { CatalogStatus } from './protocol'

const exec = promisify(execFile)
const CLIENT = 'cli/runtime/client.js'
const STORE = 'shared/remote-runtime/host-store/runtime-environment-store-execution.js'
const BUDGET = 2800
// Refresh once per default poll. A grace interval covers ordinary CLI latency,
// but never grants a stale/failed target permission to open a folder.
export const CACHE_MS = 30_000
export const FRESH_MS = 60_000
const LOCAL_RETRY_MS = 1000
const FORCE_GAP_MS = 3000
export const currentProfile = () => process.env.ORCA_USER_DATA_PATH || join(homedir(), 'Library', 'Application Support', 'orca')

export interface Environment {
  id: string
  name: string
  pairingRevision: number
  runtimeId?: string
}

function safeId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(value)
}

export function parseEnvironments(text: string): Environment[] {
  const parsed = JSON.parse(text)
  const rows = (parsed?.result ?? parsed)?.environments
  if (parsed?.ok === false || !Array.isArray(rows)) throw new Error('环境目录不可用')
  const result: Environment[] = []
  const ids = new Set<string>()
  for (const row of rows) {
    if (row?.id === 'local') continue
    if (!safeId(row?.id) || typeof row.name !== 'string' || !row.name.trim() ||
      !Number.isSafeInteger(row.pairingRevision) || row.pairingRevision < 0 || ids.has(row.id)) {
      throw new Error('配对身份无法确认')
    }
    ids.add(row.id)
    result.push({ id: row.id, name: row.name, pairingRevision: row.pairingRevision,
      ...(safeId(row.runtimeId) ? { runtimeId: row.runtimeId } : {}) })
  }
  return result
}

// server.on is the CLI's explicit selector. server.name is display-only.
export function environmentFor(selector: string, targets: readonly Environment[]): Environment | undefined {
  if (!selector || selector === 'local') return
  const matches = targets.filter((e) => e.id === selector || e.name === selector || `runtime:${e.id}` === selector)
  if (matches.length === 1) return matches[0]
}

// The host's own app supplies the read-only client, so this is the version of
// THIS computer, never the peer's. Version bounds here hid every paired group
// twice: once above the newest known release, once below 1.4.298 although
// 1.4.295 reads the same directory. So there is only the oldest release that was
// tried. The bundle files, the exports and the validated reply prove the rest.
const OLDEST = [1, 4, 295]
export function supportedVersion(version: string): boolean {
  if (!/^\d{1,3}\.\d{1,3}\.\d{1,4}$/.test(version)) return false
  const parts = version.split('.').map(Number)
  const i = parts.findIndex((n, at) => n !== OLDEST[at])
  return i < 0 || parts[i] > OLDEST[i]
}

interface Layout { out: string; executable: string; version: string; compatible: boolean }

export async function probeLayout(resources = currentOrcaResources()): Promise<Layout | null> {
  if (!resources) return null
  try {
    const contents = await realpath(dirname(resources))
    const { stdout } = await exec('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(contents, 'Info.plist')],
      { timeout: 1000, maxBuffer: 256 * 1024 })
    const { CFBundleIdentifier, CFBundleExecutable, CFBundleShortVersionString: version } = JSON.parse(stdout)
    if (CFBundleIdentifier !== 'com.stablyai.orca' || typeof version !== 'string' ||
      typeof CFBundleExecutable !== 'string' || !/^[\w .-]+$/.test(CFBundleExecutable)) return null
    const executable = join(contents, 'MacOS', CFBundleExecutable)
    const out = join(contents, 'Resources/app.asar.unpacked/out')
    if (await realpath(out) !== out) return null
    const usable = async (path: string) => (await lstat(path)).isFile() && await realpath(path) === path
    const compatible = supportedVersion(version) && await (async () => {
      await access(executable, constants.X_OK)
      return await usable(executable) && await usable(join(out, CLIENT)) && await usable(join(out, STORE))
    })().catch(() => false)
    return { out, executable, version, compatible }
  } catch {
    return null
  }
}

// Keep a proven layout for the life of the worker. A failed probe (a slow
// plutil, an app being replaced) is not proof of anything, so probe again.
export function layoutProbe(probe: () => Promise<Layout | null> = probeLayout) {
  let current: Promise<Layout | null> | undefined
  return () => {
    const pending = current ??= probe().catch(() => null).then(layout => {
      if (!layout?.compatible) current = undefined
      return layout
    })
    return pending
  }
}
export const hostLayout = layoutProbe()

export async function mascotDirectory(): Promise<string | null> {
  const layout = await hostLayout()
  if (!layout) return null
  const dir = join(layout.out, 'renderer/assets')
  return await realpath(dir).catch(() => '') === dir ? dir : null
}

export interface CatalogReply {
  groups?: unknown[]
  bots?: unknown[]
  unsupported?: boolean
  /** The adapter could not read this computer's own app. The peer was never asked. */
  local?: boolean
}
export interface CatalogTransport {
  lists(target: Environment): Promise<CatalogReply>
  avatar(target: Environment | null, botId: string): Promise<string | null>
}

// One short-lived Electron-as-Node process per target. Do not inherit NODE_OPTIONS,
// pairing secrets, remote selectors or shell search paths. Project data *before*
// crossing the process boundary. Each list can complete without the other.
const READER = String.raw`
const [out, env, expectedRuntime, botId] = process.argv.slice(1)
const { join } = require('node:path')
const result = {}
let done = false
function finish() {
  if (done) return
  done = true
  process.stdout.write(JSON.stringify(result), () => process.exit(0))
}
const text = (s,n=256) => typeof s === 'string' && s.length <= n ? s : undefined
function member(m) {
  return { botId: text(m?.botId), hostId: text(m?.hostId), environmentId: text(m?.environmentId),
    runtimeId: text(m?.runtimeId), sessionId: text(m?.sessionId) }
}
function group(g) {
  return { id: text(g?.id), name: text(g?.name), icon: text(g?.icon,32), hostId: text(g?.hostId),
    folderWorkspaceId: text(g?.folderWorkspaceId),
    members: g.members.map(member), remoteMembers: (g.remoteMembers ?? []).map(member),
    latest: g.latest && { text: text(g.latest.text,500), authorName: text(g.latest.authorName), at: g.latest.at } }
}
function bot(b) {
  return { id: text(b.id), avatar: text(b.avatar), avatarColor: text(b.avatarColor,16) }
}
function accept(r) {
  if (!r?.ok || (expectedRuntime && r._meta?.runtimeId !== expectedRuntime)) throw Error()
  return r.result
}
function failure(e) {
  if (/unsupported|method_not_found|unknown_method|not_supported|incompatible/i.test(String(e?.code || e?.response?.error?.code))) {
    result.unsupported = true
  }
}
// A moved module or a renamed export is a layout this adapter cannot read.
// Report that, instead of crashing into an indistinguishable timeout.
let client
try {
  require(join(out, '${STORE}')).useInlineEnvironmentStoreForCli()
  const { RuntimeClient } = require(join(out, '${CLIENT}'))
  client = new RuntimeClient(undefined, 2250, null, env || null)
  if (typeof client.call !== 'function') throw Error()
} catch { result.unsupported = result.local = true }
setTimeout(finish, 2400)
if (!client || result.unsupported) finish()
else if (botId) {
  client.call('bots.avatar.read', {botId}).then(r => {
    const png = accept(r).png
    if (png === null || (typeof png === 'string' && png.length <= 2796204)) result.png = png
  }).catch(failure).finally(finish)
} else {
  Promise.allSettled([
    client.call('bots.groups.list').then(r => { result.groups = accept(r).groups.map(group) }).catch(failure),
    client.call('bots.list').then(r => { result.bots = accept(r).bots.map(bot) }).catch(failure)
  ]).then(finish)
}
`

export function runtimeTransport(layout: Promise<Layout | null> | (() => Promise<Layout | null>) = hostLayout, profile = currentProfile()): CatalogTransport {
  async function read(target: Environment | null, botId = '') {
    const app = await (typeof layout === 'function' ? layout() : layout)
    if (!app?.compatible) return { unsupported: true, local: true }
    if (target && (!safeId(target.id) || target.id === 'local')) throw new Error('配对节点无效')
    const { stdout } = await exec(app.executable, ['-e', READER, '--', app.out, target?.id ?? '', target?.runtimeId ?? '', botId],
      { cwd: app.out, timeout: BUDGET, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
        env: { HOME: homedir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin', ELECTRON_RUN_AS_NODE: '1',
          ORCA_USER_DATA_PATH: profile, LANG: 'en_US.UTF-8' } })
    return JSON.parse(stdout)
  }
  return {
    async lists(target) { return read(target) },
    async avatar(target, botId) {
      if (!safeId(botId)) throw new Error('Bot 身份无效')
      const res = await read(target, botId)
      if (res?.png === null || typeof res?.png === 'string') return res.png
      throw new Error('头像读取失败')
    }
  }
}

export function uploadVersion(value?: string | null): string | undefined {
  return value?.match(/^upload:([a-zA-Z0-9_.:-]{1,128})$/)?.[1]
}

export function uploadKey(profile: string, host: string, id: string, version: string, revision = 0) {
  return 'upload:' + createHash('sha256').update(JSON.stringify([profile, host, id, version, revision])).digest('hex')
}

function metadata(rows: unknown[], target: Environment, profile: string): Map<string, LocalBotMeta> {
  const result = new Map<string, LocalBotMeta>()
  for (const row of rows) {
    const b = row as { id?: string; avatar?: string; avatarColor?: string }
    if (!safeId(b?.id) || result.has(b.id)) throw new Error('Bot 身份无效')
    const value = typeof b.avatar === 'string' ? b.avatar : ''
    const version = uploadVersion(value)
    const avatar = parseMascotId(value) || version || /^\p{Extended_Pictographic}[\p{Extended_Pictographic}\uFE0F\u200D\p{Emoji_Modifier}]*$/u.test(value) ? value : undefined
    result.set(b.id, { id: b.id, avatar, avatarColor: typeof b.avatarColor === 'string' ? b.avatarColor : undefined,
      ...(version ? { avatarKey: uploadKey(profile, target.id, b.id, version, target.pairingRevision) } : {}) })
  }
  return result
}

function nativeGroups(rows: unknown[], target: Environment, targets: Environment[]) {
  const result: ParsedDbGroup[] = []
  const ids = new Set<string>()
  for (const row of rows) {
    const g = row as Record<string, unknown>
    if (!safeId(g?.id) || ids.has(g.id) || typeof g.name !== 'string' || !g.name.trim() ||
      (g.hostId != null && g.hostId !== 'local') || !Array.isArray(g.members) ||
      (g.remoteMembers != null && !Array.isArray(g.remoteMembers))) throw new Error('群目录不完整')
    ids.add(g.id)
    // A foreign environmentId is private to the source computer. Only a
    // common, unambiguous runtime identity may bind a forwarded reference.
    const members: {botId: string; hostId: string; sessionId?: string}[] = []
    let unresolved = 0
    function add(m: Record<string, unknown>, remote: boolean) {
      const host = m?.hostId ?? m?.host ?? m?.environmentId
      if (!safeId(m?.botId)) throw new Error('成员身份无效')
      if (!remote && (!host || host === 'local')) {
        // Only used to tell which room a question was asked in, never to open.
        members.push({ botId: m.botId, hostId: 'local', ...(typeof m.sessionId === 'string' ? { sessionId: m.sessionId } : {}) })
      } else {
        const matches = targets.filter(t => t.runtimeId && t.runtimeId === m.runtimeId && t.id !== target.id)
        if (matches.length === 1) members.push({ botId: m.botId, hostId: matches[0].id })
        else unresolved++
      }
    }
    for (const m of g.members) add(m, false)
    for (const m of (g.remoteMembers ?? []) as Record<string, unknown>[]) add(m, true)
    const [group] = parseDbBotGroups([{ id: g.id, record: JSON.stringify({ id: g.id, name: g.name,
      icon: g.icon, folderWorkspaceId: g.folderWorkspaceId, members }) }],
      [{ group_id: g.id, latest: g.latest ? JSON.stringify(g.latest) : null }], target.id)
    if (!group) throw new Error('群目录无效')
    group.unresolvedMembers = unresolved
    result.push(group)
  }
  return result
}

// The last good directory of each peer, for a restart while a peer is being
// updated or is out of reach. Display only: it never restores freshUntil, so a
// saved room cannot be opened until its own node has confirmed it again.
export interface SavedCatalog {
  version: 1
  entries: { target: Environment; groups: unknown[]; bots: unknown[]; roster: RawBotEntry[] }[]
}
const MAX_SAVED_BYTES = 512 * 1024

// Message previews are private and change constantly. They stay in memory.
function withoutPreview(row: unknown) {
  const { latest: _latest, ...group } = row as Record<string, unknown>
  return group
}

interface CachedTarget {
  target: Environment
  groups?: unknown[]
  rawBots?: unknown[]
  bots?: Map<string, LocalBotMeta>
  roster?: RawBotEntry[]
  freshUntil?: number
  status: CatalogStatus
  local?: boolean
  failures: number
  retryAt: number
  askedAt?: number
}

export interface CatalogSlice {
  target: Environment
  groups: ParsedDbGroup[]
  bots: Map<string, LocalBotMeta>
  status: CatalogStatus
  /** With 'unsupported': the cause is on this computer, not on the peer. */
  local?: boolean
  freshUntil?: number
  /** Still being read. The rest is what was known before. */
  pending?: boolean
}

/** Whether `work` finished in time. It keeps running either way. No limit: 0. */
export async function inTime(work: Promise<unknown>, limitMs: number): Promise<boolean> {
  if (!limitMs) return work.then(() => true)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work.then(() => true), new Promise<boolean>(resolve => { timer = setTimeout(resolve, limitMs, false) })])
  } finally { clearTimeout(timer) }
}

export class PairedCatalog {
  /** A peer answered after a caller stopped waiting for it. */
  onLate?: () => void
  private cache = new Map<string, CachedTarget>()
  private pending = new Map<string, Promise<void>>()
  private active = 0
  private queue: (() => void)[] = []
  private targets: Environment[] = []
  readonly profile: string
  private transport: CatalogTransport
  private now: () => number

  constructor(transport = runtimeTransport(), profile = currentProfile(), now = Date.now) {
    this.transport = transport
    this.profile = profile
    this.now = now
  }

  private key(t: Environment) { return JSON.stringify([this.profile, t.id, t.pairingRevision]) }

  private async limited<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= 2) await new Promise<void>(resolve => this.queue.push(resolve))
    else this.active++
    try { return await fn() }
    finally {
      const next = this.queue.shift()
      if (next) next()
      else this.active--
    }
  }

  private refresh(t: Environment, entry: CachedTarget, force: boolean): Promise<void> {
    const key = this.key(t)
    const ongoing = this.pending.get(key)
    if (ongoing) return ongoing
    // The owner's own refresh must do something, or the button looks broken.
    const wait = force && entry.failures ? (entry.askedAt ?? 0) + FORCE_GAP_MS : force ? 0 : entry.retryAt
    if (wait > this.now()) return Promise.resolve()
    const pending = this.limited(async () => {
      if (this.cache.get(key) !== entry) return
      let reply: CatalogReply = {}
      try { reply = await this.transport.lists(t) } catch { /* timed out or inaccessible */ }
      let gotGroups = false
      let gotBots = false
      if (Array.isArray(reply?.groups)) {
        try {
          nativeGroups(reply.groups, t, this.targets)
          entry.groups = reply.groups
          entry.freshUntil = this.now() + FRESH_MS
          entry.status = reply.groups.length ? 'ready' : 'empty'
          gotGroups = true
        } catch { /* keep last valid directory */ }
      }
      if (Array.isArray(reply?.bots)) {
        try { entry.bots = metadata(reply.bots, t, this.profile); entry.rawBots = reply.bots; gotBots = true }
        catch { /* keep last valid metadata */ }
      }
      entry.local = !gotGroups && !!reply?.unsupported && !!reply.local
      if (!gotGroups) {
        entry.status = reply?.unsupported ? 'unsupported' : gotBots ? 'syncing' : 'unreachable'
        entry.freshUntil = undefined
      }
      entry.failures = gotGroups && gotBots ? 0 : Math.min(4, entry.failures + 1)
      // Backing off protects a struggling peer. A cause on this computer, such
      // as a slow start, never reached the peer and usually clears in seconds.
      entry.askedAt = this.now()
      entry.retryAt = this.now() + (entry.local ? LOCAL_RETRY_MS : entry.failures ? 15_000 * 2 ** entry.failures : CACHE_MS)
    }).finally(() => this.pending.delete(key))
    this.pending.set(key, pending)
    return pending
  }

  save(): SavedCatalog | null {
    const entries: SavedCatalog['entries'] = []
    for (const { target, groups, rawBots, roster } of this.cache.values()) {
      if (groups) entries.push({ target, groups: groups.map(withoutPreview), bots: rawBots ?? [], roster: roster ?? [] })
    }
    const saved: SavedCatalog = { version: 1, entries }
    return Buffer.byteLength(JSON.stringify(saved)) <= MAX_SAVED_BYTES ? saved : null
  }

  // A live entry always wins. sync() drops a saved peer that is no longer
  // paired, or that was paired again since (its revision is part of the key).
  restore(raw: unknown) {
    const saved = raw as SavedCatalog | null
    if (saved?.version !== 1 || !Array.isArray(saved.entries)) return
    const rows = saved.entries.filter(e => safeId(e?.target?.id) && e.target.id !== 'local' &&
      typeof e.target.name === 'string' && Number.isSafeInteger(e.target.pairingRevision) && Array.isArray(e.groups))
    const known = rows.map(e => e.target)
    for (const { target, groups, bots, roster } of rows) {
      const key = this.key(target)
      if (this.cache.has(key)) continue
      try {
        nativeGroups(groups, target, known)
        const rawBots = Array.isArray(bots) ? bots : []
        this.cache.set(key, { target, groups, rawBots, bots: metadata(rawBots, target, this.profile),
          roster: (Array.isArray(roster) ? roster : []).filter(b => safeId(b?.id) && typeof b.name === 'string' && b.host === target.id),
          status: 'syncing', failures: 0, retryAt: 0 })
      } catch { /* A damaged entry is worth no more than an absent one. */ }
    }
  }

  // If enumeration itself failed, suspend access but retain the last good
  // slices. A successful empty enumeration means removal and purges them.
  suspend(): CatalogSlice[] {
    this.targets = []
    return this.saved()
  }

  /** What is known already, without asking anyone or changing any access. */
  saved(): CatalogSlice[] {
    // This is a display-only projection. It carries neither freshUntil nor
    // authorization to read new remote uploads from the old pairing.
    const entries = [...this.cache.values()]
    const known = entries.map(e => e.target)
    return entries.map(entry => ({
      target: entry.target,
      groups: nativeGroups(entry.groups ?? [], entry.target, known),
      bots: entry.bots ?? new Map(),
      status: 'syncing'
    }))
  }

  previouslyListed(target: Environment, id: string) {
    return this.cache.get(this.key(target))?.roster?.some(b => b.id === id) ?? false
  }

  async sync(targets: Environment[], force = false, patienceMs = 0): Promise<CatalogSlice[]> {
    this.targets = targets.filter(t => safeId(t.id) && t.id !== 'local')
    const keep = new Set(this.targets.map(t => this.key(t)))
    for (const k of this.cache.keys()) if (!keep.has(k)) this.cache.delete(k)
    return Promise.all(this.targets.map(async target => {
      const key = this.key(target)
      const entry: CachedTarget = this.cache.get(key) ?? { target, status: 'syncing', failures: 0, retryAt: 0 }
      entry.target = target
      this.cache.set(key, entry)
      const work = this.refresh(target, entry, force)
      const pending = !await inTime(work, patienceMs)
      if (pending) void work.then(() => this.onLate?.())
      const expired = entry.freshUntil && entry.freshUntil <= this.now()
      return { target, groups: nativeGroups(entry.groups ?? [], target, this.targets), bots: entry.bots ?? new Map(),
        status: expired ? 'syncing' : entry.status, freshUntil: entry.freshUntil, ...(entry.local ? { local: true } : {}), ...(pending ? { pending } : {}) }
    }))
  }

  keepRoster(target: Environment, bots: RawBotEntry[], offline: boolean) {
    const entry = this.cache.get(this.key(target))
    if (!entry) return []
    if (!offline) entry.roster = bots.filter(b => b.host === target.id)
    return offline ? (entry.roster ?? []).map(b => ({ ...b, hostLabel: target.name })) : []
  }

  async readUpload(host: string, id: string, key: string) {
    const target = this.targets.find(t => t.id === host)
    const valid = () => host === 'local' || (target && this.cache.get(this.key(target))?.bots?.get(id)?.avatarKey === key)
    if (!valid()) throw new Error('头像版本不可用')
    return this.limited(async () => {
      if (!valid()) throw new Error('头像版本已过期')
      return this.transport.avatar(target ?? null, id)
    })
  }
}
