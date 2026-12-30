// Shared panel <-> worker RPC protocol and domain types.

export type BotStatus = 'working' | 'waiting' | 'idle' | 'paused'

export type ColorScheme = 'light' | 'dark'

export type ViewMode = 'grid' | 'list'

export type OpenTargetType = 'group' | 'bot' | 'chat'

export interface StatusCounts {
  all: number
  waiting: number
  working: number
  idle: number
  paused: number
}

export interface BotItem {
  id: string
  name: string
  shortName: string
  agent: string
  avatar: string | null
  avatarKey: string | null
  avatarColor: string | null
  avatarUrl?: string | null
  emoji: string
  accentColor: string
  specialty: string
  paused: boolean
  host: string
  hostLabel: string
  hostShort?: string
  catalogStatus?: CatalogStatus
  isRemote: boolean
  chatsCount: number
  hasHomeChat: boolean
  status: BotStatus
  unread: boolean
  lastActivityAt: number | null
  /** First membership for older clients only. Never use it to route a group chat. */
  groupId: string | null
  /** Parallel arrays of all section IDs and titles, including custom groups. */
  groupIds: string[]
  groupNames: string[]
  /** Bare ID of the unique botHome folder, never an arbitrary child workspace. */
  folderWorkspaceId?: string | null
  hostUnreachable?: boolean
  routeUnavailable?: boolean
  activeSessionTitle?: string | null
  /** Short, in-memory previews from the live worktree list. Never written to storage. */
  lastAsked?: string
  lastSaid?: string
}

/** A question a Bot has put to the owner. Reading or marking it never answers it. */
export interface NeedItem {
  key: string
  host: string
  botId: string
  botName: string
  title: string
  question: string
  detail: string
  options: string[]
  decisions: number
  askedAt: number
  stamp: string
  chatId: string | null
  home: boolean
  /** Section ID of the shared room it was asked in. */
  groupId?: string
  /** Name of that room. Without a groupId the room can no longer be found. */
  roomName?: string
  seen?: boolean
  /** Kept from before its computer went out of reach. */
  stale?: boolean
}

export interface NeedsSnapshot {
  items: NeedItem[]
  total: number
  failedHosts: string[]
}

/** One question, or every question the owner had on screen when marking all. */
export interface MarkNeedSeenInput { key?: string; keys?: string[]; seen: boolean }
export interface MarkNeedSeenOutput { ok: boolean; message?: string }
export interface SetHostAliasInput { host: string; alias: string }
export interface SetHostAliasOutput { ok: boolean; snapshot?: BotsSnapshot; message?: string }

export interface BotGroupMemberSession {
  botId: string
  sessionId: string
  host?: string
}

export interface BotGroup {
  id: string
  name: string
  icon: string
  source: 'db' | 'custom'
  botIds: string[]
  bots: BotItem[]
  counts: StatusCounts
  groupId?: string | null
  host?: string
  hostLabel?: string
  hostShort?: string
  origin?: 'sqlite' | 'paired'
  catalogStatus?: CatalogStatus
  freshUntil?: number
  unresolvedMembers?: number
  folder?: string | null
  folderWorkspaceId?: string | null
  memberSessions?: BotGroupMemberSession[]
  canOpenGroupChat?: boolean
  latestPreview?: string | null
  latestAuthor?: string | null
  lastActivityAt?: number | null
}

export interface CustomGroupConfig {
  id: string
  name: string
  icon: string
  botIds: string[]
}

export interface PinnedTargetsConfig {
  groups: string[]
  bots: string[]
  /** Short names the owner typed for the wall, by Bot key. Absent when there are none. */
  names?: Record<string, string>
}

export interface UpdatePinnedTargetInput {
  kind: 'group' | 'bot'
  key: string
  /** 'pin' adds a Bot last, so no other Bot moves. 'place' puts it before another one, or last. */
  action: 'pin' | 'unpin' | 'moveTop' | 'place' | 'rename'
  before?: string | null
  /** With 'rename'. Empty restores the automatic short name. */
  name?: string
}

export interface UpdatePinnedTargetOutput {
  ok: boolean
  pinnedTargets: PinnedTargetsConfig
  snapshot?: BotsSnapshot
  message?: string
}

export type CatalogStatus = 'ready' | 'empty' | 'syncing' | 'unreachable' | 'unsupported'
export interface HostNodeInfo {
  routeUnavailable?: boolean
  catalogStatus?: CatalogStatus
  /** One line for people, when this node's groups are missing or only a saved copy. */
  catalogNotice?: string
  rosterStatus?: 'ready' | 'unreachable' | 'unknown'
  workspaceStatus?: 'ready' | 'unavailable' | 'unknown'
  id: string
  label: string
  /** The pairing name, when the owner gave this node another name here. */
  nodeName?: string
  count: number
  isRemote: boolean
  unreachable?: boolean
}

export interface BotChatItem {
  id: string
  title: string
  home: boolean
  closed: boolean
  lastActivityAt: number | null
  lastAsked: string | null
  lastSaid: string | null
}

export interface BotsSnapshot {
  groups: BotGroup[]
  soloBots: BotItem[]
  customGroups: CustomGroupConfig[]
  pinnedTargets?: PinnedTargetsConfig
  avatarAssets: Record<string, string>
  hosts: HostNodeInfo[]
  unreachableHosts?: string[]
  counts: StatusCounts
  /** Absent until the first read. Absent is not the same as "nothing waiting". */
  needs?: NeedsSnapshot
  updatedAt: number
  activeWorkspaceId?: string | null
  /** Orca's own appearance, as its panel last reported it. */
  colorScheme?: ColorScheme
  /** Only a failed roster read. An empty list and an offline peer are valid results. */
  rosterError?: { code: 'cli_unavailable' | 'read_failed'; message: string }
  /** The roster is the last good one, not a fresh read. `at` is absent after a restart. */
  rosterStale?: { at?: number; starting?: boolean }
  warnings: string[]
}

export interface OpenChatInput {
  targetType?: 'bot' | 'chat'
  botName: string
  botId?: string
  host?: string
  chatId?: string
  /** Optional panel hint. Only a consistency check against the independently verified Home. */
  folderWorkspaceId?: string
  /** With a chatId: open the Bot itself if that chat has since been closed. */
  fallback?: 'bot'
}

export interface OpenChatOutput {
  ok: boolean
  targetType?: 'bot' | 'chat'
  chatId?: string
  workspaceId?: string
  code?:
    | 'invalid_target_type'
    | 'group_proxy_session_blocked'
    | 'missing_bot'
    | 'no_active_chat'
    | 'remote_host_unreachable'
    | 'missing_workspace_id'
    | 'workspace_mismatch'
    | 'workspace_open_failed'
    | 'focus_failed'
    | 'open_failed'
  message?: string
}

export interface OpenGroupChatInput {
  targetType?: 'group'
  groupId: string
  groupName?: string
  host?: string
  folderWorkspaceId?: string
}

export interface OpenGroupChatOutput {
  ok: boolean
  targetType: 'group'
  groupId?: string
  workspaceId?: string
  code?:
    | 'invalid_target_type'
    | 'missing_group_id'
    | 'group_proxy_session_blocked'
    | 'custom_group_not_chat'
    | 'missing_workspace_id'
    | 'workspace_open_failed'
    | 'group_open_unsupported'
  message?: string
}

export interface ListChatsInput {
  botName: string
  host?: string
  includeAll?: boolean
}

export interface ListChatsOutput {
  ok: boolean
  chats: BotChatItem[]
  message?: string
}

export interface SaveCustomGroupsInput {
  groups: CustomGroupConfig[]
}

export interface SaveCustomGroupsOutput {
  ok: boolean
  snapshot: BotsSnapshot
}

export interface AvatarBatch {
  assets: Record<string, string>
  deferred: string[]
}

export interface FloatStatus {
  connected: boolean
  phase?: 'building' | 'opening' | 'failed'
  message?: string
  /** What to run in Terminal before trying again. */
  command?: string
}

export interface OpenFloatWindowOutput {
  ok: boolean
  via?: 'control' | 'open' | 'building'
  appPath?: string
  message?: string
}

declare module 'orca' {
  interface PluginRequests {
    /** Fetch grouped bots, solo bots, host list, and realtime status counts. */
    'bots.snapshot': { input: { force?: boolean } | undefined; output: BotsSnapshot }
    /** Only keys present in the worker's current roster are eligible. */
    'bots.avatarAssets': { input: { keys: string[] }; output: AvatarBatch }
    /** Open a verified Bot workspace or focus an exact chatId. */
    'bots.openChat': { input: OpenChatInput; output: OpenChatOutput }
    /** Open an Orca Bot Group chat directly from a group header. */
    'bots.openGroupChat': { input: OpenGroupChatInput; output: OpenGroupChatOutput }
    /** List chats for a bot so the panel can jump to any session. */
    'bots.listChats': { input: ListChatsInput; output: ListChatsOutput }
    /** Save user-defined groups to plugin storage and return updated snapshot. */
    'bots.saveCustomGroups': { input: SaveCustomGroupsInput; output: SaveCustomGroupsOutput }
    /** Pin, unpin, or move a group or Bot to the top of pinned targets. */
    'bots.updatePinnedTarget': { input: UpdatePinnedTargetInput; output: UpdatePinnedTargetOutput }
    /** Mark a question as looked at. The Orca item stays as it is. */
    'bots.markNeedSeen': { input: MarkNeedSeenInput; output: MarkNeedSeenOutput }
    /** Give a paired node a readable name in this plugin only. */
    'bots.setHostAlias': { input: SetHostAliasInput; output: SetHostAliasOutput }
    /** Read the companion's connection without opening it. */
    'bots.floatWindowStatus': { input: undefined; output: FloatStatus }
    /** Show the full window and bring the single companion instance forward. */
    'bots.openFloatWindow': { input: undefined; output: OpenFloatWindowOutput }
  }

  interface PluginPanelEvents {
    /** Broadcast to open panels whenever bot status or grouping changes. */
    'bots.updated': BotsSnapshot
    'bots.invalidated': { updatedAt: number }
    'bots.floatWindowChanged': FloatStatus
  }
}
