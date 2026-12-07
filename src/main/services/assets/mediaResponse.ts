import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { extname } from 'node:path'
import { Readable } from 'node:stream'
import { videoMimeTypes } from './videoMetadata'

const mimeTypes: Readonly<Record<string, string>> = {
  ...videoMimeTypes, '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif'
}

export async function streamMediaResponse(path: string, request: Request): Promise<Response> {
  const file = await stat(path).catch(() => null)
  if (!file?.isFile()) return new Response('Media unavailable', { status: 404 })
  const headers = new Headers({
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Range',
    'Content-Type': mimeTypes[extname(path).toLowerCase()] ?? 'application/octet-stream'
  })
  const range = request.headers.get('range')
  let start = 0
  let end = file.size - 1
  if (range !== null) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim())
    if (match?.[1]) {
      start = Number(match[1])
      if (match[2]) end = Math.min(end, Number(match[2]))
    } else if (match?.[2]) {
      start = Math.max(0, file.size - Number(match[2]))
    } else {
      end = -1
    }
    if (start > end) {
      headers.set('Content-Range', `bytes */${file.size}`)
      return new Response(null, { status: 416, headers })
    }
    headers.set('Content-Range', `bytes ${start}-${end}/${file.size}`)
  }
  headers.set('Content-Length', String(end - start + 1))
  let body: ReadableStream<Uint8Array> | null = null
  if (request.method !== 'HEAD' && file.size > 0) {
    const stream = createReadStream(path, { start, end })
    body = Readable.toWeb(stream, {
      strategy: { highWaterMark: stream.readableHighWaterMark, size: (chunk: Buffer) => chunk.byteLength }
    }) as ReadableStream<Uint8Array>
  }
  return new Response(body, { status: range === null ? 200 : 206, headers })
}
