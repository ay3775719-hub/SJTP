import { BrowserWindow } from 'electron'
import { logger, serializeError } from '../../logger'
import { createPlaceholderVideoMetadata, type VideoMetadataExtractor } from './videoMetadata'

export type { VideoMetadataExtractor } from './videoMetadata'

export const VIDEO_POSTER_PARTITION = 'muse-video-poster'
export const VIDEO_POSTER_PAGE = 'muse://local/poster-extractor'
const EXTRACT_TIMEOUT_MS = 12_000

async function readFrame(url: string): Promise<{
  width: number; height: number; durationMs: number; pngBase64: string
}> {
  const video = document.createElement('video')
  video.muted = true
  video.playsInline = true
  video.preload = 'auto'
  const waitFor = (event: 'loadeddata' | 'seeked'): Promise<void> => new Promise((resolve, reject) => {
    const cleanup = (): void => {
      video.removeEventListener(event, onReady)
      video.removeEventListener('error', onError)
    }
    const onReady = (): void => { cleanup(); resolve() }
    const onError = (): void => {
      cleanup()
      const detail = video.error ? `code=${video.error.code} ${video.error.message}` : 'unknown'
      reject(new Error(`Cannot decode video (${detail})`))
    }
    video.addEventListener(event, onReady)
    video.addEventListener('error', onError)
  })

  try {
    const loaded = waitFor('loadeddata')
    video.src = url
    await loaded
    const duration = Number.isFinite(video.duration) ? video.duration : 0
    const time = Math.min(0.4, Math.max(0, duration * 0.1))
    if (time > 0 && time !== video.currentTime) {
      const seeked = waitFor('seeked')
      video.currentTime = time
      await seeked
    }
    const width = video.videoWidth
    const height = video.videoHeight
    if (!width || !height) throw new Error('Missing video dimensions')
    const canvas = document.createElement('canvas')
    const scale = Math.min(1, 1440 / Math.max(width, height))
    canvas.width = Math.max(1, Math.round(width * scale))
    canvas.height = Math.max(1, Math.round(height * scale))
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Cannot create video poster canvas')
    context.drawImage(video, 0, 0, canvas.width, canvas.height)
    const pngBase64 = canvas.toDataURL('image/png').split(',')[1]
    if (!pngBase64) throw new Error('Cannot encode video poster')
    return { width, height, durationMs: Math.round(duration * 1000), pngBase64 }
  } finally {
    video.removeAttribute('src')
    video.load()
  }
}

export function createElectronVideoExtractor(
  toLocalUrl: (path: string) => string
): VideoMetadataExtractor & { dispose(): void } {
  let window: BrowserWindow | undefined
  let disposed = false
  let queue = Promise.resolve()
  let cancel: (() => void) | undefined

  const extract: VideoMetadataExtractor = (path) => {
    const result = queue.then(async () => {
      if (disposed) return createPlaceholderVideoMetadata()
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const browser = new BrowserWindow({
          show: false, width: 320, height: 240,
          webPreferences: {
            contextIsolation: true, nodeIntegration: false, sandbox: true,
            partition: VIDEO_POSTER_PARTITION, backgroundThrottling: false
          }
        })
        window = browser
        browser.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
        browser.webContents.on('will-navigate', (event) => event.preventDefault())
        const metadata = (async () => {
          await browser.loadURL(VIDEO_POSTER_PAGE)
          return browser.webContents.executeJavaScript(`(${readFrame.toString()})(${JSON.stringify(toLocalUrl(path))})`) as ReturnType<typeof readFrame>
        })()
        const timeout = new Promise<never>((_resolve, reject) => {
          cancel = () => reject(new Error('Video poster extractor disposed'))
          timer = setTimeout(() => reject(new Error('Video poster extraction timed out')), EXTRACT_TIMEOUT_MS)
        })
        const { pngBase64, ...dimensions } = await Promise.race([metadata, timeout])
        return { ...dimensions, posterPng: Buffer.from(pngBase64, 'base64') }
      } catch (error) {
        if (!disposed) logger.warn('Using a placeholder for video poster', serializeError(error))
        return createPlaceholderVideoMetadata()
      } finally {
        clearTimeout(timer)
        cancel = undefined
        if (window && !window.isDestroyed()) window.destroy()
        window = undefined
      }
    })
    queue = result.then(() => undefined, () => undefined)
    return result
  }

  return Object.assign(extract, {
    dispose(): void {
      disposed = true
      cancel?.()
      if (window && !window.isDestroyed()) window.destroy()
    }
  })
}
