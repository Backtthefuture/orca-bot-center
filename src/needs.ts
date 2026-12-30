// The questions each Bot has put to the owner ("Needs you" items). Read-only:
// nothing here answers, closes or edits an item, and "seen" is this plugin's own mark.
import type { NeedItem, NeedsSnapshot } from './protocol'

const ROOM_SESSION = /^(?:chat:)?bot-group-member-/

/** Items change far less often than agent status, and every Bot costs one CLI call. */
export const NEEDS_TTL_MS = 120_000
/** The same window as the queue in float/web/desk.mjs. Older questions are a backlog. */
export const RECENT_MS = 24 * 60 * 60 * 1000
const CALL_TIMEOUT_MS = 5000
/** Per computer, so a slow one neither delays the others nor gets flooded. */
const CONCURRENCY = 4
const MAX_ITEMS = 150
const MAX_SEEN = 500

export interface NeedsTarget { host: string; id: string; name: string }
interface Entry { items: NeedItem[]; failed: boolean }
type RunCli = (args: string[], timeoutMs?: number) => Promise<string>
type Row = Record<string, unknown>

const keyOf = (host: string, id: string) => JSON.stringify([host, id])
const row = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}
const time = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined

// One readable line. Items are written in Markdown and may be pages long.
export function plainLine(value: unknown, limit: number): string {
  if (typeof value !== 'string') return ''
  const text = value.slice(0, limit * 6)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]*(?:#{1,6}|[-*+>])[ \t]+/gm, '')
    .replace(/\*\*|__|`+|~~/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const chars = [...text]
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : text
}

// null means the reply could not be trusted. An empty list is a real answer.
export function parseNeeds(raw: string, target: NeedsTarget, now: number): NeedItem[] | null {
  let parsed: Row
  try { parsed = row(JSON.parse(raw)) } catch { return null }
  const result = row(parsed.result ?? parsed)
  if (parsed.ok === false || !Array.isArray(result.items)) return null
  // A name or selector must never bring in another Bot's questions.
  if (typeof result.botId === 'string' && result.botId !== target.id) return null
  const items: NeedItem[] = []
  for (const value of result.items) {
    const item = row(value)
    const uid = typeof item.uid === 'string' ? item.uid : ''
    if (!uid || item.status !== 'needs_you' || (time(item.snoozedUntil) ?? 0) > now) continue
    const owner = row(item.owner).botId
    if (typeof owner === 'string' && owner !== target.id) continue
    const asked = row(item.question)
    const chat = row(item.chat)
    const decisions = Array.isArray(asked.decisions) ? asked.decisions.map(row) : []
    const replies = Array.isArray(decisions[0]?.replies) ? decisions[0].replies.map(row) : []
    const gist = plainLine(asked.gist ?? asked.text, 180)
    items.push({
      key: JSON.stringify([target.host, uid]),
      host: target.host,
      botId: target.id,
      botName: target.name,
      title: plainLine(item.title, 80) || '未命名事项',
      question: plainLine(decisions[0]?.question, 120) || gist.slice(0, 120),
      detail: gist,
      options: replies.map(r => plainLine(r.label, 28)).filter(Boolean).slice(0, 4),
      decisions: decisions.length,
      askedAt: time(row(asked.asked).at) ?? time(item.lastActivityAt) ?? 0,
      // A new question on the same item is unseen again.
      stamp: typeof asked.eventId === 'string' ? asked.eventId : String(time(item.lastActivityAt) ?? ''),
      chatId: typeof chat.id === 'string' ? chat.id.replace(/^chat:/, '') : null,
      home: chat.kind === 'home',
      ...(typeof chat.id === 'string' && ROOM_SESSION.test(chat.id) ? { roomName: plainLine(chat.title, 40) || '未命名群聊' } : {})
    })
  }
  return items
}

export function normalizeSeen(raw: unknown): Record<string, string> {
  const entries = Object.entries(row(raw)).filter((e): e is [string, string] => typeof e[1] === 'string')
  return Object.fromEntries(entries.slice(-MAX_SEEN))
}

export class NeedsStore {
  private entries = new Map<string, Entry>()
  private readAt = 0
  private pending: Promise<boolean> | null = null
  private run: RunCli
  private now: () => number

  constructor(run: RunCli, now: () => number = Date.now) {
    this.run = run
    this.now = now
  }

  get due() { return this.now() - this.readAt >= NEEDS_TTL_MS }

  /** Resolves to whether anything changed. `only` re-reads some Bots without resetting the timer. */
  async refresh(targets: readonly NeedsTarget[], only?: ReadonlySet<string>, offline: ReadonlySet<string> = new Set()): Promise<boolean> {
    // Never drop a request for specific Bots because a full pass is running:
    // that pass may already have gone past them.
    while (this.pending) {
      const running = this.pending
      if (!only) return running
      await running
    }
    const work = this.read(only ? targets.filter(t => only.has(t.id)) : targets, !only, offline)
      .finally(() => { this.pending = null })
    this.pending = work
    return work
  }

  private async read(targets: readonly NeedsTarget[], full: boolean, offline: ReadonlySet<string>) {
    const before = JSON.stringify([...this.entries])
    if (full) {
      this.readAt = this.now()
      const keep = new Set(targets.map(t => keyOf(t.host, t.id)))
      for (const key of this.entries.keys()) if (!keep.has(key)) this.entries.delete(key)
    }
    const queues = new Map<string, NeedsTarget[]>()
    for (const t of targets) if (!offline.has(t.host)) queues.set(t.host, [...queues.get(t.host) ?? [], t])
    const misses = new Map<string, number>()
    const next = async (queue: NeedsTarget[]): Promise<void> => {
      for (let target = queue.shift(); target; target = queue.shift()) {
        const { host, id } = target
        const key = keyOf(host, id)
        let items: NeedItem[] | null = null
        // Two misses in a row mean the node, not one Bot, is the problem.
        if ((misses.get(host) ?? 0) < 2) {
          const args = ['bot', 'item', 'list', '--bot', id, '--status', 'needs-you', '--limit', '100', '--json']
          if (host !== 'local') args.push('--environment', host)
          items = await this.run(args, CALL_TIMEOUT_MS).then(raw => parseNeeds(raw, target, this.now()), () => null)
          misses.set(host, items ? 0 : (misses.get(host) ?? 0) + 1)
        }
        // Keep the last good list. A failed read must not look like "all answered".
        this.entries.set(key, items ? { items, failed: false } : { items: this.entries.get(key)?.items ?? [], failed: true })
      }
    }
    await Promise.all([...queues.values()].flatMap(queue => Array.from({ length: CONCURRENCY }, () => next(queue))))
    return before !== JSON.stringify([...this.entries])
  }

  view(targets: readonly NeedsTarget[], seen: Record<string, string>, offline: ReadonlySet<string>): NeedsSnapshot | undefined {
    if (!this.readAt || (!this.entries.size && targets.length)) return
    const items: NeedItem[] = []
    const failed = new Set<string>()
    for (const { host, id } of targets) {
      const entry = this.entries.get(keyOf(host, id))
      if (!entry) continue
      const stale = offline.has(host)
      if (entry.failed && !stale) failed.add(host)
      for (const item of entry.items) {
        items.push({ ...item, ...(seen[item.key] === item.stamp ? { seen: true } : {}), ...(stale ? { stale: true } : {}) })
      }
    }
    items.sort((a, b) => b.askedAt - a.askedAt)
    return { items: items.slice(0, MAX_ITEMS), total: items.length, failedHosts: [...failed] }
  }
}
