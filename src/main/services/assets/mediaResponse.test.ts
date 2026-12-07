import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { streamMediaResponse } from './mediaResponse'

it('streams full, bounded, open-ended and suffix media ranges with their exact lengths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'muse-test-media-range-'))
  try {
    const path = join(root, 'range.webm')
    await writeFile(path, '0123456789')
    for (const [range, status, contentRange, body] of [
      [undefined, 200, null, '0123456789'],
      ['bytes=1-3', 206, 'bytes 1-3/10', '123'],
      ['bytes=8-', 206, 'bytes 8-9/10', '89'],
      ['bytes=-2', 206, 'bytes 8-9/10', '89'],
      ['bytes=8-100', 206, 'bytes 8-9/10', '89'],
      ['bytes=10-', 416, 'bytes */10', ''],
      ['bytes=4-2', 416, 'bytes */10', '']
    ] as const) {
      const request = new Request('muse://local/preview/test', { headers: range ? { range } : {} })
      const response = await streamMediaResponse(path, request)
      expect(response.status).toBe(status)
      expect(response.headers.get('content-range')).toBe(contentRange)
      expect(response.headers.get('accept-ranges')).toBe('bytes')
      expect(response.headers.get('content-type')).toBe('video/webm')
      if (status !== 416) expect(response.headers.get('content-length')).toBe(String(body.length))
      expect(await response.text()).toBe(body)
    }
    const head = await streamMediaResponse(path, new Request('muse://local/preview/test', { method: 'HEAD' }))
    expect(head.headers.get('content-length')).toBe('10')
    expect(head.body).toBeNull()
  } finally { await rm(root, { recursive: true, force: true }) }
})
