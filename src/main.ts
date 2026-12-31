// Trusted worker for Bot Command Center.
// Aggregates local and remote Orca bots, infers live statuses, reads real Orca bot groups & avatars,
// answers panel RPC requests, and keeps the status bar summary in sync.

import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { access, lstat, readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { extname, join } from 'node:path'
import { isDeepStrictEqual, promisify } from 'node:util'
import type { Disposable, JsonValue, OrcaWorkerApi } from 'orca/worker'
import { findCurrentFloatApp, startLocalBridge, type LocalBridgeHandle, type OrcaAction } from './bridge'
import { buildFloatApp, currentFloatDigest, FloatBuildError, FIRST_BUILD, UPDATE_BUILD } from './float-build'
import { AvatarStore } from './avatars'
import { currentProfile, environmentFor, FRESH_MS, inTime, mascotDirectory, PairedCatalog, parseEnvironments,
  uploadKey, uploadVersion, type CatalogSlice } from './orca-catalog'
import { isCliUnavailable, resolveOrcaCli } from './cli'
import { NeedsStore, normalizeSeen, RECENT_MS, type NeedsTarget } from './needs'
import './protocol'
import type {
  BotChatItem,
  BotGroup,
  BotItem,
  BotsSnapshot,
  CatalogStatus,
  ColorScheme,
  CustomGroupConfig,
  FloatStatus,
  ListChatsInput,
  ListChatsOutput,
  MarkNeedSeenInput,
  MarkNeedSeenOutput,
  OpenChatInput,
  OpenChatOutput,
  OpenFloatWindowOutput,
  OpenGroupChatInput,
  OpenGroupChatOutput,
  PinnedTargetsConfig,
  SetHostAliasInput,
  SetHostAliasOutput,
  UpdatePinnedTargetInput,
  UpdatePinnedTargetOutput
} from './protocol'
import {
  applyPinnedTargetAction,
  buildBotsSnapshot,
  countStatuses,
  findBotHomeFolderWorkspaceId,
  formatStatusBarSummary,
  groupWorkspaceSafe,
  inferBotStatus,
  isBotGroupProxyChat,
  isGroupMemberProxySessionId,
  latestExchange,
  normalizeCustomGroups,
  normalizeFolderWorkspaceSelector,
  normalizePinnedTargets,
  parseBotChatsJson,
  parseBotRosterJson,
  parseBotRosterText,
  parseDbBotGroups,
  parseMascotId,
  parseWorktreePageJson,
  sortBots,
  sortGroupsByPinned,
  type DbBotGroupRow,
  type DbBotGroupSidebarRow,
  type LiveAgentSignal,
  type LocalBotMeta,
  type NodeState,
  type ParsedDbGroup,
  type RawBotEntry,
  type WorktreeRecord
} from './data'

const execFileAsync = promisify(execFile)

const STORAGE_CUSTOM_GROUPS = 'customGroups'
const STORAGE_PINNED_TARGETS = 'pinnedTargets'
const PIN_ACTIONS: ReadonlySet<unknown> = new Set(['pin', 'unpin', 'moveTop', 'place', 'rename'])
const STORAGE_PAIRED_CATALOG = 'pairedCatalog.v1'
// Written by the panel from Orca's own theme event. The worker has no theme API.
const STORAGE_COLOR_SCHEME = 'ui.colorScheme'
const STORAGE_ROSTER = 'roster.v1'
const STORAGE_NEEDS_SEEN = 'needsSeen.v1'
const STORAGE_HOST_ALIASES = 'hostAliases.v1'
const STATUS_BAR_ID = 'bot-status-summary'
const DEFAULT_REFRESH_SEC = 30
const SNAPSHOT_REUSE_MS = 10_000
// Orca starts this worker before its own services answer. Waiting for the next
// poll would leave an error on screen for half a minute.
const ROSTER_RETRY_MS = [1000, 2000, 4000, 8000, 15_000]
// `bot list` asks every paired computer and waits about four seconds for one
// that is switched off. Past this, go on with the last roster and follow up.
const PATIENCE_MS = 900
const MAX_MARKS = 500
const CLI_TIMEOUT_MS = 8000
const REMOTE_TIMEOUT_MS = 2000
const MAX_CUSTOM_AVATAR_BYTES = 128 * 1024
const MAX_PANEL_POST_BYTES = 220 * 1024
const CLI_UNAVAILABLE = '未找到可用的 Orca CLI，请确认 Orca 安装完整后刷新。'
const READ_FAILED = '暂时没读到 Bot 列表，正在自动重试，也可以手动刷新。'

export type MascotAssetMap = Map<string, string>

export interface WorkerDeps {
  runOrcaCli: (args: string[], timeoutMs?: number) => Promise<string>
  readLocalIdentities: () => Promise<Array<{ id: string; name: string }>>
  readLocalBotMeta: () => Promise<{ byId: Map<string, LocalBotMeta>; byName: Map<string, LocalBotMeta> }>
  readMascotAssets: (mascotIds: readonly string[]) => Promise<MascotAssetMap>
  readDbBotGroups: () => Promise<ParsedDbGroup[]>
  findFloatApp?: () => Promise<string | null>
  buildFloatApp?: typeof buildFloatApp
  /** Source digest this plugin expects from the window. */
  floatDigest?: () => Promise<string | null>
  launchFloatApp?: (args: string[], appPath: string) => Promise<OpenFloatWindowOutput>
  now: () => number
  enablePolling?: boolean
  enableLocalBridge?: boolean
  bridgeDiscoveryFile?: string
  remoteTimeoutMs?: number
  catalog?: PairedCatalog | null
  needs?: NeedsStore | null
  rosterRetryMs?: readonly number[]
  patienceMs?: number
}

interface Roster { bots: RawBotEntry[]; unreachableHosts: string[]; at?: number }

// Names and routes only, for the first second after a restart. Opening a Bot
// still verifies its identity against the live system.
export function restoreRoster(raw: unknown): Roster | null {
  const saved = raw as { version?: unknown; bots?: unknown; unreachableHosts?: unknown } | null
  if (saved?.version !== 1 || !Array.isArray(saved.bots)) return null
  const text = (value: unknown) => typeof value === 'string' && value.trim() ? value : ''
  const bots = saved.bots.flatMap((row): RawBotEntry[] => {
    const b = (row ?? {}) as Record<string, unknown>
    if (!text(b.id) || !text(b.name) || !text(b.host) || text(b.host).startsWith('-')) return []
    return [{ id: text(b.id), name: text(b.name), host: text(b.host), hostLabel: text(b.hostLabel) || text(b.host),
      agent: text(b.agent) || 'unknown', specialty: text(b.specialty), paused: b.paused === true,
      chatsCount: Number.isFinite(b.chatsCount) ? b.chatsCount as number : 1, hasHomeChat: b.hasHomeChat !== false }]
  })
  return bots.length ? { bots, unreachableHosts: Array.isArray(saved.unreachableHosts) ? saved.unreachableHosts.filter(h => !!text(h)) : [] } : null
}

async function defaultRunOrcaCli(args: string[], timeoutMs = CLI_TIMEOUT_MS): Promise<string> {
  // Resolve before spawning. Never replay a command (especially chats open) on another CLI.
  const executable = await resolveOrcaCli()
  const { stdout } = await execFileAsync(executable, args, {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    env: process.env
  })
  return stdout
}

function guessImageMime(filePath: string): string | null {
  const ext = extname(filePath).toLowerCase()
  if (ext === '.png') return 'image/png'
  if (ext === '.webp') return 'image/webp'
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
  if (ext === '.svg') return 'image/svg+xml'
  if (ext === '.gif') return 'image/gif'
  return null
}

async function readImageAsDataUrl(filePath: string): Promise<string | null> {
  const mime = guessImageMime(filePath)
  if (!mime) return null
  try {
    const file = await lstat(filePath)
    if (!file.isFile() || file.size > MAX_CUSTOM_AVATAR_BYTES) return null
    const buf = await readFile(filePath)
    if (buf.byteLength === 0 || buf.byteLength > MAX_CUSTOM_AVATAR_BYTES) return null
    return `data:${mime};base64,${buf.toString('base64')}`
  } catch {
    return null
  }
}

async function findCustomBotAvatarDataUrl(botDir: string, avatarSpec?: string): Promise<string | null> {
  if (avatarSpec?.startsWith('data:image/') && avatarSpec.length <= MAX_CUSTOM_AVATAR_BYTES) return avatarSpec
  const candidates: string[] = []
  candidates.push(
    join(botDir, 'avatar.png'),
    join(botDir, 'avatar.webp'),
    join(botDir, 'avatar.jpg'),
    join(botDir, 'avatar.jpeg'),
    join(botDir, 'avatar.svg')
  )
  for (const filePath of candidates) {
    const url = await readImageAsDataUrl(filePath)
    if (url) return url
  }
  return null
}

// Click validation reads only bot.json. Directory names are slugs, and old
// directories can have the same display name as an active Bot.
export async function readLocalIdentities(botsDir = join(homedir(), '.orca', 'bots')) {
  const entries = await readdir(botsDir, { withFileTypes: true })
  const identities: Array<{ id: string; name: string }> = []
  await Promise.all(entries.filter((entry) => entry.isDirectory()).map(async (entry) => {
    try {
      const bot = JSON.parse(await readFile(join(botsDir, entry.name, 'bot.json'), 'utf8'))
      if (typeof bot?.id === 'string' && bot.id.trim() && typeof bot.name === 'string' && bot.name.trim()) {
        identities.push({ id: bot.id.trim(), name: bot.name.trim() })
      }
    } catch {
      // An unreadable or deleted identity can never authorize a jump.
    }
  }))
  return identities
}

async function defaultReadLocalBotMeta(): Promise<{
  byId: Map<string, LocalBotMeta>
  byName: Map<string, LocalBotMeta>
}> {
  const byId = new Map<string, LocalBotMeta>()
  const byName = new Map<string, LocalBotMeta>()
  const botsDir = join(homedir(), '.orca', 'bots')

  let entries: string[]
  try {
    entries = await readdir(botsDir)
  } catch {
    return { byId, byName }
  }

  await Promise.all(
    entries.map(async (dirName) => {
      const botDir = join(botsDir, dirName)
      const botJsonPath = join(botDir, 'bot.json')
      try {
        const raw = await readFile(botJsonPath, 'utf8')
        const parsed = JSON.parse(raw) as Record<string, unknown>
        const avatar = typeof parsed.avatar === 'string' ? parsed.avatar.trim() : undefined
        const avatarColor = typeof parsed.avatarColor === 'string' ? parsed.avatarColor.trim() : undefined
        const id = typeof parsed.id === 'string' ? parsed.id.trim() : undefined
        const isMascot = Boolean(parseMascotId(avatar))
        const version = uploadVersion(avatar)
        const avatarDataUrl = !isMascot && !version ? await findCustomBotAvatarDataUrl(botDir, avatar) : null
        const meta: LocalBotMeta = {
          id,
          name: typeof parsed.name === 'string' ? parsed.name.trim() : undefined,
          agent: typeof parsed.agent === 'string' ? parsed.agent.trim() : undefined,
          avatar,
          avatarColor,
          avatarDataUrl: avatarDataUrl ?? undefined,
          avatarKey: version && id ? uploadKey(currentProfile(), 'local', id, version) :
            avatarDataUrl && id ? `custom:${createHash('sha256').update(avatarDataUrl).digest('hex')}` : undefined
        }
        if (meta.id) byId.set(meta.id, meta)
        if (meta.name) byName.set(meta.name, meta)
      } catch {
        // Ignore non-bot directories or unreadable bot.json files.
      }
    })
  )

  return { byId, byName }
}

let cachedMascotAssetsDir: string | undefined
let cachedMascotDirFiles: string[] | null = null
const mascotDataUrlCache = new Map<string, string>()

async function resolveMascotAssetsDir(): Promise<{ dir: string; files: string[] } | null> {
  if (cachedMascotAssetsDir && cachedMascotDirFiles) return { dir: cachedMascotAssetsDir, files: cachedMascotDirFiles }
  const dir = await mascotDirectory()
  if (dir) {
    try {
      const files = await readdir(dir)
      if (files.length > 0) {
        cachedMascotAssetsDir = dir
        cachedMascotDirFiles = files
        return { dir, files }
      }
    } catch {
      // Unknown bundle layout. Fall back to the bot's emoji.
    }
  }
  // Not remembered: one slow start must not cost every portrait until a restart.
  return null
}

async function defaultReadMascotAssets(mascotIds: readonly string[]): Promise<MascotAssetMap> {
  const result = new Map<string, string>()
  // The supported bundles use letter + number mascot IDs. A remote value
  // cannot choose an arbitrary asset prefix in the renderer directory.
  const uniqueIds = Array.from(new Set(mascotIds.filter(id => /^[A-Z][0-9]{1,3}$/.test(id))))
  if (uniqueIds.length === 0) return result

  const missing: string[] = []
  for (const id of uniqueIds) {
    const key = `mascot:${id}`
    const cached = mascotDataUrlCache.get(key)
    if (cached) {
      result.set(key, cached)
    } else {
      missing.push(id)
    }
  }
  if (missing.length === 0) return result

  const resolved = await resolveMascotAssetsDir()
  if (!resolved) return result

  await Promise.all(
    missing.map(async (id) => {
      for (const extension of ['webp', 'svg']) {
        const matched = resolved.files.find(file => file.startsWith(id + '-') && file.endsWith('.' + extension) &&
          !/[-_](?:rim|cut)[-_.]/i.test(file))
        if (!matched) continue
        const dataUrl = await readImageAsDataUrl(join(resolved.dir, matched))
        if (!dataUrl) continue
        const key = 'mascot:' + id
        mascotDataUrlCache.set(key, dataUrl)
        result.set(key, dataUrl)
        return
      }
    })
  )

  return result
}

function getCandidateOrchestrationDbPaths(): string[] {
  const home = homedir()
  if (process.env.ORCA_USER_DATA_PATH) return [join(currentProfile(), 'orchestration.db')]
  const paths: string[] = []
  if (process.platform === 'darwin') {
    paths.push(join(home, 'Library', 'Application Support', 'orca', 'orchestration.db'))
  } else if (process.platform === 'win32' && process.env.APPDATA) {
    paths.push(join(process.env.APPDATA, 'orca', 'orchestration.db'))
  } else {
    const xdg = process.env.XDG_CONFIG_HOME || join(home, '.config')
    paths.push(join(xdg, 'orca', 'orchestration.db'))
  }
  paths.push(join(home, '.orca', 'orchestration.db'))
  return Array.from(new Set(paths))
}

async function defaultReadDbBotGroups(): Promise<ParsedDbGroup[]> {
  const merged: ParsedDbGroup[] = []
  const seenIds = new Set<string>()
  let readOk = false

  for (const dbPath of getCandidateOrchestrationDbPaths()) {
    try {
      await access(dbPath)
    } catch {
      continue
    }
    try {
      const { stdout } = await execFileAsync(
        'sqlite3',
        ['-readonly', '-json', dbPath, 'SELECT id, record FROM bot_groups;'],
        { timeout: 3000, maxBuffer: 2 * 1024 * 1024 }
      )
      const trimmed = stdout.trim()
      if (!trimmed) readOk = true
      if (!trimmed) continue
      const rows = JSON.parse(trimmed) as DbBotGroupRow[]
      if (!Array.isArray(rows)) continue
      readOk = true

      let sidebarRows: DbBotGroupSidebarRow[] = []
      try {
        const sidebarRes = await execFileAsync(
          'sqlite3',
          ['-readonly', '-json', dbPath, 'SELECT group_id, latest FROM bot_group_sidebar;'],
          { timeout: 3000, maxBuffer: 2 * 1024 * 1024 }
        )
        const sidebarTrimmed = sidebarRes.stdout.trim()
        if (sidebarTrimmed) {
          const parsedSidebar = JSON.parse(sidebarTrimmed) as DbBotGroupSidebarRow[]
          if (Array.isArray(parsedSidebar)) sidebarRows = parsedSidebar
        }
      } catch {
        // bot_group_sidebar is optional.
      }

      for (const group of parseDbBotGroups(rows, sidebarRows)) {
        if (!seenIds.has(group.id)) {
          seenIds.add(group.id)
          merged.push(group)
        }
      }
    } catch {
      // Gracefully degrade when sqlite3 is unavailable or bot_groups schema/table is absent.
    }
  }

  if (!readOk) throw new Error('本机群目录暂不可用')
  return merged
}

async function defaultLaunchFloatApp(args: string[], appPath: string): Promise<OpenFloatWindowOutput> {
  try {
    // A new process hands over to a current instance and exits, or replaces one
    // built from older sources. Reusing the instance here would keep the old one.
    await execFileAsync('/usr/bin/open', ['-n', '-a', appPath, '--args', ...args], { timeout: 5000 })
    return { ok: true, via: 'open', appPath }
  } catch {
    return { ok: false, message: 'macOS 拒绝打开小窗，请检查应用权限后重试。' }
  }
}

const DEFAULT_DEPS: WorkerDeps = {
  runOrcaCli: defaultRunOrcaCli,
  readLocalIdentities,
  readLocalBotMeta: defaultReadLocalBotMeta,
  readMascotAssets: defaultReadMascotAssets,
  readDbBotGroups: defaultReadDbBotGroups,
  findFloatApp: () => findCurrentFloatApp(import.meta.url),
  buildFloatApp,
  floatDigest: () => currentFloatDigest(),
  launchFloatApp: defaultLaunchFloatApp,
  now: () => Date.now(),
  enablePolling: true,
  enableLocalBridge: true
}

// Orca checks the full project list, not the focused workspace. Ask only after
// the host declined the action. A partial or failed read cannot prove absence.
async function hasGitProject(host: OrcaWorkerApi['host'], runCli: WorkerDeps['runOrcaCli']): Promise<boolean | undefined> {
  try {
    let projects: { kind?: unknown }[]
    let complete: boolean
    if (host.has('project.list')) {
      const list = await host.call('project.list', {}, { signal: AbortSignal.timeout(1000) })
      projects = list.projects
      complete = list.truncated === false
    } else {
      // Older hosts do not expose project.list. Do not probe the filesystem.
      const data = JSON.parse(await runCli(['repo', 'list', '--json'], 1000))
      if (data?.ok !== true || !Array.isArray(data.result)) return undefined
      projects = data.result
      complete = !data.truncated && !data._meta?.truncated
    }
    if (projects.some(p => p?.kind === 'git')) return true
    if (complete && projects.every(p => p?.kind === 'folder')) return false
  } catch {
    // A timeout, unsupported host, or missing read access is inconclusive.
  }
  return undefined
}

async function commandFailure(action: OrcaAction, error: unknown, host: OrcaWorkerApi['host'],
                              runCli: WorkerDeps['runOrcaCli']): Promise<string> {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown }
  const detail = typeof message === 'string' ? message : ''
  // Never forward raw host messages: they can contain paths and identifiers.
  if (code === 'capability_denied' || code === 'consent_required' || code === 'not_permitted') {
    return '请在 Orca 插件设置中检查指挥台的授权'
  }
  if (code === 'unknown_method' || code === 'invalid_params') return '当前 Orca 不支持此操作，请更新 Orca'
  if (code === 'timeout') return 'Orca 响应超时，请稍后重试'
  if (code === 'rate_limited') return '操作太频繁，请稍后重试'
  if (detail.includes('no window open')) return '请先打开 Orca 主窗口'

  // Both a missing Git project and the Settings view produce the same
  // action_unavailable reply, exposed to workers as "unavailable".
  const viewRefused = code === 'action_unavailable' || detail.includes(action + ' cannot run in this view')
  if (action === 'view.tasks' && (viewRefused || code === 'unavailable')) {
    const git = await hasGitProject(host, runCli)
    if (git === false) return '请先在 Orca 中添加 Git 项目'
    if (git && viewRefused) return '请先退出 Orca 设置页面'
    if (viewRefused) return '请退出设置并确认已添加 Git 项目'
  }
  if (viewRefused) return '当前页面无法执行此操作，请返回 Orca 工作区'
  if (action === 'view.tasks') return '暂时无法打开项目任务，请回到 Orca 主窗口重试'
  return 'Orca 未能执行操作，请确认主窗口已打开。'
}

let activeCleanup: (() => Promise<void> | void) | null = null

export function activateWithDeps(orca: OrcaWorkerApi, overrides?: Partial<WorkerDeps>): void {
  if (activeCleanup) {
    void activeCleanup()
    activeCleanup = null
  }

  const enablePolling = overrides?.enablePolling ?? DEFAULT_DEPS.enablePolling
  const enableLocalBridge = overrides?.enableLocalBridge ?? (overrides?.enablePolling === false ? false : DEFAULT_DEPS.enableLocalBridge)
  const deps: WorkerDeps = { ...DEFAULT_DEPS, ...overrides, enablePolling, enableLocalBridge }
  const catalog = overrides?.catalog !== undefined ? overrides.catalog :
    (overrides?.runOrcaCli ? null : new PairedCatalog())
  const needs = overrides?.needs !== undefined ? overrides.needs :
    (overrides?.runOrcaCli ? null : new NeedsStore(deps.runOrcaCli, deps.now))
  const avatars = new AvatarStore(async (bot, key) => {
    if (!catalog) throw new Error('头像读取不可用')
    return catalog.readUpload(bot.host, bot.id, key)
  })
  let lastLocalGroups: ParsedDbGroup[] = []
  const disposables: Disposable[] = []
  const liveSignals = new Map<string, LiveAgentSignal>()

  let cachedSnapshot: BotsSnapshot | null = null
  let snapshotGroupNaturalOrder = new Map<string, number>()
  let latestPinnedTargets: PinnedTargetsConfig | null = null
  let pinnedRevision = 0
  let pinnedWriteQueue: Promise<unknown> = Promise.resolve()
  let inFlightSnapshot: Promise<BotsSnapshot> | null = null
  let activeWorkspaceId: string | null = null
  const remoteChecks = new Map<string, Promise<RemoteCheck>>()
  const pendingChecks = new Map<string, ReturnType<typeof setTimeout>>()
  let localBridge: LocalBridgeHandle | null = null
  let bridgeStartPromise: Promise<void> | null = null
  let floatLaunch: Promise<OpenFloatWindowOutput> | null = null
  let building: Promise<void> | null = null
  const launchAbort = new AbortController()
  let floatStatus: FloatStatus = { connected: false }
  let floatFailureUntil = 0
  let connectTimer: ReturnType<typeof setTimeout> | undefined
  let lastWorktrees: WorktreeRecord[] = []
  let activityTimer: ReturnType<typeof setTimeout> | null = null
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let disposed = false
  let colorScheme: ColorScheme | undefined
  const asColorScheme = (value: unknown) => value === 'light' || value === 'dark' ? value : undefined
  const colorSchemeReady = orca.storage.get(STORAGE_COLOR_SCHEME)
    .then(value => { colorScheme ??= asColorScheme(value) }, () => {})
  let needsSeen: Record<string, string> = {}
  let hostAliases: Record<string, string> = {}
  let startReady: Promise<unknown> = Promise.resolve()
  const prefsReady = Promise.all([
    orca.storage.get(STORAGE_NEEDS_SEEN).then(value => { needsSeen = { ...normalizeSeen(value), ...needsSeen } }, () => {}),
    orca.storage.get(STORAGE_HOST_ALIASES).then(value => { hostAliases = normalizeSeen(value) }, () => {})
  ])
  const nodeLabel = (id: string, name: string) => hostAliases[id] || name
  let needsTimer: ReturnType<typeof setTimeout> | null = null
  const changedBots = new Set<string>()
  let savedCatalog = ''
  const catalogReady = catalog ? orca.storage.get(STORAGE_PAIRED_CATALOG).then(saved => {
    catalog.restore(saved)
    savedCatalog = JSON.stringify(saved)
  }).catch(() => {}) : Promise.resolve()

  let lastRoster: Roster | null = null
  let savedRoster = ''
  const rosterReady = orca.storage.get(STORAGE_ROSTER).then(value => {
    lastRoster ??= restoreRoster(value)
  }).catch(() => {})
  const rosterRetryMs = deps.rosterRetryMs ?? (enablePolling ? ROSTER_RETRY_MS : [])
  const patienceMs = deps.patienceMs ?? (enablePolling ? PATIENCE_MS : 0)
  let rosterRead: Promise<Roster> | null = null
  let lateRoster: Roster | null = null
  if (catalog) catalog.onLate = scheduleRefresh
  let retries = 0
  let retryTimer: ReturnType<typeof setTimeout> | null = null

  function saveRoster(roster: Roster) {
    const { bots, unreachableHosts } = roster
    const next = { version: 1, bots, unreachableHosts }
    const text = JSON.stringify(next)
    if (disposed || text === savedRoster || Buffer.byteLength(text) > 512 * 1024) return
    savedRoster = text
    void orca.storage.set(STORAGE_ROSTER, next as unknown as JsonValue).catch(() => { savedRoster = '' })
  }

  // Only for causes on this computer. An unreachable peer has its own back-off.
  function retrySoon(failed: boolean) {
    if (!failed) { retries = 0; return }
    if (disposed || retryTimer || retries >= rosterRetryMs.length) return
    retryTimer = setTimeout(() => {
      retryTimer = null
      if (!disposed) void refreshAndBroadcast(true, false).catch(() => {})
    }, rosterRetryMs[retries++])
    retryTimer.unref?.()
  }

  // Write only what changed. A failed write just means an older copy next time.
  function saveCatalog() {
    const next = catalog?.save()
    const text = JSON.stringify(next)
    if (!next || disposed || text === savedCatalog) return
    savedCatalog = text
    void orca.storage.set(STORAGE_PAIRED_CATALOG, next as unknown as JsonValue).catch(() => { savedCatalog = '' })
  }

  function needsTargets(snapshot: BotsSnapshot): NeedsTarget[] {
    // A name-only or unverified identity cannot be asked about safely.
    const unverified = new Set(snapshot.hosts.filter(h => h.routeUnavailable).map(h => h.id))
    return snapshotBots(snapshot).filter(b => !b.id.startsWith('name:') && !unverified.has(b.host) && !b.host.startsWith('unverified:'))
      .map(b => ({ host: b.host, id: b.id, name: b.name }))
  }

  function attachNeeds(snapshot: BotsSnapshot): void {
    const view = needs?.view(needsTargets(snapshot), needsSeen, new Set(snapshot.unreachableHosts))
    if (!view) return
    // A question asked in a shared room has to lead back to that room. Its
    // member session is internal and must never be opened as a private chat.
    const rooms = new Map<string, string>()
    for (const group of snapshot.groups) for (const m of group.memberSessions ?? []) {
      rooms.set(JSON.stringify([group.host || 'local', m.sessionId]), group.id)
    }
    for (const item of view.items) {
      // Rooms get new member sessions over time. The one room on the same
      // computer that still has this name is the room the question belongs to.
      const named = item.roomName ? snapshot.groups.filter(g => g.source === 'db' && (g.host || 'local') === item.host && g.name === item.roomName) : []
      const groupId = item.chatId && rooms.get(JSON.stringify([item.host, item.chatId])) || (named.length === 1 ? named[0].id : undefined)
      if (groupId) item.groupId = groupId
      if (isGroupMemberProxySessionId(item.chatId)) {
        item.chatId = null
        item.roomName ??= '未命名群聊'
      }
    }
    snapshot.needs = view
  }

  function openQuestions(snapshot: BotsSnapshot): number {
    return snapshot.needs?.items.filter(n => !n.stale && !n.seen && deps.now() - n.askedAt <= RECENT_MS).length ?? 0
  }

  async function refreshNeeds(only?: ReadonlySet<string>): Promise<void> {
    const snapshot = cachedSnapshot
    if (!needs || disposed || !snapshot) return
    const first = !snapshot.needs
    const offline = new Set(snapshot.unreachableHosts)
    const targets = needsTargets(snapshot)
    // Keep what an unreachable node said before, without waiting on it.
    const changed = await needs.refresh(targets, only ?? undefined, offline)
    if (disposed || !cachedSnapshot || (!changed && !first)) return
    attachNeeds(cachedSnapshot)
    broadcastSnapshot(cachedSnapshot)
    await syncStatusBar(cachedSnapshot)
  }

  // A Bot usually asks right as it stops working. Re-read just that Bot.
  function queueNeeds(signal: LiveAgentSignal): void {
    if (!needs || disposed || signal.state === 'working' || !cachedSnapshot) return
    const wt = lastWorktrees.find(w => w.worktreeId && w.worktreeId === signal.workspaceId && w.sourceHost === 'local')
    const group = cachedSnapshot.groups.find(g => g.host === 'local' && g.folderWorkspaceId &&
      signal.workspaceId === `folder:${g.folderWorkspaceId}`)
    for (const bot of wt?.bot ? snapshotBots(cachedSnapshot).filter(b => !b.isRemote && b.name === wt.bot) : group?.bots ?? []) {
      if (!bot.isRemote) changedBots.add(bot.id)
    }
    if (!changedBots.size || needsTimer) return
    needsTimer = setTimeout(() => {
      needsTimer = null
      const only = new Set(changedBots)
      changedBots.clear()
      void refreshNeeds(only).catch(() => {})
    }, 1500)
    needsTimer.unref?.()
  }

  async function markNeedSeen(input: MarkNeedSeenInput): Promise<MarkNeedSeenOutput> {
    await prefsReady
    // Only what the client names. A question that arrived meanwhile stays new.
    const keys = new Set(Array.isArray(input?.keys) ? input.keys.slice(0, MAX_MARKS) : [input?.key])
    const items = cachedSnapshot?.needs?.items.filter(n => keys.has(n.key)) ?? []
    if (!items.length || typeof input.seen !== 'boolean') return { ok: false, message: '这件事已经更新，请刷新后再看。' }
    const next = { ...needsSeen }
    for (const item of items) {
      // Re-insert, so the size limit drops the marks nobody has touched longest.
      delete next[item.key]
      if (input.seen) next[item.key] = item.stamp
      if (input.seen) item.seen = true
      else delete item.seen
    }
    needsSeen = normalizeSeen(next)
    if (cachedSnapshot) {
      broadcastSnapshot(cachedSnapshot)
      void syncStatusBar(cachedSnapshot)
    }
    try {
      await orca.storage.set(STORAGE_NEEDS_SEEN, needsSeen)
      return { ok: true }
    } catch {
      return { ok: false, message: '「看过」标记没有保存成功，重启后会恢复为未看。' }
    }
  }

  async function setHostAlias(input: SetHostAliasInput): Promise<SetHostAliasOutput> {
    const host = typeof input?.host === 'string' ? input.host : ''
    const alias = typeof input?.alias === 'string' ? [...input.alias.replace(/\s+/g, ' ').trim()].slice(0, 20).join('') : ''
    if (!cachedSnapshot?.hosts.some(h => h.id === host && h.isRemote)) return { ok: false, message: '没有找到这个节点，请刷新后重试。' }
    await prefsReady
    const next = { ...hostAliases }
    if (alias) next[host] = alias
    else delete next[host]
    try { await orca.storage.set(STORAGE_HOST_ALIASES, next) }
    catch { return { ok: false, message: '名称没有保存成功，请重试。' } }
    hostAliases = next
    // A read already in flight may still carry the old name.
    if (inFlightSnapshot) await inFlightSnapshot
    return { ok: true, snapshot: forPanel(await refreshAndBroadcast(true, false)) }
  }

  // Never let a node's groups disappear, or go stale, without saying so.
  function catalogNotice(name: string, status: CatalogStatus, count: number, down: boolean, local = false): string | undefined {
    if (status === 'ready' || status === 'empty') return
    const kept = count ? `当前显示上次同步的 ${count} 个群组` : '群组暂不可见'
    if (down) return count ? `${name} 离线，${kept}。` : undefined
    // The peer was never asked, so do not send anyone off to update it.
    if (status === 'unsupported' && local) {
      return `${name} 群目录读取失败，${kept}。原因在本机：正在运行的 Orca 缺少读取群组需要的组件，与该节点无关。`
    }
    return status === 'unsupported'
      ? `${name} 群目录版本受限，${kept}。请更新本机与该节点的 Orca 后刷新。`
      : `${name} 群目录读取失败，${kept}，稍后自动重试。`
  }

  async function fetchRawBots() {
    let jsonOut
    try {
      jsonOut = await deps.runOrcaCli(['bot', 'list', '--json'])
    } catch (err) {
      const failure = err as { killed?: boolean; code?: string; stdout?: string }
      if (isCliUnavailable(err) || failure?.killed || failure?.code === 'ETIMEDOUT' || failure?.stdout) throw err
    }
    if (jsonOut) {
      const roster = parseBotRosterJson(jsonOut)
      if (roster) return roster
      // A JSON error or invalid structured roster must not turn into an empty text result.
      if (jsonOut.trimStart().startsWith('{')) throw new Error(READ_FAILED)
    }

    // Legacy, read-only fallback. Require a recognizable roster or an explicit empty result.
    const roster = parseBotRosterText(await deps.runOrcaCli(['bot', 'list']))
    if (!roster) throw new Error(READ_FAILED)
    return roster
  }

  // Bound the entire lookup (including a possible larger second page), even if
  // killing the CLI process on timeout does not immediately close its pipes.
  async function fetchRemoteWorktrees(host: string): Promise<WorktreeRecord[] | null> {
    const timeoutMs = deps.remoteTimeoutMs ?? REMOTE_TIMEOUT_MS
    const args = ['worktree', 'ps', '--json', '--environment', host]
    const readPage = async (argv: string[]) => parseWorktreePageJson(await deps.runOrcaCli(argv, timeoutMs), host)
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs)
    })
    try {
      let page = await Promise.race([readPage(args), deadline])
      if (page?.truncated && page.totalCount > page.worktrees.length) {
        page = await Promise.race([readPage([...args, '--limit', String(page.totalCount)]), deadline])
      }
      if (!page) return null
      // An incomplete page cannot prove uniqueness, even for a visible Home.
      return page.truncated ? null : page.worktrees
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  async function readPairedNodes(force: boolean, starting: boolean) {
    await catalogReady
    if (starting) {
      const saved = catalog?.saved() ?? []
      return { targets: saved.map(s => s.target), unavailable: true, slices: Promise.resolve(saved) }
    }
    const targets = catalog ? await deps.runOrcaCli(['environment', 'list', '--json'], REMOTE_TIMEOUT_MS)
      .then(parseEnvironments).catch(() => null) : []
    if (!targets) {
      const saved = catalog?.suspend() ?? []
      return { targets: saved.map(s => s.target), unavailable: true, slices: Promise.resolve(saved) }
    }
    const slices = catalog ? catalog.sync(targets, force, patienceMs) : Promise.resolve<CatalogSlice[]>([])
    return { targets, unavailable: false, slices }
  }

  async function readRoster(): Promise<Roster> {
    // A late answer is used once, so following up on it cannot be late again.
    const late = lateRoster
    lateRoster = null
    if (late) return late
    const work = rosterRead ??= fetchRawBots().then(result => {
      const roster = { ...result, at: deps.now() }
      lastRoster = roster
      saveRoster(roster)
      return roster
    }).finally(() => { rosterRead = null })
    await rosterReady
    const known = lastRoster
    if (!known || await inTime(work, patienceMs)) return work
    void work.then(roster => {
      lateRoster = roster
      scheduleRefresh()
    }, () => retrySoon(true))
    return known
  }

  // `starting` answers from what was saved, without a single CLI call.
  async function fetchBotsAndRemoteWorktrees(warnings: string[], force: boolean, starting = false) {
    const nodes = readPairedNodes(force, starting)
    let roster: Roster
    let rosterStale: BotsSnapshot['rosterStale']
    let rosterError: BotsSnapshot['rosterError']
    let readFailed = false
    if (starting && lastRoster) {
      roster = lastRoster
      rosterStale = { starting: true }
    } else try {
      roster = await readRoster()
      // Normal while a slow answer is on its way. Say so only if it stays away.
      if (roster.at === undefined) rosterStale = { starting: true }
      else if (deps.now() - roster.at >= 60_000) rosterStale = { at: roster.at }
    } catch (err) {
      readFailed = true
      await rosterReady
      if (lastRoster) {
        // One failed read says nothing about the Bots. Never blank the list.
        roster = lastRoster
        rosterStale = roster.at === undefined ? {} : { at: roster.at }
      } else {
        rosterError = isCliUnavailable(err)
          ? { code: 'cli_unavailable', message: CLI_UNAVAILABLE }
          : { code: 'read_failed', message: READ_FAILED }
        warnings.push(rosterError.message)
        roster = { bots: [], unreachableHosts: [] }
      }
    }
    const { targets, unavailable, slices } = await nodes
    const nodeStates = new Map<string, NodeState>()
    const offline = new Set<string>()
    const hosts = new Set<string>()
    const unverified = new Set<string>()
    for (const id of roster.unreachableHosts) {
      const target = environmentFor(id, targets)
      if (target) offline.add(target.id)
      else if (!targets.some(t => t.name === id)) offline.add(id)
      else {
        // The CLI only gives a name for unreachable peers. A duplicate name
        // cannot be used to authorize opening either peer.
        for (const t of targets.filter(t => t.name === id)) offline.add(t.id)
      }
    }
    const bots = roster.bots.map(bot => {
      if (bot.host === 'local') return bot
      const target = environmentFor(bot.host, targets)
      let host = target?.id ?? bot.host
      const unknownSelector = !target && (!unavailable || targets.length > 0)
      if (catalog && (unknownSelector || (unavailable && target && !catalog.previouslyListed(target, bot.id)))) {
        // A selector may collide with another peer's ID, even if its title
        // is unique. Keep such roster entries away from every known host.
        host = 'unverified:' + createHash('sha256').update(bot.host).digest('hex')
        unverified.add(host)
      } else if (unavailable && target) unverified.add(host)
      if (!target && offline.delete(bot.hostLabel)) offline.add(host)
      hosts.add(host)
      return { ...bot, host, hostLabel: nodeLabel(host, target?.name ?? bot.hostLabel) }
    })
    const pages = new Map<string, WorktreeRecord[] | null>()
    const [directories] = await Promise.all([slices, Promise.all(Array.from(hosts, async host => {
      if (starting || offline.has(host) || unverified.has(host)) return
      pages.set(host, await fetchRemoteWorktrees(host))
    }))])
    const pairedMeta = new Map<string, Map<string, LocalBotMeta>>()
    const pairedGroups: ParsedDbGroup[] = []
    for (const { target, groups, bots: metadata, status, freshUntil, local, pending } of directories) {
      const { id } = target
      const name = nodeLabel(id, target.name)
      const down = offline.has(id) || !!rosterError
      const current = down ? 'unreachable' : status
      if (down) {
        offline.add(id)
        const known = new Set(bots.filter(b => b.host === id).map(b => b.id))
        bots.push(...(catalog?.keepRoster(target, bots, true) ?? []).filter(b => !known.has(b.id))
          .map(b => ({ ...b, hostLabel: name })))
      } else if (!unavailable) catalog?.keepRoster(target, bots, false)
      pairedMeta.set(id, metadata)
      pairedGroups.push(...groups.map(g => ({ ...g, freshUntil })))
      // A computer without Bots has no rooms to miss.
      const nothing = !groups.length && !local && !bots.some(b => b.host === id)
      const notice = nothing || starting || pending ? undefined : catalogNotice(name, current, groups.length, down, local)
      if (notice) warnings.push(notice)
      nodeStates.set(id, { label: name, catalogStatus: current, rosterStatus: down ? 'unreachable' : 'ready',
        ...(notice ? { catalogNotice: notice } : {}),
        ...(unavailable ? { routeUnavailable: true } : {}),
        workspaceStatus: pages.has(id) ? pages.get(id) ? 'ready' : 'unavailable' : 'unknown' })
    }
    if (!unavailable) saveCatalog()
    if (!starting) retrySoon(readFailed || directories.some(d => d.local))
    for (const bot of bots) {
      if (bot.host === 'local' || nodeStates.has(bot.host)) continue
      const down = offline.has(bot.host)
      nodeStates.set(bot.host, { label: bot.hostLabel, rosterStatus: down ? 'unreachable' : 'ready',
        workspaceStatus: pages.has(bot.host) ? pages.get(bot.host) ? 'ready' : 'unavailable' : 'unknown',
        ...(unverified.has(bot.host) ? { routeUnavailable: true } : {}),
        catalogStatus: down ? 'unreachable' : unavailable || unverified.has(bot.host) ? 'syncing' : 'unsupported' })
    }
    for (const host of offline) warnings.push(`远端节点 ${nodeStates.get(host)?.label ?? host} 离线或不可达，请检查连接后刷新。`)
    for (const [host, rows] of pages) if (!rows) warnings.push(`${nodeStates.get(host)?.label ?? host} 工作区状态暂不可用。`)
    return { rawBots: bots, remoteWorktrees: Array.from(pages.values()).flatMap(rows => rows ?? []),
      unreachableHosts: [...offline], rosterError, rosterStale, readFailed, nodeStates, pairedMeta, pairedGroups,
      nodeNames: new Map(targets.map(t => [t.id, t.name])) }
  }

  async function fetchWorktrees(warnings: string[]): Promise<WorktreeRecord[] | null> {
    try {
      const args = ['worktree', 'ps', '--json']
      let page = parseWorktreePageJson(await deps.runOrcaCli(args), 'local')
      if (page?.truncated && page.totalCount > page.worktrees.length) {
        page = parseWorktreePageJson(await deps.runOrcaCli([...args, '--limit', String(page.totalCount)]), 'local')
      }
      if (!page || page.truncated) throw new Error('不完整的工作区列表')
      return page.worktrees
    } catch {
      warnings.push('无法读取实时工作区状态，请稍后刷新。')
      return null
    }
  }

  async function fetchHostAgents(): Promise<LiveAgentSignal[]> {
    try {
      const res = await orca.host.call('agents.list')
      const list = Array.isArray(res?.agents) ? res.agents : []
      return list.map((a) => ({
        title: a.title,
        state: a.state,
        receivedAt: a.stateStartedAt
      }))
    } catch {
      return []
    }
  }

  function readWarning(snapshot: BotsSnapshot) {
    if (snapshot.rosterError) {
      const text = snapshot.rosterError.code === 'cli_unavailable' ? '未找到 Orca CLI' : 'Bot 读取失败'
      return { text, tooltip: snapshot.rosterError.message, tone: 'warning' as const }
    }
    if (snapshot.counts.all === 0 && snapshot.unreachableHosts?.length) {
      return { text: '有节点离线', tooltip: '有节点离线或不可达，请检查连接后刷新。', tone: 'warning' as const }
    }
    return null
  }

  // The status bar is one of the two ways in, so it must show the build too.
  function floatSummary() {
    if (floatStatus.phase === 'building') return {
      text: floatStatus.message?.startsWith(UPDATE_BUILD) ? UPDATE_BUILD : FIRST_BUILD, tooltip: floatStatus.message ?? '', tone: 'neutral' as const
    }
    if (floatStatus.phase === 'failed' && deps.now() < floatFailureUntil) {
      return { text: floatStatus.command ? '小窗待安装编译工具' : '小窗未能打开', tooltip: floatStatus.message ?? '', tone: 'warning' as const }
    }
    return null
  }

  async function syncStatusBar(snapshot: BotsSnapshot): Promise<void> {
    const summary = floatSummary() ?? readWarning(snapshot) ?? formatStatusBarSummary(snapshot.counts, openQuestions(snapshot))
    try {
      await orca.host.call('statusBar.update', {
        id: STATUS_BAR_ID,
        text: summary.text,
        tone: summary.tone,
        tooltip: `Bot 指挥台：点击唤起小窗并刷新\n${summary.tooltip.replace(/^Bot 指挥台：/, '')}`,
        visible: true
      })
    } catch {
      // Status bar may be unavailable in headless or non-desktop environments.
    }
  }

  async function computeSnapshot(force = false, forceCatalog = force): Promise<BotsSnapshot> {
    if (!force && cachedSnapshot && deps.now() - cachedSnapshot.updatedAt < SNAPSHOT_REUSE_MS) {
      return cachedSnapshot
    }
    if (inFlightSnapshot) return inFlightSnapshot

    inFlightSnapshot = readSnapshot(forceCatalog)
    try {
      return await inFlightSnapshot
    } finally {
      inFlightSnapshot = null
    }
  }

  async function readSnapshot(forceCatalog: boolean, starting = false): Promise<BotsSnapshot> {
    const warnings: string[] = []
    const revBefore = pinnedRevision
    await Promise.all([colorSchemeReady, prefsReady])
    const [roster, localMeta, worktrees, hostAgents, dbGroups, storedCustom, storedPinned] = await Promise.all([
      fetchBotsAndRemoteWorktrees(warnings, forceCatalog, starting),
      deps.readLocalBotMeta(),
      starting ? null : fetchWorktrees(warnings),
      fetchHostAgents(),
      deps.readDbBotGroups().catch(() => null),
      orca.storage.get(STORAGE_CUSTOM_GROUPS).catch(() => null),
      orca.storage.get(STORAGE_PINNED_TARGETS).catch(() => null)
    ])

    const { rawBots, remoteWorktrees, unreachableHosts, nodeStates, pairedMeta, pairedGroups, nodeNames } = roster
    // A live read that finished first must not be replaced by saved names.
    if (starting && cachedSnapshot) return cachedSnapshot
    if (dbGroups) lastLocalGroups = dbGroups.filter(g => g.host === 'local')
    if (dbGroups === null) warnings.push('本机群目录等待同步。')
    nodeStates.set('local', { label: '本机', rosterStatus: roster.rosterError ? 'unknown' : 'ready',
      workspaceStatus: worktrees ? 'ready' : 'unavailable',
      catalogStatus: dbGroups === null ? 'syncing' : lastLocalGroups.length ? 'ready' : 'empty' })
    const customGroups = normalizeCustomGroups(storedCustom)
    const pinnedTargets = pinnedRevision !== revBefore && latestPinnedTargets
      ? normalizePinnedTargets(latestPinnedTargets)
      : normalizePinnedTargets(storedPinned)
    latestPinnedTargets = pinnedTargets
    const combinedSignals: LiveAgentSignal[] = [...hostAgents, ...liveSignals.values()]

    const mascotIds = new Set<string>()
    for (const raw of rawBots) {
      const meta = raw.host === 'local'
        ? localMeta.byId.get(raw.id) ?? (raw.id.startsWith('name:') ? localMeta.byName.get(raw.name) : undefined)
        : pairedMeta.get(raw.host)?.get(raw.id)
      const mascotId = parseMascotId(meta?.avatar)
      if (mascotId) mascotIds.add(mascotId)
    }
    const avatarAssets = await deps.readMascotAssets([...mascotIds]).catch(() => new Map<string, string>())
    if (starting && cachedSnapshot) return cachedSnapshot

    // With the whole CLI unavailable, keep the last known homes and activity too.
    const localWorktrees = worktrees ?? (roster.rosterStale ? lastWorktrees.filter(w => w.sourceHost === 'local') : [])
    lastWorktrees = [...localWorktrees, ...remoteWorktrees]
    const naturalGroups = [...customGroups.map((g) => g.id), ...lastLocalGroups.map((g) => g.id), ...pairedGroups.map((g) => g.id)]
    snapshotGroupNaturalOrder = new Map(naturalGroups.map((id, idx) => [id, idx]))
    const snapshot = buildBotsSnapshot({
      rawBots,
      localMetaById: localMeta.byId,
      localMetaByName: localMeta.byName,
      avatarAssets,
      worktrees: lastWorktrees,
      unreachableHosts,
      liveSignals: combinedSignals,
      dbGroups: [...lastLocalGroups.map(g => ({ ...g, freshUntil: deps.now() + FRESH_MS })), ...pairedGroups],
      nodeStates,
      pairedMeta,
      customGroups,
      pinnedTargets,
      warnings,
      now: deps.now()
    })

    if (roster.rosterError) snapshot.rosterError = roster.rosterError
    if (roster.rosterStale) snapshot.rosterStale = roster.rosterStale
    if (activeWorkspaceId) snapshot.activeWorkspaceId = activeWorkspaceId
    for (const host of snapshot.hosts) {
      const name = nodeNames.get(host.id)
      if (name && hostAliases[host.id]) host.nodeName = name
    }
    attachNeeds(snapshot)
    if (colorScheme) snapshot.colorScheme = colorScheme
    avatars.index(snapshot)
    cachedSnapshot = snapshot
    await syncStatusBar(snapshot)
    // The questions take a call per Bot, so the roster never waits for them.
    if (needs && !starting && !roster.readFailed && (forceCatalog || needs.due)) void refreshNeeds().catch(() => {})
    return snapshot
  }

  // What a client gets when it opens: the known state at once, then the news.
  // Only the owner's own refresh waits for every node.
  async function currentSnapshot(force: boolean): Promise<BotsSnapshot> {
    if (!force) await startReady
    if (force || !cachedSnapshot) return computeSnapshot(force)
    if (!inFlightSnapshot && deps.now() - cachedSnapshot.updatedAt >= SNAPSHOT_REUSE_MS) {
      void refreshAndBroadcast(true, false).catch(() => {})
    }
    return cachedSnapshot
  }

  function forPanel(snapshot: BotsSnapshot): BotsSnapshot {
    return { ...snapshot, avatarAssets: {} }
  }

  function broadcastSnapshot(snapshot: BotsSnapshot): void {
    if (disposed) return
    const payload = forPanel(snapshot)
    if (Buffer.byteLength(JSON.stringify(payload)) <= MAX_PANEL_POST_BYTES) {
      orca.panels.post('bots.updated', payload)
    } else {
      orca.panels.post('bots.invalidated', { updatedAt: snapshot.updatedAt })
    }
    localBridge?.broadcast('snapshot', { snapshot, activeWorkspaceId })
    if (localBridge?.floatConnected) void fillUploads(snapshot)
  }

  async function fillUploads(snapshot: BotsSnapshot) {
    const before = Object.keys(snapshot.avatarAssets).length
    await avatars.fillBridge(snapshot)
    if (!disposed && snapshot === cachedSnapshot && before !== Object.keys(snapshot.avatarAssets).length) {
      localBridge?.broadcast('snapshot', { snapshot, activeWorkspaceId })
    }
  }

  async function refreshAndBroadcast(force = true, forceCatalog = force): Promise<BotsSnapshot> {
    const snapshot = await computeSnapshot(force, forceCatalog)
    broadcastSnapshot(snapshot)
    return snapshot
  }

  function scheduleRefresh(): void {
    if (disposed) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      void refreshAndBroadcast(true, false)
    }, 150)
    if (typeof debounceTimer.unref === 'function') {
      debounceTimer.unref()
    }
  }

  // Agent events can accompany a workspace switch. Only revisit activity for
  // Bot-related signals, coalescing bursts without touching the global roster,
  // groups, asset files or the full-snapshot TTL.
  function scheduleActivityRefresh(signal: LiveAgentSignal): void {
    if (disposed || activityTimer || !cachedSnapshot) return
    const relevant = lastWorktrees.some((w) => w.bot && w.worktreeId === signal.workspaceId) ||
      snapshotBots(cachedSnapshot).some((b) => signal.title?.includes(b.name))
    if (!relevant) return
    activityTimer = setTimeout(async () => {
      activityTimer = null
      const snapshot = cachedSnapshot
      if (disposed || !snapshot || inFlightSnapshot) return
      const [local, agents] = await Promise.all([fetchWorktrees([]), fetchHostAgents()])
      if (disposed || cachedSnapshot !== snapshot || inFlightSnapshot) return
      if (local?.length) lastWorktrees = [...local, ...lastWorktrees.filter((w) => w.sourceHost !== 'local')]
      const signals = [...agents, ...liveSignals.values()]
      const bots = snapshotBots(snapshot)
      let changed = false
      for (const bot of bots) {
        const next = inferBotStatus(bot, lastWorktrees, signals, bots)
        const talk = latestExchange(bot, lastWorktrees)
        if (talk.lastAsked !== bot.lastAsked || talk.lastSaid !== bot.lastSaid) {
          Object.assign(bot, { lastAsked: talk.lastAsked, lastSaid: talk.lastSaid })
          changed = true
        }
        if (next.status !== bot.status || next.unread !== bot.unread ||
          next.activeSessionTitle !== (bot.activeSessionTitle ?? null) || next.lastActivityAt !== bot.lastActivityAt) {
          Object.assign(bot, next)
          changed = true
        }
      }
      if (!changed) return
      snapshot.counts = countStatuses(bots)
      const pinnedBots = snapshot.pinnedTargets?.bots
      sortBots(snapshot.soloBots, pinnedBots)
      for (const group of snapshot.groups) {
        group.counts = countStatuses(sortBots(group.bots, pinnedBots))
        group.botIds = group.bots.map((bot) => bot.id)
      }
      broadcastSnapshot(snapshot)
      await syncStatusBar(snapshot)
    }, 1000)
    activityTimer.unref?.()
  }

  async function listBotChats(input: ListChatsInput): Promise<ListChatsOutput> {
    const botName = typeof input?.botName === 'string' ? input.botName.trim() : ''
    if (!botName) {
      return { ok: false, chats: [], message: '缺少 Bot 名称。' }
    }
    if (cachedSnapshot?.hosts.some(h => h.id === input.host && h.routeUnavailable)) {
      return { ok: false, chats: [], message: '配对身份尚未确认，请刷新节点列表后重试。' }
    }
    const args = ['bot', 'chats', '--bot', botName, '--json']
    if (input.includeAll) args.push('--all')
    if (input.host && input.host !== 'local') {
      args.push('--environment', input.host)
    }

    try {
      const out = await deps.runOrcaCli(args)
      const chats: BotChatItem[] = parseBotChatsJson(out)
      return { ok: true, chats }
    } catch (err) {
      return {
        ok: false,
        chats: [],
        message: isCliUnavailable(err) ? CLI_UNAVAILABLE : '读取会话列表失败，请检查节点连接后刷新。'
      }
    }
  }

  function unreachable(host: string, targetType: 'bot' | 'chat'): OpenChatOutput {
    return {
      ok: false, targetType, code: 'remote_host_unreachable',
      message: `远端节点 ${host} 离线或不可达，请检查连接后刷新。`
    }
  }

  function snapshotBots(snapshot: BotsSnapshot | null): BotItem[] {
    // buildBotsSnapshot shares one object per (host, id) across the in-memory
    // groups. Update it just once and don't treat another membership as a
    // second click target. Distinct namesakes still fail the identity check.
    return snapshot ? [...new Set([...snapshot.soloBots, ...snapshot.groups.flatMap((g) => g.bots)])] : []
  }

  function missingIdentity(host: string, name: string, targetType: 'bot' | 'chat'): OpenChatOutput {
    return {
      ok: false, targetType, code: 'missing_bot',
      message: `无法在${host === 'local' ? '本机' : `节点 ${host}`}唯一确认「${name}」的身份，请刷新 Bot 列表后重试。`
    }
  }

  function staleWorkspace(targetType: 'bot' | 'chat'): OpenChatOutput {
    return {
      ok: false, targetType, code: 'workspace_mismatch',
      message: '节点或工作区 ID 与当前 Bot 记录不符，请刷新后重试。'
    }
  }

  async function readRemoteClickRoster(host: string) {
    const limit = deps.remoteTimeoutMs ?? REMOTE_TIMEOUT_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), limit)
    })
    try {
      const args = ['bot', 'list', '--json', '--environment', host]
      const raw = await Promise.race([deps.runOrcaCli(args, limit), timeout])
      return raw ? parseBotRosterJson(raw, host) : null
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  type RemoteCheck = { roster: ReturnType<typeof parseBotRosterJson>; rows: WorktreeRecord[] | null }

  // Share overlapping checks on a node. Neither command probes other peers.
  function checkRemoteHost(host: string): Promise<RemoteCheck> {
    const existing = remoteChecks.get(host)
    if (existing) return existing
    const request = Promise.all([readRemoteClickRoster(host), fetchRemoteWorktrees(host)])
      .then(([roster, rows]) => ({ roster, rows }))
      .finally(() => remoteChecks.delete(host))
    remoteChecks.set(host, request)
    return request
  }

  function verifyRemoteIdentity(
    roster: RemoteCheck['roster'], host: string, name: string, id: string | undefined, targetType: 'bot' | 'chat'
  ): { bot: RawBotEntry } | { error: OpenChatOutput } {
    if (!roster) {
      return { error: { ok: false, targetType, code: 'open_failed', message: `无法核实节点 ${host} 的 Bot 列表，请检查连接后刷新。` } }
    }
    if (roster.unreachableHosts.includes(host)) return { error: unreachable(host, targetType) }
    const matches = roster.bots.filter((b) => b.host === host && b.name === name)
    if (matches.length !== 1 || (id !== undefined && matches[0].id !== id)) {
      return { error: missingIdentity(host, name, targetType) }
    }
    return { bot: matches[0] }
  }

  function remoteHome(bot: RawBotEntry, rows: WorktreeRecord[]): string | null {
    // A scoped page cannot establish uniqueness across other synced nodes.
    const otherNodes = lastWorktrees.filter((w) => w.sourceHost !== bot.host)
    const home = findBotHomeFolderWorkspaceId(bot, [...otherNodes, ...rows])
    return home && !conflictsWithOtherWorkspace(`folder:${home}`, bot.host, bot.id) ? home : null
  }

  function reconcileRemoteHomes(snapshot: BotsSnapshot | null, host: string, { roster, rows }: RemoteCheck): void {
    if (disposed || !snapshot || cachedSnapshot !== snapshot) return
    const offline = !!roster?.unreachableHosts.includes(host)
    const node = snapshot.hosts.find(node => node.id === host)
    if (node) node.workspaceStatus = rows ? 'ready' : 'unavailable'
    let changed = false
    for (const bot of snapshotBots(snapshot)) {
      if (bot.host !== host) continue
      const current = verifyRemoteIdentity(roster, host, bot.name, bot.id, 'bot')
      const home = !offline && rows && 'bot' in current ? remoteHome(current.bot, rows) : null
      if (bot.folderWorkspaceId !== home || !!bot.hostUnreachable !== offline) {
        bot.folderWorkspaceId = home
        bot.hostUnreachable = offline
        changed = true
      }
    }
    if (offline) {
      if (node) { node.unreachable = true; node.rosterStatus = 'unreachable' }
      if (!snapshot.unreachableHosts?.includes(host)) (snapshot.unreachableHosts ??= []).push(host)
    }
    for (const group of snapshot.groups) if (group.host === host && group.canOpenGroupChat &&
      (offline || !rows || !groupWorkspaceSafe(group, snapshot.groups, snapshotBots(snapshot),
        [...lastWorktrees.filter(w => w.sourceHost !== host), ...rows], deps.now()))) {
      group.canOpenGroupChat = false
      changed = true
    }
    if (changed) broadcastSnapshot(snapshot)
  }

  function queueRemoteCheck(snapshot: BotsSnapshot, host: string): void {
    if (disposed || pendingChecks.has(host)) return
    // Run after the HTTP/RPC response. Never open another workspace from a
    // late verification, and never overwrite a newer full snapshot.
    const timer = setTimeout(async () => {
      pendingChecks.delete(host)
      if (disposed || cachedSnapshot !== snapshot) return
      reconcileRemoteHomes(snapshot, host, await checkRemoteHost(host))
    }, 100)
    timer.unref?.()
    pendingChecks.set(host, timer)
  }

  async function openWorkspace(workspaceId: string): Promise<boolean> {
    try {
      return (await orca.host.call('workspace.open', { workspaceId }))?.opened === true
    } catch {
      return false
    }
  }

  async function openVerifiedRemote(
    host: string, name: string, id: string | undefined, hint: string | null, failedWorkspaceId: string | null
  ): Promise<OpenChatOutput> {
    const snapshot = cachedSnapshot
    const check = await checkRemoteHost(host)
    reconcileRemoteHomes(snapshot, host, check)
    const { roster, rows } = check
    const identity = verifyRemoteIdentity(roster, host, name, id, 'bot')
    if ('error' in identity) return identity.error
    if (!rows) return { ok: false, targetType: 'bot', code: 'missing_workspace_id', message: '工作区状态暂不可用，请刷新后重试。' }
    const workspaceId = normalizeFolderWorkspaceSelector(remoteHome(identity.bot, rows))
    if (!workspaceId) {
      return {
        ok: false, targetType: 'bot', code: 'missing_workspace_id',
        message: `远端节点 ${host} 上的「${name}」缺少可确认的主工作区 ID，请确认已同步后刷新。`
      }
    }
    if (hint && hint !== workspaceId) return staleWorkspace('bot')
    // A failed desktop call may already have taken effect. Only issue a
    // second call if the node proved a different Home for this same UUID.
    if (workspaceId === failedWorkspaceId || !await openWorkspace(workspaceId)) {
      return {
        ok: false, targetType: 'bot', workspaceId, code: 'workspace_open_failed',
        message: `无法打开节点 ${host} 上「${name}」的工作区，请确认已同步到本机桌面端。`
      }
    }
    return { ok: true, targetType: 'bot', workspaceId }
  }

  function conflictsWithOtherWorkspace(workspaceId: string, host: string, id: string): boolean {
    return !!cachedSnapshot?.groups.some((g) => normalizeFolderWorkspaceSelector(g.folderWorkspaceId) === workspaceId) ||
      snapshotBots(cachedSnapshot).some((bot) => (bot.host !== host || bot.id !== id) &&
        normalizeFolderWorkspaceSelector(bot.folderWorkspaceId) === workspaceId)
  }

  async function openBotChat(input: OpenChatInput): Promise<OpenChatOutput> {
    const rawTargetType = (input as { targetType?: unknown } | null | undefined)?.targetType
    const rawChatId = typeof input?.chatId === 'string' ? input.chatId.trim() : ''
    if (rawTargetType !== undefined && rawTargetType !== 'bot' && rawTargetType !== 'chat') {
      return {
        ok: false,
        code: 'invalid_target_type',
        message: '无效的目标类型：单 Bot 或历史会话路由仅允许 bot / chat，禁止混入群聊目标。'
      }
    }
    const targetType: 'bot' | 'chat' = rawTargetType ?? (input?.chatId !== undefined ? 'chat' : 'bot')

    const botName = typeof input?.botName === 'string' ? input.botName.trim() : ''
    if (!botName) {
      return { ok: false, targetType, code: 'missing_bot', message: '缺少 Bot 名称。' }
    }

    if (targetType === 'chat' && !rawChatId) {
      return { ok: false, targetType, code: 'no_active_chat', message: '缺少目标会话 ID。' }
    }

    if (rawChatId && isGroupMemberProxySessionId(rawChatId)) {
      return {
        ok: false,
        targetType,
        chatId: rawChatId,
        code: 'group_proxy_session_blocked',
        message: '已拦截打开成员 Bot 的内部群组代理会话，请从 Orca 左侧边栏直接进入对应群聊。'
      }
    }

    if (targetType === 'bot' && input.chatId !== undefined) {
      return { ok: false, targetType, code: 'invalid_target_type', message: '打开指定会话时请使用 chat 目标。' }
    }
    const hostName = input.host === undefined ? 'local' : typeof input.host === 'string' ? input.host.trim() : ''
    if (!hostName || hostName.startsWith('-')) return staleWorkspace(targetType)
    const host = hostName === 'local' ? undefined : hostName
    const snapshot = cachedSnapshot
    if (host && snapshot?.hosts.some(h => h.id === host && h.routeUnavailable)) {
      return { ok: false, targetType, code: 'missing_bot', message: '配对身份尚未确认，请刷新节点列表后重试。' }
    }
    const matches = snapshotBots(snapshot).filter((b) => b.host === hostName && b.name === botName)
    const bot = matches[0]
    if (host && (snapshot?.unreachableHosts?.includes(host) || bot?.hostUnreachable ||
      snapshot?.hosts.some((node) => node.id === host && node.unreachable))) {
      return unreachable(host, targetType)
    }
    if ((input.botId !== undefined && (typeof input.botId !== 'string' || !input.botId.trim())) ||
      matches.length > 1 || (bot && input.botId !== undefined && bot.id !== input.botId) ||
      (snapshot && !snapshot.rosterError && !bot)) {
      return missingIdentity(hostName, botName, targetType)
    }
    let id = bot?.id ?? input.botId
    const home = normalizeFolderWorkspaceSelector(bot?.folderWorkspaceId)
    const hint = normalizeFolderWorkspaceSelector(input.folderWorkspaceId)
    if (input.folderWorkspaceId !== undefined && (!hint || (home && hint !== home) ||
      ((!host || targetType === 'chat') && !home))) return staleWorkspace(targetType)
    if (bot && home && conflictsWithOtherWorkspace(home, hostName, bot.id)) return staleWorkspace(targetType)

    if (!host) {
      const identities = await deps.readLocalIdentities().catch(() => [])
      const local = identities.filter((entry) => id ? entry.id === id : entry.name === botName)
      if (local.length !== 1 || local[0].name !== botName) {
        return missingIdentity(hostName, botName, targetType)
      }
      if (targetType === 'bot' && home && await openWorkspace(home)) {
        return { ok: true, targetType, workspaceId: home }
      }
      id = local[0].id
    } else if (targetType === 'bot') {
      if (snapshot && home && await openWorkspace(home)) {
        queueRemoteCheck(snapshot, host)
        return { ok: true, targetType, workspaceId: home }
      }
      return openVerifiedRemote(host, botName, id, hint, home)
    } else {
      const identity = verifyRemoteIdentity(await readRemoteClickRoster(host), host, botName, id, targetType)
      if ('error' in identity) return identity.error
      id = identity.bot.id
    }

    // workspace.open selects a folder, not a chat tab. For a history item
    // require that exact live, non-proxy chat and a positive focus receipt.
    // Pin both CLI operations to the verified UUID, including when old
    // bot.json directories on disk still have this same display name.
    const selector = id || botName
    const listed = await listBotChats({ botName: selector, host })
    if (!listed.ok) {
      return { ok: false, targetType, code: 'open_failed', message: listed.message ?? `无法定位「${botName}」的会话。` }
    }
    const eligible = listed.chats.filter((c) => !c.closed && !isBotGroupProxyChat(c))
    const target = targetType === 'chat'
      ? eligible.find((c) => c.id.replace(/^chat:/, '') === rawChatId.replace(/^chat:/, ''))
      : eligible.find((c) => c.home) ?? eligible[0]
    if (!target) {
      return {
        ok: false, targetType, code: 'no_active_chat',
        message: targetType === 'chat'
          ? `未找到「${botName}」的指定会话，可能已关闭，请刷新会话列表。`
          : `「${botName}」暂无可打开的活动会话。`
      }
    }

    const targetChatId = target.id
    const openArgs = ['bot', 'chats', 'open', targetChatId, '--bot', selector, '--focus', '--json']
    if (host) {
      openArgs.push('--environment', host)
    }

    try {
      const openOut = await deps.runOrcaCli(openArgs)
      const parsed = JSON.parse(openOut)
      if (parsed?.ok === false) throw new Error(parsed.error?.message || '请求失败')
      const receipt = parsed?.result ?? parsed
      const focusedId = receipt?.chatId ?? receipt?.chat?.id
      if (receipt?.focused !== true || receipt.opened === false || (focusedId != null &&
        String(focusedId).replace(/^chat:/, '') !== targetChatId.replace(/^chat:/, ''))) {
        return {
          ok: false, targetType, chatId: targetChatId, code: 'focus_failed',
          message: host
            ? `远端节点 ${host} 未确认聚焦「${botName}」的指定会话。请点击 Bot 卡片进入工作区后手动选择。`
            : `本机未确认聚焦「${botName}」的会话，请从左侧边栏打开后重试。`
        }
      }
      return {
        ok: true, targetType, chatId: targetChatId,
        ...(host ? { message: `已在远端节点 ${host} 的 Orca 窗口聚焦指定会话。` } : {})
      }
    } catch (err) {
      return {
        ok: false,
        targetType,
        chatId: targetChatId,
        code: 'open_failed',
        message: isCliUnavailable(err) ? CLI_UNAVAILABLE : '无法打开会话，请确认节点已连接且会话未关闭。'
      }
    }
  }

  // A question can outlive the chat it was asked in. Say so when that happens.
  async function openChat(input: OpenChatInput): Promise<OpenChatOutput> {
    if (input?.fallback !== 'bot') return openBotChat(input)
    const { fallback: _fallback, chatId, ...bot } = input
    const remote = typeof input.host === 'string' && input.host !== 'local'
    if (!remote) {
      const exact = await openBotChat({ ...bot, targetType: 'chat', chatId })
      if (exact.ok || exact.code !== 'no_active_chat') return exact
    }
    // Focusing one chat on another computer would only change that computer's
    // window, so open the Bot here and name the step that is left.
    const opened = await openBotChat({ ...bot, targetType: 'bot' })
    return opened.ok ? { ...opened, message: remote
      ? '已打开这个 Bot。问题是在它的另一个会话里提的，请在标签里选。' : '提问的会话已关闭，已打开 Bot 主会话。' } : opened
  }

  async function openBotGroupChat(input: OpenGroupChatInput): Promise<OpenGroupChatOutput> {
    const rawTargetType = (input as { targetType?: unknown } | null | undefined)?.targetType
    if (rawTargetType !== undefined && rawTargetType !== 'group') {
      return {
        ok: false,
        targetType: 'group',
        code: 'invalid_target_type',
        message: '无效的目标类型：群聊路由仅允许 targetType="group"，禁止降级为单 Bot 会话。'
      }
    }

    const rawGroupId = typeof input?.groupId === 'string' ? input.groupId.trim() : ''
    if (!rawGroupId) {
      return { ok: false, targetType: 'group', code: 'missing_group_id', message: '缺少群组 ID。' }
    }

    if (isGroupMemberProxySessionId(rawGroupId.replace(/^db:/, ''))) {
      return {
        ok: false,
        targetType: 'group',
        groupId: rawGroupId,
        code: 'group_proxy_session_blocked',
        message: '拒绝使用成员 Bot 代理会话 ID 冒充共享群聊，请从 Orca 左侧边栏进入群聊。'
      }
    }

    // A click may use a fresh, verified folder immediately (Plan A). Never
    // silently retarget an old card after an expiry, outage or re-pairing.
    const snapshot = cachedSnapshot ?? (await computeSnapshot(false))
    // The explicit section ID takes precedence over legacy bare room IDs.
    // A custom section matching a bare room ID must never open that room.
    let groups = snapshot.groups.filter((g) => g.id === rawGroupId)
    if (!groups.length) groups = snapshot.groups.filter((g) => g.groupId === rawGroupId &&
      (!input.host || input.host === g.host))
    const matchedGroup: BotGroup | undefined = groups.length === 1 ? groups[0] : undefined
    const groupName = matchedGroup?.name || rawGroupId
    const workspaceSelector = normalizeFolderWorkspaceSelector(matchedGroup?.folderWorkspaceId)

    if (matchedGroup && matchedGroup.source === 'custom') {
      return {
        ok: false,
        targetType: 'group',
        groupId: matchedGroup.id,
        code: 'custom_group_not_chat',
        message: `「${groupName}」是自定义分组，没有对应的 Orca 共享群聊。`
      }
    }

    const resolvedGroupId = matchedGroup?.groupId ?? rawGroupId
    const node = snapshot.hosts.find(h => h.id === matchedGroup?.host)
    const guidance = `请从 Orca 左侧「${node?.label || matchedGroup?.hostLabel || '对应节点'}」打开「${groupName}」。`
    if (!workspaceSelector || matchedGroup?.source !== 'db' || !matchedGroup.canOpenGroupChat ||
      snapshot.rosterError || node?.unreachable || !groupWorkspaceSafe(matchedGroup, snapshot.groups, snapshotBots(snapshot), lastWorktrees, deps.now()) ||
      (input.groupName !== undefined && input.groupName !== matchedGroup.name) ||
      (input.host !== undefined && input.host !== (matchedGroup.host || 'local')) ||
      (input.folderWorkspaceId !== undefined && normalizeFolderWorkspaceSelector(input.folderWorkspaceId) !== workspaceSelector) ||
      snapshotBots(snapshot).some((b) => normalizeFolderWorkspaceSelector(b.folderWorkspaceId) === workspaceSelector) ||
      snapshot.groups.some((g) => g !== matchedGroup && normalizeFolderWorkspaceSelector(g.folderWorkspaceId) === workspaceSelector)) {
      return {
        ok: false,
        targetType: 'group',
        groupId: resolvedGroupId,
        code: 'missing_workspace_id',
        message: `群工作区暂不可用，可能尚未同步、离线或存在相同的工作区 ID。${guidance}`
      }
    }

    // Open the real shared Bot Group workspace via the official Host API.
    // Strictly refuse to fall back to any member bot or `bot-group-member-*` proxy session on failure.
    try {
      const result = await orca.host.call('workspace.open', { workspaceId: workspaceSelector })
      if (result?.opened !== true) throw new Error('桌面端未确认打开群聊工作区')
      return {
        ok: true,
        targetType: 'group',
        groupId: resolvedGroupId,
        workspaceId: workspaceSelector
      }
    } catch {
      return {
        ok: false,
        targetType: 'group',
        groupId: resolvedGroupId,
        workspaceId: workspaceSelector,
        code: 'workspace_open_failed',
        message: `桌面端无法打开群工作区。${guidance}`
      }
    }
  }

  async function restartPolling(): Promise<void> {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    if (!deps.enablePolling || disposed) return

    let intervalSec = DEFAULT_REFRESH_SEC
    try {
      const val = await orca.settings.get('refreshIntervalSec')
      if (typeof val === 'number' && Number.isFinite(val) && val >= 5 && val <= 300) {
        intervalSec = Math.round(val)
      }
    } catch {
      // Use default interval.
    }

    pollTimer = setInterval(() => {
      // A short activity poll must still respect the paired catalog's 30 s TTL.
      void refreshAndBroadcast(intervalSec * 1000 < SNAPSHOT_REUSE_MS, false)
    }, intervalSec * 1000)
    if (typeof pollTimer.unref === 'function') {
      pollTimer.unref()
    }
  }

  // Register panel RPC handlers
  disposables.push(
    orca.panels.handle('bots.snapshot', async (input) => {
      return forPanel(await currentSnapshot(Boolean(input?.force)))
    })
  )

  disposables.push(
    orca.panels.handle('bots.avatarAssets', async input => {
      const snapshot = cachedSnapshot
      if (!snapshot) return { assets: {}, deferred: [] }
      return avatars.batch(snapshot, input?.keys)
    })
  )

  disposables.push(
    orca.panels.handle('bots.listChats', async (input) => {
      return listBotChats(input)
    })
  )

  disposables.push(
    orca.panels.handle('bots.openChat', async (input) => {
      return openChat(input)
    })
  )

  disposables.push(
    orca.panels.handle('bots.openGroupChat', async (input) => {
      return openBotGroupChat(input)
    })
  )

  function applyPinnedToSnapshot(snapshot: BotsSnapshot, pinnedTargets: PinnedTargetsConfig): void {
    snapshot.pinnedTargets = normalizePinnedTargets(pinnedTargets)
    sortGroupsByPinned(snapshot.groups, pinnedTargets.groups, snapshotGroupNaturalOrder)
    sortBots(snapshot.soloBots, pinnedTargets.bots)
    for (const group of snapshot.groups) {
      sortBots(group.bots, pinnedTargets.bots)
      group.botIds = group.bots.map((bot) => bot.id)
    }
  }

  async function updatePinnedTarget(input: UpdatePinnedTargetInput): Promise<UpdatePinnedTargetOutput> {
    const kind = input?.kind
    const action = input?.action
    const key = typeof input?.key === 'string' ? input.key.trim() : ''
    if ((kind !== 'group' && kind !== 'bot') || !PIN_ACTIONS.has(action) || !key) {
      return {
        ok: false,
        pinnedTargets: normalizePinnedTargets(latestPinnedTargets ?? cachedSnapshot?.pinnedTargets),
        message: '无效的置顶操作参数。'
      }
    }

    const run = async (): Promise<UpdatePinnedTargetOutput> => {
      if (disposed) {
        return {
          ok: false,
          pinnedTargets: normalizePinnedTargets(latestPinnedTargets ?? cachedSnapshot?.pinnedTargets),
          message: '插件正在重载，请稍后重试。'
        }
      }
      const stored = await orca.storage.get(STORAGE_PINNED_TARGETS).catch(() => null)
      const current = stored !== null && stored !== undefined
        ? normalizePinnedTargets(stored)
        : normalizePinnedTargets(latestPinnedTargets ?? cachedSnapshot?.pinnedTargets)
      const next = applyPinnedTargetAction(current, { kind, key, action, before: input.before, name: input.name })
      await orca.storage.set(STORAGE_PINNED_TARGETS, next as unknown as JsonValue)
      latestPinnedTargets = next
      pinnedRevision += 1

      let snapshot = cachedSnapshot
      if (snapshot) {
        applyPinnedToSnapshot(snapshot, next)
        broadcastSnapshot(snapshot)
      } else {
        snapshot = await computeSnapshot(false)
        applyPinnedToSnapshot(snapshot, next)
        broadcastSnapshot(snapshot)
      }

      return {
        ok: true,
        pinnedTargets: normalizePinnedTargets(next),
        snapshot
      }
    }

    const pending = pinnedWriteQueue.then(run, run)
    pinnedWriteQueue = pending.then(() => undefined, () => undefined)
    return pending
  }

  disposables.push(
    orca.panels.handle('bots.saveCustomGroups', async (input) => {
      const normalized: CustomGroupConfig[] = normalizeCustomGroups(input?.groups)
      await orca.storage.set(STORAGE_CUSTOM_GROUPS, normalized as unknown as JsonValue)
      // A refresh already in flight may have read the old preferences.
      // Only confirm a save from a fresh read of our own storage.
      if (inFlightSnapshot) await inFlightSnapshot
      const snapshot = await refreshAndBroadcast(true, false)
      // A failed read also produces an empty list in a best-effort snapshot.
      // Confirm even a request to clear all custom groups against the store.
      const stored = await orca.storage.get(STORAGE_CUSTOM_GROUPS)
      return { ok: isDeepStrictEqual(stored, normalized) && isDeepStrictEqual(snapshot.customGroups, normalized), snapshot: forPanel(snapshot) }
    })
  )

  disposables.push(
    orca.panels.handle('bots.updatePinnedTarget', async (input) => {
      const res = await updatePinnedTarget(input)
      return res.snapshot ? { ...res, snapshot: forPanel(res.snapshot) } : res
    })
  )

  disposables.push(orca.panels.handle('bots.markNeedSeen', markNeedSeen))
  disposables.push(orca.panels.handle('bots.setHostAlias', setHostAlias))

  function reportFloat(status: FloatStatus) {
    if (disposed) return
    if (connectTimer) clearTimeout(connectTimer)
    const visible = status.phase === 'building' || status.phase === 'failed'
    const changed = visible || floatStatus.phase === 'building' || floatStatus.phase === 'failed'
    if (status.phase === 'failed') floatFailureUntil = deps.now() + 90_000
    floatStatus = status
    orca.panels.post('bots.floatWindowChanged', status)
    if (changed && cachedSnapshot) void syncStatusBar(cachedSnapshot)
  }

  const reloading = { ok: false, message: '插件正在重载，请稍后重试。' }
  async function launch(app: string, replace = false): Promise<OpenFloatWindowOutput> {
    if (disposed) return reloading
    if (!replace && localBridge?.broadcast('control', { action: 'expand' })) return { ok: true, via: 'control' }
    const result = await (deps.launchFloatApp ?? defaultLaunchFloatApp)(['--mode', 'float'], app)
    if (disposed) return reloading
    if (!result.ok) {
      reportFloat({ connected: false, phase: 'failed', message: result.message || '无法启动小窗，请重试。' })
    } else if (localBridge?.floatConnected) {
      reportFloat({ connected: true })
    } else {
      reportFloat({ connected: false, phase: 'opening', message: '已请求打开小窗，正在连接…' })
      connectTimer = setTimeout(() => {
        if (!localBridge?.floatConnected) reportFloat({ connected: false, phase: 'failed',
          message: '小窗尚未连接，请确认应用已打开，或点击重试。' })
      }, 12_000)
      connectTimer.unref?.()
    }
    return result
  }

  // The sidebar has every group, member, avatar, pin and jump. Bring it up when
  // the window cannot be built. Opening is idempotent, unlike a toggle command.
  function showSidebarFallback() {
    if (disposed || !enableLocalBridge) return
    void deps.runOrcaCli(['plugin', 'list', '--json']).then(async text => {
      // The key's publisher depends on how this copy was installed.
      const body = JSON.parse(text)
      const rows: { pluginKey?: unknown; status?: unknown }[] = (body?.result ?? body)?.plugins ?? []
      const keys = rows.filter(p => p.status === 'running' && typeof p.pluginKey === 'string' &&
        /^[\w.-]+\.bot-command-center$/.test(p.pluginKey)).map(p => p.pluginKey as string)
      if (keys.length === 1 && !disposed) await deps.runOrcaCli(['plugin', 'open', keys[0], '--panel', 'command-center', '--json'])
    }).catch(() => {})
  }

  function buildAndLaunch(announce: () => boolean) {
    const progress = (message: string) => {
      if (announce()) reportFloat({ connected: !!localBridge?.floatConnected, phase: 'building', message })
    }
    building = deps.buildFloatApp!({ signal: launchAbort.signal, progress })
      .then(async path => {
        if (disposed) return
        const result = await launch(path, true)
        if (!result.ok) showSidebarFallback()
      })
      .catch(error => {
        if (disposed) return
        // A window that is still open keeps working. Do not call that a failure.
        if (localBridge?.floatConnected) { reportFloat({ connected: true }); return }
        reportFloat({ connected: false, phase: 'failed',
          message: error instanceof FloatBuildError ? error.message : '小窗构建失败，请检查磁盘空间和开发工具后重试。右侧栏指挥台可照常使用。',
          ...(error instanceof FloatBuildError && error.command ? { command: error.command } : {}) })
        showSidebarFallback()
      })
      .finally(() => { building = null })
  }

  // Expanding the open window stays instant. If it was built from other sources
  // (an update of this plugin), rebuild in the background and swap it once.
  let checkedBuild: string | null | undefined
  async function refreshStaleFloat() {
    if (building || !deps.floatDigest || (overrides?.findFloatApp && !overrides.floatDigest)) return
    const running = localBridge?.floatBuild ?? null
    if (checkedBuild === running && checkedBuild !== undefined) return
    checkedBuild = running
    const expected = await deps.floatDigest()
    if (!expected || expected === running || disposed || building) return
    const app = await deps.findFloatApp!()
    if (disposed || building) return
    if (app) void launch(app, true)
    else buildAndLaunch(() => true)
  }

  async function findOrBuildFloat(): Promise<OpenFloatWindowOutput> {
    if (process.platform !== 'darwin' && !overrides?.findFloatApp) {
      return { ok: false, message: '独立小窗需要 macOS 13 或更高版本。' }
    }
    if (building) return { ok: true, via: 'building' }
    const app = await deps.findFloatApp!()
    if (disposed) return reloading
    if (app) return launch(app)
    buildAndLaunch(() => !localBridge?.floatConnected)
    return { ok: true, via: 'building' }
  }

  // The status bar and sidebar share both the SSE fast path and a single cold launch.
  async function openFloat(): Promise<OpenFloatWindowOutput> {
    if (!localBridge && bridgeStartPromise) await bridgeStartPromise
    if (disposed) return reloading
    if (localBridge?.broadcast('control', { action: 'expand' })) {
      void refreshStaleFloat().catch(() => {})
      return { ok: true, via: 'control' }
    }
    if (!floatLaunch) floatLaunch = findOrBuildFloat().finally(() => { floatLaunch = null })
    return floatLaunch
  }

  disposables.push(orca.panels.handle('bots.floatWindowStatus', async () => floatStatus))
  disposables.push(orca.panels.handle('bots.openFloatWindow', openFloat))

  // Register commands
  disposables.push(
    orca.commands.register('bot-command-center.refresh', async () => {
      // Never hold up the roster on Launch Services or run a real app in a headless worker.
      if (enableLocalBridge || (overrides?.findFloatApp && overrides.launchFloatApp)) {
        void openFloat().catch(() => {
          reportFloat({ connected: false, phase: 'failed', message: '无法唤起小窗，请从侧栏重试。' })
        })
      }
      const snapshot = await refreshAndBroadcast(true)
      const warning = readWarning(snapshot)
      if (warning) return warning.tooltip
      return `已刷新 Bot 指挥台：共 ${snapshot.counts.all} 个 Bot（${snapshot.counts.waiting} 等你处理，${snapshot.counts.working} 工作中）`
    })
  )

  // Subscribe to Orca events
  disposables.push(
    orca.events.on('agent.status.changed', (payload) => {
      const signal = {
        workspaceId: payload.workspaceId,
        title: payload.title,
        state: payload.state,
        receivedAt: payload.receivedAt
      }
      liveSignals.set(payload.paneKey, signal)
      scheduleActivityRefresh(signal)
      queueNeeds(signal)
    })
  )

  disposables.push(
    orca.events.on('workspace.changed', (payload) => {
      const next = payload?.context?.workspaceId ?? null
      if (next === activeWorkspaceId) return
      activeWorkspaceId = next
      if (cachedSnapshot) cachedSnapshot.activeWorkspaceId = next
      // Changing focus does not change the roster. Reconcile unread flags
      // with the next activity update or scheduled poll.
      localBridge?.broadcast('workspace', { activeWorkspaceId })
    })
  )

  // React to settings & storage changes
  disposables.push(
    orca.settings.onDidChange(({ key }) => {
      if (key === 'refreshIntervalSec') {
        void restartPolling()
      }
    })
  )

  disposables.push(
    orca.storage.onDidChange(({ key }) => {
      if (key === STORAGE_CUSTOM_GROUPS) {
        scheduleRefresh()
      } else if (key === STORAGE_COLOR_SCHEME) {
        void orca.storage.get(STORAGE_COLOR_SCHEME).then(value => {
          const next = asColorScheme(value)
          if (disposed || !next || next === colorScheme) return
          colorScheme = next
          if (cachedSnapshot) cachedSnapshot.colorScheme = next
          localBridge?.broadcast('theme', { colorScheme: next })
        }).catch(() => {})
      } else if (key === STORAGE_PINNED_TARGETS) {
        void orca.storage.get(STORAGE_PINNED_TARGETS).then((raw) => {
          if (disposed) return
          const next = normalizePinnedTargets(raw)
          if (latestPinnedTargets && isDeepStrictEqual(next, latestPinnedTargets)) return
          latestPinnedTargets = next
          pinnedRevision += 1
          if (cachedSnapshot) {
            applyPinnedToSnapshot(cachedSnapshot, next)
            broadcastSnapshot(cachedSnapshot)
          } else {
            scheduleRefresh()
          }
        }).catch(() => {})
      }
    })
  )

  if (deps.enableLocalBridge) {
    bridgeStartPromise = startLocalBridge(
      {
        getSnapshot: async force => {
          const snapshot = await currentSnapshot(force)
          void fillUploads(snapshot)
          return snapshot
        },
        openChat: (input) => openChat(input),
        openGroupChat: (input) => openBotGroupChat(input),
        listChats: (input) => listBotChats(input),
        updatePinnedTarget: (input) => updatePinnedTarget(input),
        markNeedSeen: (input) => markNeedSeen(input),
        runOrcaCommand: async action => {
          if (disposed) return { ok: false, message: '插件正在重新加载，请稍后重试。' }
          try {
            await orca.host.call('commands.run', { action })
            return { ok: true, action }
          } catch (error) {
            return { ok: false, message: await commandFailure(action, error, orca.host, deps.runOrcaCli) }
          }
        },
        getActiveWorkspaceId: () => activeWorkspaceId,
        onFloatConnectionChange: (connected) => {
          reportFloat({ connected })
        },
        log: (msg) => orca.log(msg)
      },
      {
        discoveryFile: deps.bridgeDiscoveryFile,
        findFloatApp: deps.bridgeDiscoveryFile ? undefined : deps.findFloatApp
      }
    )
      .then((handle) => {
        if (disposed) {
          void handle.close()
          return
        }
        localBridge = handle
        orca.log(`local bridge listening on 127.0.0.1:${handle.port}`)
      })
      .catch((err) => {
        orca.log(`local bridge unavailable: ${err instanceof Error ? err.message : String(err)}`)
      })
  }

  activeCleanup = async () => {
    disposed = true
    launchAbort.abort()
    if (connectTimer) clearTimeout(connectTimer)
    for (const timer of pendingChecks.values()) clearTimeout(timer)
    pendingChecks.clear()
    if (activityTimer) clearTimeout(activityTimer)
    if (needsTimer) clearTimeout(needsTimer)
    if (retryTimer) clearTimeout(retryTimer)
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    for (const d of disposables) {
      try {
        d.dispose()
      } catch {
        // Ignore cleanup errors.
      }
    }
    if (bridgeStartPromise) {
      await bridgeStartPromise.catch(() => {})
    }
    if (localBridge) {
      const handle = localBridge
      localBridge = null
      await handle.close().catch(() => {})
    }
  }

  // Initial background warmup & polling setup
  if (deps.enablePolling) {
    startReady = rosterReady.then(() => lastRoster && !cachedSnapshot ? readSnapshot(false, true).then(broadcastSnapshot) : undefined)
      .catch(() => {})
    void refreshAndBroadcast(true).catch(() => {})
    void restartPolling()
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  activateWithDeps(orca)
}

export async function deactivate(): Promise<void> {
  if (activeCleanup) {
    const cleanup = activeCleanup
    activeCleanup = null
    await cleanup()
  }
}
