// macOS window operations for this worker's own Orca app. No selector from an
// HTTP request is ever used to resolve an app, process, file or AX attribute.
import { execFile } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { EXECUTABLE } from './float-build'

const run = promisify(execFile)
const env = { HOME: homedir(), PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' }
type Parent = { ppid: number; executable: string }
type ReadParent = (pid: number) => Promise<Parent | null>

async function readParent(pid: number): Promise<Parent | null> {
  const { stdout } = await run('/bin/ps', ['-ww', '-o', 'ppid=,comm=', '-p', String(pid)],
    { env, timeout: 750, maxBuffer: 8192 })
  const match = stdout.trim().match(/^(\d+)\s+(\/.+)$/)
  return match ? { ppid: Number(match[1]), executable: match[2] } : null
}

export async function resolveHostOrcaPid(appPath: string | null, first = process.ppid,
  read: ReadParent = readParent): Promise<number | null> {
  if (!appPath?.startsWith('/') || !appPath.endsWith('.app')) return null
  const main = join(appPath, 'Contents/MacOS/Orca')
  const seen = new Set<number>([process.pid])
  let pid = first
  try {
    while (Number.isSafeInteger(pid) && pid > 1 && !seen.has(pid) && seen.size <= 12) {
      seen.add(pid)
      const row = await read(pid)
      if (!row) break
      if (row.executable === main) return pid
      // Stop at the first GUI root. Never follow one Orca app to another.
      if (row.executable.endsWith('.app/Contents/MacOS/Orca')) break
      pid = row.ppid
    }
  } catch { /* host already gone or ps unavailable */ }
  return null
}

export interface Frame { x: number; y: number; w: number; h: number }
export interface WindowWrite {
  action: 'shift' | 'restore'
  windowNumber: number
  expected: Frame
  target: Frame
  divider: boolean
}
export interface WindowReply {
  ok: boolean
  hostOrcaPid: number
  bridgeAxTrusted: boolean
  frame?: Frame
  windowNumber?: number
  sidebar?: 'expanded' | 'collapsed' | 'unknown'
  fullScreen?: boolean
  error?: string
}

function exactKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}
function bounded(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
}
function validFrame(value: unknown, minWidth: number): value is Frame {
  return exactKeys(value, ['x', 'y', 'w', 'h']) && bounded(value.x, -65536, 65536) &&
    bounded(value.y, -65536, 65536) && bounded(value.w, minWidth, 32768) && bounded(value.h, 240, 32768)
}

// Horizontal layout only. The helper rechecks the current CG window, seam,
// fullscreen state, button state, screen limits and the corresponding AX window.
export function parseWindowWrite(value: unknown): WindowWrite | null {
  if (!exactKeys(value, ['action', 'windowNumber', 'expected', 'target', 'divider'])) return null
  const { action, windowNumber, expected, target, divider } = value
  if ((action !== 'shift' && action !== 'restore') || typeof divider !== 'boolean' ||
      !bounded(windowNumber, 1, 0xffffffff) || !Number.isSafeInteger(windowNumber) ||
      !validFrame(expected, 300) || !validFrame(target, 640)) return null
  if (target.y !== expected.y || target.h !== expected.h || Math.abs(target.x - expected.x) > 388 ||
      (action === 'restore' && divider) || (action === 'shift' && !divider && target.x < expected.x)) return null
  return { action, windowNumber, expected, target, divider }
}

export interface HostWindowChannel {
  readonly pid: number
  check(): Promise<WindowReply>
  read(sidebar: boolean): Promise<WindowReply>
  write(request: WindowWrite): Promise<WindowReply>
  close(): void
}

type Execute = (executable: string, args: string[], signal: AbortSignal) => Promise<WindowReply>
const execute: Execute = async (executable, args, signal) => {
  const { stdout } = await run(executable, args, { env, signal, timeout: 4000, maxBuffer: 8192 })
  return JSON.parse(stdout)
}

// Do not run codesign or traverse the cache every second. Invalidate the
// verified binary when it is rebuilt or replaced, including an in-place rebuild.
export function verifiedWindowHelper(findApp: () => Promise<string | null>) {
  let cached: { path: string; stamp: string } | undefined
  async function stamp(path: string) {
    const stat = await lstat(path, { bigint: true })
    if (!stat.isFile() || !(stat.mode & 0o111n)) throw new Error('Invalid helper')
    return [stat.dev, stat.ino, stat.size, stat.ctimeNs].join(':')
  }
  return async () => {
    if (cached && await stamp(cached.path).catch(() => '') === cached.stamp) return cached.path
    cached = undefined
    const app = await findApp()
    if (!app) return null
    const path = join(app, 'Contents/MacOS', EXECUTABLE)
    cached = { path, stamp: await stamp(path) }
    return path
  }
}

export function createHostWindowChannel(pid: number, getBinary: () => Promise<string | null>,
  invoke: Execute = execute): HostWindowChannel {
  const abort = new AbortController()
  const fail = (error: string, trusted = false): WindowReply =>
    ({ ok: false, hostOrcaPid: pid, bridgeAxTrusted: trusted, error })
  async function call(command: string, extra: string[] = []): Promise<WindowReply> {
    try {
      const binary = await getBinary()
      if (!binary || abort.signal.aborted) return fail('helper_unavailable')
      const reply = await invoke(binary, ['--ax-helper', command, '--pid', String(pid), ...extra], abort.signal)
      if (reply.hostOrcaPid !== pid || typeof reply.ok !== 'boolean' ||
          typeof reply.bridgeAxTrusted !== 'boolean') return fail('wrong_host')
      return reply
    } catch { return fail('helper_unavailable') }
  }
  const pending = new Map<string, Promise<WindowReply>>()
  function readOnce(command: string, sidebar = false) {
    const key = sidebar ? 'sidebar' : command
    const active = pending.get(key)
    if (active) return active
    const query = call(command, sidebar ? ['--sidebar'] : []).finally(() => pending.delete(key))
    pending.set(key, query)
    return query
  }
  let adjusting = false
  return {
    pid,
    check: () => readOnce('check'),
    read: sidebar => readOnce('get-frame', sidebar),
    async write(request) {
      if (adjusting) return fail('in_progress', true)
      const safe = parseWindowWrite(request)
      if (!safe) return fail('invalid_frame')
      adjusting = true
      try { return await call('set-frame', [JSON.stringify(safe)]) }
      finally { adjusting = false }
    },
    close: () => abort.abort()
  }
}
