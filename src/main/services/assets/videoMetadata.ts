import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import sharp from 'sharp'

export const videoMimeTypes: Readonly<Record<string, string>> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm'
}

export type VideoMetadataExtractor = (managedVideoPath: string) => Promise<{
  width: number
  height: number
  durationMs: number
  posterPng: Buffer
}>

export async function createPlaceholderVideoMetadata(): ReturnType<VideoMetadataExtractor> {
  const width = 640
  const height = 360
  const posterPng = await sharp({
    create: { width, height, channels: 3, background: '#282b30' }
  }).png().toBuffer()
  return { width, height, durationMs: 0, posterPng }
}

const runProbe = promisify(execFile)

function probeExecutable() {
  if (process.platform === 'win32' && process.versions.electron && !process.defaultApp)
    return join(process.resourcesPath, 'ffprobe', 'ffprobe.exe')
  if (process.env.MUSE_FFPROBE_PATH) return process.env.MUSE_FFPROBE_PATH
  const staged = resolve('release', 'ffprobe', 'ffprobe.exe')
  return process.platform === 'win32' && existsSync(staged) ? staged : 'ffprobe'
}

// Packet counting alone can miss a truncated final MP4 atom or WebM segment.
async function checkLengths(path: string, webm: boolean, invalid: string) {
  const file = await open(path, 'r')
  try {
    const { size } = await file.stat()
    if (webm) {
      const header = Buffer.alloc(4096)
      const { bytesRead } = await file.read(header, 0, header.length, 0)
      const segment = header.subarray(0, bytesRead).indexOf(Buffer.from([0x18, 0x53, 0x80, 0x67]))
      if (segment < 0) return // atypically long EBML header, defer to the demuxer
      const start = segment + 4
      if (start + 8 > bytesRead && bytesRead < size) return
      const length = Math.clz32(header[start] ?? 0) - 23
      if (length > 8 || start + length > bytesRead) throw Error(invalid)
      const mask = (1n << BigInt(7 * length)) - 1n
      const value = BigInt('0x' + header.toString('hex', start, start + length)) & mask
      if (value !== mask && value > BigInt(size - start - length)) throw Error(invalid)
      return
    }
    const header = Buffer.alloc(16)
    let offset = 0
    for (let count = 0; offset < size; count++) {
      const { bytesRead } = await file.read(header, 0, 16, offset)
      if (count >= 100000 || bytesRead < 8) throw Error(invalid)
      const code = header.readUInt32BE()
      if (!code) return // extends to EOF
      const length = code === 1 ? Number(header.readBigUInt64BE(8)) : code
      if (length < (code === 1 ? 16 : 8) || length > size - offset) throw Error(invalid)
      offset += length
    }
  } finally { await file.close() }
}

/** A playable container and an Electron-decodable poster are separate checks. */
export async function inspectVideo(path: string, extract?: VideoMetadataExtractor, signal?: AbortSignal) {
  const invalid = '视频容器损坏、缺少有效视频轨或时长，未导入'
  const format = extname(path).toLowerCase() === '.webm' ? 'matroska' : 'mov'
  await checkLengths(path, format === 'matroska', invalid)
  const { stdout, stderr } = await runProbe(probeExecutable(), [
    '-v', 'error', '-protocol_whitelist', 'file', '-f', format, '-select_streams', 'V:0',
    '-count_packets', '-show_entries', 'stream=width,height,duration,nb_read_packets:format=duration',
    '-of', 'json', resolve(path)
  ], { timeout: 60000, maxBuffer: 256 * 1024, windowsHide: true, signal }).catch(error => {
    signal?.throwIfAborted()
    throw Error(typeof error.code === 'number' && !error.killed ? invalid : '视频检查工具不可用或检查超时，请重试')
  })
  // Truncated fast-start MP4 can still return dimensions and exit successfully.
  if (stderr.trim()) throw Error(invalid)
  const data = JSON.parse(stdout)
  const stream = data.streams?.[0]
  const width = Number(stream?.width), height = Number(stream?.height)
  const duration = Number(stream?.duration === 'N/A' ? data.format?.duration : stream?.duration ?? data.format?.duration)
  if (![width, height, duration, Number(stream?.nb_read_packets)].every(v => Number.isFinite(v) && v > 0))
    throw Error(invalid)
  signal?.throwIfAborted()
  const preview = await extract?.(path).catch(() => undefined)
  signal?.throwIfAborted()
  if (preview && preview.width > 0 && preview.height > 0 && Number.isFinite(preview.durationMs) && preview.durationMs > 0)
    return { ...preview, previewUnavailable: false }
  const { posterPng } = preview ?? await createPlaceholderVideoMetadata()
  return { width, height, durationMs: Math.max(1, Math.round(duration * 1000)), posterPng, previewUnavailable: true }
}
