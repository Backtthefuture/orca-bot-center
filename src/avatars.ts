import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import * as zlib from 'node:zlib'
import type { AvatarBatch, BotItem, BotsSnapshot } from './protocol'

const MAX_PNG = 2 * 1024 * 1024
export const MAX_AVATAR_BATCH = 192 * 1024
export const MAX_AVATAR_KEYS = 8

// Verify actual PNG chunks, checksum, dimensions and a bounded zlib stream.
// A remote URL, filename or merely prefixed blob is never treated as an image.
export function validPng(base64: string, thumbnail = false): Buffer | null {
  if (typeof zlib.crc32 !== 'function' || typeof base64 !== 'string' || base64.length > 4 * Math.ceil(MAX_PNG / 3) ||
    base64.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return null
  const png = Buffer.from(base64, 'base64')
  if (png.length < 57 || png.length > MAX_PNG || png.toString('hex', 0, 8) !== '89504e470d0a1a0a' ||
    png.readUInt32BE(8) !== 13 || png.toString('latin1', 12, 16) !== 'IHDR') return null
  const side = png.readUInt32BE(16)
  if (side !== png.readUInt32BE(20) || side < (thumbnail ? 1 : 512) || side > 2000 ||
    ![1, 2, 4, 8, 16].includes(png[24]) || ![0, 2, 3, 4, 6].includes(png[25]) ||
    (png[25] === 3 && png[24] === 16) || (png[24] < 8 && ![0, 3].includes(png[25])) ||
    png[26] || png[27] || png[28] > 1) return null
  const chunks: Buffer[] = []
  for (let start = 8; start + 12 <= png.length;) {
    const length = png.readUInt32BE(start)
    const type = png.toString('latin1', start + 4, start + 8)
    const end = start + 8 + length
    if (end + 4 > png.length || zlib.crc32(png.subarray(start + 4, end)) !== png.readUInt32BE(end) ||
      (start !== 8 && type === 'IHDR') || type === 'acTL') return null
    if (type === 'IDAT') chunks.push(png.subarray(start + 8, end))
    if (type === 'IEND' && !length && end + 4 === png.length && chunks.length) {
      try {
        const bytes = zlib.inflateSync(Buffer.concat(chunks), { maxOutputLength: side * (side * 8 + 16) })
        const channels = [1, 0, 3, 1, 2, 0, 4][png[25]]
        const stride = 1 + Math.ceil(side * channels * png[24] / 8)
        if (png[28] === 0) {
          if (bytes.length !== side * stride) return null
          for (let row = 0; row < side; row++) if (bytes[row * stride] > 4) return null
        }
        return bytes.length ? png : null
      } catch { return null }
    }
    start = end + 4
  }
  return null
}

export async function avatarPngUrl(base64: string) {
  let png = validPng(base64)
  if (!png) return null
  if (process.platform === 'darwin') {
    const dir = await mkdtemp(join(tmpdir(), 'bcc-avatar-'))
    try {
      const input = join(dir, 'input.png')
      const output = join(dir, 'preview.png')
      await writeFile(input, png, { mode: 0o600 })
      await promisify(execFile)('/usr/bin/sips', ['--resampleWidth', '128', input, '--out', output],
        { timeout: 3000, maxBuffer: 8192 })
      const preview = validPng((await readFile(output)).toString('base64'), true)
      if (preview && preview.length < png.length) png = preview
    } catch { /* A small original remains usable without a thumbnail. */ }
    finally { await rm(dir, { recursive: true, force: true }) }
  }
  return png.byteLength <= 128 * 1024 ? `data:image/png;base64,${png.toString('base64')}` : null
}

type LoadUpload = (bot: BotItem, key: string) => Promise<string | null>

export class AvatarStore {
  private cache = new Map<string, string>()
  private pending = new Map<string, Promise<string | null>>()
  private retryAt = new Map<string, number>()
  private eligible = new Map<string, BotItem>()
  private load: LoadUpload

  constructor(load: LoadUpload) { this.load = load }

  index(snapshot: BotsSnapshot) {
    this.eligible.clear()
    for (const bot of [...snapshot.soloBots, ...snapshot.groups.flatMap(g => g.bots)]) {
      if (!bot.avatarKey) continue
      const key = bot.avatarKey
      this.eligible.set(key, bot)
      const known = this.cache.get(key)
      if (known) snapshot.avatarAssets[key] = known
    }
    for (const cache of [this.cache, this.retryAt]) {
      for (const key of cache.keys()) if (!this.eligible.has(key)) cache.delete(key)
    }
  }

  private async get(snapshot: BotsSnapshot, key: string) {
    const bot = this.eligible.get(key)
    if (!bot) return null
    if (snapshot.avatarAssets[key]) return snapshot.avatarAssets[key]
    if (!key.startsWith('upload:') || !bot.avatar?.startsWith('upload:') || bot.hostUnreachable || bot.routeUnavailable ||
      (this.retryAt.get(key) ?? 0) > Date.now()) return null
    if (this.cache.has(key)) return this.cache.get(key)
    let task = this.pending.get(key)
    if (!task) {
      task = this.load(bot, key).then(async data => {
        const url = data === null ? null : await avatarPngUrl(data)
        // A version may be announced before its bytes arrive. Apply the
        // same bounded backoff for a missing PNG as for a failed transfer.
        if (!url) throw new Error('头像暂不可用')
        if (this.eligible.has(key)) this.cache.set(key, url)
        return url
      }).catch(() => {
        if (this.eligible.has(key)) this.retryAt.set(key, Date.now() + 45_000)
        return null
      }).finally(() => this.pending.delete(key))
      this.pending.set(key, task)
    }
    const url = await task
    if (!this.eligible.has(key)) return null
    if (url) snapshot.avatarAssets[key] = url
    return url
  }

  async batch(snapshot: BotsSnapshot, keys: unknown): Promise<AvatarBatch> {
    const result: AvatarBatch = { assets: {}, deferred: [] }
    if (!Array.isArray(keys) || keys.length > MAX_AVATAR_KEYS) return result
    const unique = [...new Set(keys.filter(k => typeof k === 'string' && k.length <= 256 && this.eligible.has(k)))]
    const urls = await Promise.all(unique.map(key => this.get(snapshot, key)))
    for (const [i, key] of unique.entries()) {
      const url = urls[i]
      if (!url || !this.eligible.has(key)) continue
      result.assets[key] = url
      // Reserve space for the entire remaining key list and JSON framing.
      if (Buffer.byteLength(JSON.stringify(result)) > MAX_AVATAR_BATCH - 4096) {
        delete result.assets[key]
        if (url.length < MAX_AVATAR_BATCH - 8192) result.deferred.push(key)
      }
    }
    return result
  }

  async fillBridge(snapshot: BotsSnapshot) {
    await Promise.all(Array.from(this.eligible.keys(), key => this.get(snapshot, key)))
    return snapshot
  }
}
