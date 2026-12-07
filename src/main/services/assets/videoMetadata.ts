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
