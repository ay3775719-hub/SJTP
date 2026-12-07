import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { formatMediaTime } from '@shared/formatMediaTime'
import type { Asset } from '@shared/types/domain'
import type { SaveCapturedFrameInput } from '@shared/types/ipc'
import type { AssetRepository } from '../../database/repositories/AssetRepository'
import { MuseError } from '../../errors'
import type { AssetImporter } from './AssetImporter'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export async function saveCapturedFrame(
  { sourceAssetId, pngBase64, timestampMs }: SaveCapturedFrameInput,
  assets: Pick<AssetRepository, 'get' | 'isTrashed'>,
  importer: Pick<AssetImporter, 'import'>,
  cacheRoot: string
): Promise<Asset> {
  const source = assets.get(sourceAssetId)
  if (source?.mediaType !== 'video' || assets.isTrashed(sourceAssetId)) {
    throw new MuseError('SOURCE_VIDEO_NOT_FOUND', '找不到源视频素材')
  }
  const png = Buffer.from(pngBase64, 'base64')
  if (!png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE) || png.toString('base64') !== pngBase64) {
    throw new MuseError('INVALID_CAPTURED_FRAME', '截帧数据必须是有效的 PNG')
  }

  const time = formatMediaTime(timestampMs)
  const [minutes, seconds] = time.split(':')
  const stem = basename(source.filename, extname(source.filename))
  const filename = `${stem}_frame_${minutes!.padStart(2, '0')}m${seconds}s.png`
  const directory = await mkdtemp(join(cacheRoot, 'captured-frame-'))
  const input = join(directory, 'frame.png')
  try {
    await writeFile(input, png, { flag: 'wx' })
    const [folderId, ...additionalFolderIds] = source.folderIds
    const { imported } = await importer.import([input], 'local', folderId, {
      filenames: new Map([[input, filename]]),
      additionalFolderIds,
      notes: `截取自 ${source.filename} @ ${time}`,
      beforeCommit: () => {
        if (!assets.get(sourceAssetId) || assets.isTrashed(sourceAssetId)) {
          throw new MuseError('SOURCE_VIDEO_NOT_FOUND', '找不到源视频素材')
        }
      }
    })
    const created = imported[0]
    if (!created) throw new MuseError('CAPTURE_IMPORT_FAILED', '无法将截帧保存到素材库')
    return created
  } finally {
    await unlink(input).catch(() => undefined)
    await rmdir(directory).catch(() => undefined)
  }
}
