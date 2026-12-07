import { museApi } from '../../api/client'
import { showNotice } from '../../stores/useNoticeStore'

export async function pinAsset(assetId: string): Promise<void> {
  try { await museApi.desktop.pinAsset(assetId) }
  catch (error) { showNotice('打开置顶参考小窗失败', 'error', error instanceof Error ? error.message : String(error)) }
}
