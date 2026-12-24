// Trusted worker for Bot Command Center.
// Aggregates local and remote Orca bots, infers live statuses, reads real Orca bot groups & avatars,
// answers panel RPC requests, and keeps the status bar summary in sync.

import { execFile } from 'node:child_process'
import { access, readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { extname, isAbsolute, join } from 'node:path'
import { isDeepStrictEqual, promisify } from 'node:util'
import type { Disposable, JsonValue, OrcaWorkerApi } from 'orca/worker'
import { resolveFloatAppPath, startLocalBridge, type LocalBridgeHandle } from './bridge'
import { isCliUnavailable, resolveOrcaCli } from './cli'
import './protocol'
import type {
  BotChatItem,
  BotGroup,
  BotItem,
  BotsSnapshot,
  CustomGroupConfig,
  ListChatsInput,
  ListChatsOutput,
  OpenChatInput,
  OpenChatOutput,
  OpenFloatWindowOutput,
  OpenGroupChatInput,
  OpenGroupChatOutput
} from './protocol'
import {
  buildBotsSnapshot,
  countStatuses,
  findBotHomeFolderWorkspaceId,
  formatStatusBarSummary,
  inferBotStatus,
  isBotGroupProxyChat,
  isGroupMemberProxySessionId,
  normalizeCustomGroups,
  normalizeFolderWorkspaceSelector,
  parseBotChatsJson,
  parseBotRosterJson,
  parseBotRosterText,
  parseDbBotGroups,
  parseMascotId,
  parseWorktreePageJson,
  sortBots,
  type DbBotGroupRow,
  type DbBotGroupSidebarRow,
  type LiveAgentSignal,
  type LocalBotMeta,
  type ParsedDbGroup,
  type RawBotEntry,
  type WorktreeRecord
} from './data'

const execFileAsync = promisify(execFile)

const STORAGE_CUSTOM_GROUPS = 'customGroups'
const STATUS_BAR_ID = 'bot-status-summary'
const DEFAULT_REFRESH_SEC = 30
const SNAPSHOT_REUSE_MS = 10_000
const CLI_TIMEOUT_MS = 8000
const REMOTE_TIMEOUT_MS = 2000
const MAX_CUSTOM_AVATAR_BYTES = 128 * 1024
const MAX_PANEL_POST_BYTES = 220 * 1024
const CLI_UNAVAILABLE = '未找到可用的 Orca CLI，请确认 Orca 安装完整后刷新。'
const READ_FAILED = '读取 Bot 列表失败，请稍后刷新。若问题持续，请重启 Orca。'

export type MascotAssetMap = Map<string, string>

export interface WorkerDeps {
  runOrcaCli: (args: string[], timeoutMs?: number) => Promise<string>
  readLocalIdentities: () => Promise<Array<{ id: string; name: string }>>
  readLocalBotMeta: () => Promise<{ byId: Map<string, LocalBotMeta>; byName: Map<string, LocalBotMeta> }>
  readMascotAssets: (mascotIds: readonly string[]) => Promise<MascotAssetMap>
  readDbBotGroups: () => Promise<ParsedDbGroup[]>
  launchFloatApp?: (args: string[]) => Promise<OpenFloatWindowOutput>
  now: () => number
  enablePolling?: boolean
  enableLocalBridge?: boolean
  bridgeDiscoveryFile?: string
  remoteTimeoutMs?: number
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

/** First non-empty stderr line with token/credential patterns redacted; never logs full stderr. */
function sanitizeCliStderr(error: unknown): string {
  const raw = (error as { stderr?: unknown } | null)?.stderr
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : typeof raw === 'string' ? raw : ''
  if (!text) return ''
  const firstLine = text.split(/\r?\n/).find((line) => line.trim()) ?? ''
  return firstLine
    .replace(/\b(authorization|proxy-authorization)\s*[:=]\s*(?:Bearer|Basic)?\s*[^\s,;]+/gi, '$1: ***')
    .replace(/\b((?:access[_-]?)?token|password|passwd|secret|api[_-]?key)\b\s*[:=]\s*[^\s,;]+/gi, '$1=***')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 ***')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '***')
    .trim()
    .slice(0, 200)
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
    const buf = await readFile(filePath)
    if (buf.byteLength === 0 || buf.byteLength > MAX_CUSTOM_AVATAR_BYTES) return null
    return `data:${mime};base64,${buf.toString('base64')}`
  } catch {
    return null
  }
}

async function findCustomBotAvatarDataUrl(botDir: string, avatarSpec?: string): Promise<string | null> {
  if (avatarSpec && avatarSpec.startsWith('data:image/')) {
    return avatarSpec
  }
  const candidates: string[] = []
  if (avatarSpec && !avatarSpec.startsWith('mascot:')) {
    if (isAbsolute(avatarSpec)) {
      candidates.push(avatarSpec)
    } else if (avatarSpec.startsWith('upload:')) {
      const rel = avatarSpec.slice('upload:'.length).trim()
      if (rel && !rel.includes('..')) candidates.push(join(botDir, rel))
    } else if (!avatarSpec.includes('..')) {
      candidates.push(join(botDir, avatarSpec))
    }
  }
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
        const avatarDataUrl = !isMascot ? await findCustomBotAvatarDataUrl(botDir, avatar) : null
        const meta: LocalBotMeta = {
          id,
          name: typeof parsed.name === 'string' ? parsed.name.trim() : undefined,
          agent: typeof parsed.agent === 'string' ? parsed.agent.trim() : undefined,
          avatar,
          avatarColor,
          avatarDataUrl: avatarDataUrl ?? undefined,
          avatarKey: avatarDataUrl && id ? `custom:${id}` : undefined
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

let cachedMascotAssetsDir: string | null | undefined = undefined
let cachedMascotDirFiles: string[] | null = null
const mascotDataUrlCache = new Map<string, string>()

function getCandidateMascotAssetDirs(): string[] {
  const home = homedir()
  const dirs: string[] = []
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (resourcesPath) {
    dirs.push(join(resourcesPath, 'app.asar.unpacked', 'out', 'renderer', 'assets'))
  }
  if (process.platform === 'darwin') {
    dirs.push(
      '/Applications/Orca.app/Contents/Resources/app.asar.unpacked/out/renderer/assets',
      join(home, 'Applications', 'Orca.app', 'Contents', 'Resources', 'app.asar.unpacked', 'out', 'renderer', 'assets'),
      join(home, 'Downloads', 'Orca 2.app', 'Contents', 'Resources', 'app.asar.unpacked', 'out', 'renderer', 'assets'),
      join(home, 'Downloads', 'Orca.app', 'Contents', 'Resources', 'app.asar.unpacked', 'out', 'renderer', 'assets')
    )
  }
  return dirs
}

async function resolveMascotAssetsDir(): Promise<{ dir: string; files: string[] } | null> {
  if (cachedMascotAssetsDir !== undefined) {
    return cachedMascotAssetsDir && cachedMascotDirFiles
      ? { dir: cachedMascotAssetsDir, files: cachedMascotDirFiles }
      : null
  }
  for (const dir of getCandidateMascotAssetDirs()) {
    try {
      const files = await readdir(dir)
      if (files.length > 0) {
        cachedMascotAssetsDir = dir
        cachedMascotDirFiles = files
        return { dir, files }
      }
    } catch {
      // Try next candidate.
    }
  }
  cachedMascotAssetsDir = null
  cachedMascotDirFiles = null
  return null
}

async function defaultReadMascotAssets(mascotIds: readonly string[]): Promise<MascotAssetMap> {
  const result = new Map<string, string>()
  const uniqueIds = Array.from(new Set(mascotIds.filter(Boolean)))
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
      const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const webpRe = new RegExp(`^${escaped}-(?!(?:rim|cut)-)[^/]+\\.webp$`, 'i')
      const svgRe = new RegExp(`^${escaped}-[^/]+\\.svg$`, 'i')
      const matched = resolved.files.find((f) => webpRe.test(f)) ?? resolved.files.find((f) => svgRe.test(f))
      if (!matched) return
      const dataUrl = await readImageAsDataUrl(join(resolved.dir, matched))
      if (dataUrl) {
        const key = `mascot:${id}`
        mascotDataUrlCache.set(key, dataUrl)
        result.set(key, dataUrl)
      }
    })
  )

  return result
}

function getCandidateOrchestrationDbPaths(): string[] {
  const home = homedir()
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
      if (!trimmed) continue
      const rows = JSON.parse(trimmed) as DbBotGroupRow[]
      if (!Array.isArray(rows)) continue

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

  return merged
}

async function defaultLaunchFloatApp(args: string[]): Promise<OpenFloatWindowOutput> {
  if (process.platform !== 'darwin') {
    return { ok: false, message: '独立小窗目前仅支持 macOS。' }
  }
  const appPath = await resolveFloatAppPath()
  if (!appPath) {
    return { ok: false, message: '未找到「Bot指挥台小窗.app」。请在源码仓库根目录运行 ./float/build.sh，若插件单独安装，请将小窗移至「应用程序」。' }
  }
  try {
    // Launch Services reuses the running instance even while SSE is reconnecting.
    await execFileAsync('/usr/bin/open', ['-a', appPath, '--args', ...args], { timeout: 5000 })
    return { ok: true, via: 'open', appPath }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return { ok: false, appPath, message: `无法打开小窗：${reason}` }
  }
}

const DEFAULT_DEPS: WorkerDeps = {
  runOrcaCli: defaultRunOrcaCli,
  readLocalIdentities,
  readLocalBotMeta: defaultReadLocalBotMeta,
  readMascotAssets: defaultReadMascotAssets,
  readDbBotGroups: defaultReadDbBotGroups,
  launchFloatApp: defaultLaunchFloatApp,
  now: () => Date.now(),
  enablePolling: true,
  enableLocalBridge: true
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
  const disposables: Disposable[] = []
  const liveSignals = new Map<string, LiveAgentSignal>()

  let cachedSnapshot: BotsSnapshot | null = null
  let inFlightSnapshot: Promise<BotsSnapshot> | null = null
  let activeWorkspaceId: string | null = null
  const remoteChecks = new Map<string, Promise<RemoteCheck>>()
  const pendingChecks = new Map<string, ReturnType<typeof setTimeout>>()
  let localBridge: LocalBridgeHandle | null = null
  let bridgeStartPromise: Promise<void> | null = null
  let floatLaunch: Promise<OpenFloatWindowOutput> | null = null
  let lastWorktrees: WorktreeRecord[] = []
  let activityTimer: ReturnType<typeof setTimeout> | null = null
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let disposed = false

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
      return page.truncated ? [] : page.worktrees
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  async function fetchBotsAndRemoteWorktrees(warnings: string[]) {
    let roster
    try {
      roster = await fetchRawBots()
    } catch (err) {
      const unavailable = isCliUnavailable(err)
      const rosterError: BotsSnapshot['rosterError'] = unavailable
        ? { code: 'cli_unavailable', message: CLI_UNAVAILABLE }
        : { code: 'read_failed', message: READ_FAILED }
      if (!unavailable) {
        const detail = sanitizeCliStderr(err)
        orca.log(detail ? `bots read_failed: ${detail}` : 'bots read_failed')
      }
      warnings.push(rosterError.message)
      return { rawBots: [], remoteWorktrees: [], unreachableHosts: [], rosterError }
    }
    const { bots, unreachableHosts } = roster
    const offline = new Set(unreachableHosts)
    const hosts = new Set<string>()
    for (const bot of bots) {
      if (bot.host === 'local') continue
      if (unreachableHosts.includes(bot.hostLabel)) {
        offline.delete(bot.hostLabel)
        offline.add(bot.host)
      }
      hosts.add(bot.host)
    }
    const pages = await Promise.all(Array.from(hosts, async (host) => {
      if (offline.has(host)) return []
      const rows = await fetchRemoteWorktrees(host)
      if (!rows) offline.add(host)
      return rows ?? []
    }))
    for (const host of offline) warnings.push(`远端节点 ${host} 离线或不可达，请检查连接后刷新。`)
    return { rawBots: bots, remoteWorktrees: pages.flat(), unreachableHosts: [...offline] }
  }

  async function fetchWorktrees(warnings: string[]): Promise<WorktreeRecord[]> {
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
      return []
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

  async function syncStatusBar(snapshot: BotsSnapshot): Promise<void> {
    const summary = readWarning(snapshot) ?? formatStatusBarSummary(snapshot.counts)
    try {
      await orca.host.call('statusBar.update', {
        id: STATUS_BAR_ID,
        text: summary.text,
        tone: summary.tone,
        tooltip: summary.tooltip,
        visible: true
      })
    } catch {
      // Status bar may be unavailable in headless or non-desktop environments.
    }
  }

  async function computeSnapshot(force = false): Promise<BotsSnapshot> {
    if (!force && cachedSnapshot && deps.now() - cachedSnapshot.updatedAt < SNAPSHOT_REUSE_MS) {
      return cachedSnapshot
    }
    if (inFlightSnapshot) return inFlightSnapshot

    inFlightSnapshot = (async () => {
      const warnings: string[] = []
      const [roster, localMeta, worktrees, hostAgents, dbGroups, storedCustom] = await Promise.all([
        fetchBotsAndRemoteWorktrees(warnings),
        deps.readLocalBotMeta(),
        fetchWorktrees(warnings),
        fetchHostAgents(),
        deps.readDbBotGroups(),
        orca.storage.get(STORAGE_CUSTOM_GROUPS).catch(() => null)
      ])

      const { rawBots, remoteWorktrees, unreachableHosts } = roster
      const customGroups = normalizeCustomGroups(storedCustom)
      const combinedSignals: LiveAgentSignal[] = [...hostAgents, ...liveSignals.values()]

      const mascotIds: string[] = []
      for (const raw of rawBots) {
        if (raw.host !== 'local') continue
        const meta = localMeta.byId.get(raw.id) ?? localMeta.byName.get(raw.name)
        const mascotId = parseMascotId(meta?.avatar)
        if (mascotId) mascotIds.push(mascotId)
      }
      const avatarAssets = await deps.readMascotAssets(mascotIds)

      lastWorktrees = [...worktrees, ...remoteWorktrees]
      const snapshot = buildBotsSnapshot({
        rawBots,
        localMetaById: localMeta.byId,
        localMetaByName: localMeta.byName,
        avatarAssets,
        worktrees: lastWorktrees,
        unreachableHosts,
        liveSignals: combinedSignals,
        dbGroups,
        customGroups,
        warnings,
        now: deps.now()
      })

      if (roster.rosterError) snapshot.rosterError = roster.rosterError
      if (activeWorkspaceId) snapshot.activeWorkspaceId = activeWorkspaceId
      cachedSnapshot = snapshot
      await syncStatusBar(snapshot)
      return snapshot
    })()

    try {
      return await inFlightSnapshot
    } finally {
      inFlightSnapshot = null
    }
  }

  function broadcastSnapshot(snapshot: BotsSnapshot): void {
    if (!disposed) {
      let postPayload: BotsSnapshot = snapshot
      if (Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > MAX_PANEL_POST_BYTES) {
        postPayload = { ...snapshot, avatarAssets: {} }
      }
      orca.panels.post('bots.updated', postPayload)
      localBridge?.broadcast('snapshot', {
        snapshot,
        activeWorkspaceId
      })
    }
  }

  async function refreshAndBroadcast(force = true): Promise<BotsSnapshot> {
    const snapshot = await computeSnapshot(force)
    broadcastSnapshot(snapshot)
    return snapshot
  }

  function scheduleRefresh(): void {
    if (disposed) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      void refreshAndBroadcast(true)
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
      if (local.length) lastWorktrees = [...local, ...lastWorktrees.filter((w) => w.sourceHost !== 'local')]
      const signals = [...agents, ...liveSignals.values()]
      const bots = snapshotBots(snapshot)
      let changed = false
      for (const bot of bots) {
        const next = inferBotStatus(bot, lastWorktrees, signals, bots)
        if (next.status !== bot.status || next.unread !== bot.unread ||
          next.activeSessionTitle !== (bot.activeSessionTitle ?? null) || next.lastActivityAt !== bot.lastActivityAt) {
          Object.assign(bot, next)
          changed = true
        }
      }
      if (!changed) return
      snapshot.counts = countStatuses(bots)
      sortBots(snapshot.soloBots)
      for (const group of snapshot.groups) {
        group.counts = countStatuses(sortBots(group.bots))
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
    const offline = !!roster?.unreachableHosts.includes(host) || rows === null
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
      const node = snapshot.hosts.find((node) => node.id === host)
      if (node) node.unreachable = true
      if (!snapshot.unreachableHosts?.includes(host)) (snapshot.unreachableHosts ??= []).push(host)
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
    if (!rows) return unreachable(host, 'bot')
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

    const snapshot = cachedSnapshot ?? (await computeSnapshot(false))
    // The explicit section ID takes precedence over legacy bare room IDs.
    // A custom section matching a bare room ID must never open that room.
    let groups = snapshot.groups.filter((g) => g.id === rawGroupId)
    if (!groups.length) groups = snapshot.groups.filter((g) => g.groupId === rawGroupId)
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
    if (!workspaceSelector || matchedGroup?.source !== 'db' ||
      (input.host !== undefined && input.host !== (matchedGroup.host || 'local')) ||
      (input.folderWorkspaceId !== undefined && normalizeFolderWorkspaceSelector(input.folderWorkspaceId) !== workspaceSelector) ||
      snapshotBots(snapshot).some((b) => normalizeFolderWorkspaceSelector(b.folderWorkspaceId) === workspaceSelector) ||
      snapshot.groups.some((g) => g !== matchedGroup && normalizeFolderWorkspaceSelector(g.folderWorkspaceId) === workspaceSelector)) {
      return {
        ok: false,
        targetType: 'group',
        groupId: resolvedGroupId,
        code: 'missing_workspace_id',
        message: `无法打开「${groupName}」群聊：缺少关联的群聊工作区 ID（可能是尚未同步到本机的远端群组），请从左侧边栏打开。`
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
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        targetType: 'group',
        groupId: resolvedGroupId,
        workspaceId: workspaceSelector,
        code: 'workspace_open_failed',
        message: `无法打开「${groupName}」群聊（请确认已授予 workspace:write 权限且该群聊工作区已在本机桌面端列出）：${reason}`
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
      void refreshAndBroadcast(intervalSec * 1000 < SNAPSHOT_REUSE_MS)
    }, intervalSec * 1000)
    if (typeof pollTimer.unref === 'function') {
      pollTimer.unref()
    }
  }

  // Register panel RPC handlers
  disposables.push(
    orca.panels.handle('bots.snapshot', async (input) => {
      return computeSnapshot(Boolean(input?.force))
    })
  )

  disposables.push(
    orca.panels.handle('bots.listChats', async (input) => {
      return listBotChats(input)
    })
  )

  disposables.push(
    orca.panels.handle('bots.openChat', async (input) => {
      return openBotChat(input)
    })
  )

  disposables.push(
    orca.panels.handle('bots.openGroupChat', async (input) => {
      return openBotGroupChat(input)
    })
  )

  disposables.push(
    orca.panels.handle('bots.saveCustomGroups', async (input) => {
      const normalized: CustomGroupConfig[] = normalizeCustomGroups(input?.groups)
      await orca.storage.set(STORAGE_CUSTOM_GROUPS, normalized as unknown as JsonValue)
      // A refresh already in flight may have read the old preferences.
      // Only confirm a save from a fresh read of our own storage.
      if (inFlightSnapshot) await inFlightSnapshot
      const snapshot = await refreshAndBroadcast(true)
      // A failed read also produces an empty list in a best-effort snapshot.
      // Confirm even a request to clear all custom groups against the store.
      const stored = await orca.storage.get(STORAGE_CUSTOM_GROUPS)
      return { ok: isDeepStrictEqual(stored, normalized) && isDeepStrictEqual(snapshot.customGroups, normalized), snapshot }
    })
  )

  disposables.push(
    orca.panels.handle('bots.floatWindowStatus', async () => ({
      connected: localBridge?.floatConnected ?? false
    }))
  )

  disposables.push(
    orca.panels.handle('bots.openFloatWindow', async (): Promise<OpenFloatWindowOutput> => {
      if (!localBridge && bridgeStartPromise) await bridgeStartPromise
      if (disposed) return { ok: false, message: '插件正在重载，请稍后重试。' }
      if (localBridge?.broadcast('control', { action: 'expand' })) {
        return { ok: true, via: 'control' }
      }
      if (!floatLaunch) {
        const launcher = deps.launchFloatApp ?? defaultLaunchFloatApp
        floatLaunch = launcher(['--mode', 'float']).finally(() => { floatLaunch = null })
      }
      return floatLaunch
    })
  )

  // Register commands
  disposables.push(
    orca.commands.register('bot-command-center.refresh', async () => {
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
      }
    })
  )

  if (deps.enableLocalBridge) {
    bridgeStartPromise = startLocalBridge(
      {
        getSnapshot: (force) => computeSnapshot(force),
        openChat: (input) => openBotChat(input),
        openGroupChat: (input) => openBotGroupChat(input),
        listChats: (input) => listBotChats(input),
        getActiveWorkspaceId: () => activeWorkspaceId,
        onFloatConnectionChange: (connected) => {
          if (!disposed) orca.panels.post('bots.floatWindowChanged', { connected })
        },
        log: (msg) => orca.log(msg)
      },
      {
        discoveryFile: deps.bridgeDiscoveryFile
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
    for (const timer of pendingChecks.values()) clearTimeout(timer)
    pendingChecks.clear()
    if (activityTimer) clearTimeout(activityTimer)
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
    void computeSnapshot(true)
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
