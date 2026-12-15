// Shared panel <-> worker RPC protocol and domain types.

export type BotStatus = 'working' | 'waiting' | 'idle' | 'paused'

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
  activeSessionTitle?: string | null
}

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

export interface HostNodeInfo {
  id: string
  label: string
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
  avatarAssets: Record<string, string>
  hosts: HostNodeInfo[]
  unreachableHosts?: string[]
  counts: StatusCounts
  updatedAt: number
  activeWorkspaceId?: string | null
  /** Only a failed roster read. An empty list and an offline peer are valid results. */
  rosterError?: { code: 'cli_unavailable' | 'read_failed'; message: string }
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

export interface OpenFloatWindowOutput {
  ok: boolean
  via?: 'control' | 'open'
  appPath?: string
  message?: string
}

declare module 'orca' {
  interface PluginRequests {
    /** Fetch grouped bots, solo bots, host list, and realtime status counts. */
    'bots.snapshot': { input: { force?: boolean } | undefined; output: BotsSnapshot }
    /** Open a verified Bot workspace or focus an exact chatId. */
    'bots.openChat': { input: OpenChatInput; output: OpenChatOutput }
    /** Open an Orca Bot Group chat directly from a group header. */
    'bots.openGroupChat': { input: OpenGroupChatInput; output: OpenGroupChatOutput }
    /** List chats for a bot so the panel can jump to any session. */
    'bots.listChats': { input: ListChatsInput; output: ListChatsOutput }
    /** Save user-defined groups to plugin storage and return updated snapshot. */
    'bots.saveCustomGroups': { input: SaveCustomGroupsInput; output: SaveCustomGroupsOutput }
    /** Read the companion's connection without opening it. */
    'bots.floatWindowStatus': { input: undefined; output: { connected: boolean } }
    /** Show the full window and bring the single companion instance forward. */
    'bots.openFloatWindow': { input: undefined; output: OpenFloatWindowOutput }
  }

  interface PluginPanelEvents {
    /** Broadcast to open panels whenever bot status or grouping changes. */
    'bots.updated': BotsSnapshot
    'bots.floatWindowChanged': { connected: boolean }
  }
}
