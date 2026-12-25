import { museApi } from '../../api/client'
import { showNotice } from '../../stores/useNoticeStore'

export async function copyAssets(ids: string[]): Promise<void> {
  try {
    const result = await museApi.desktop.copyAssets(ids)
    showNotice(`已复制 ${result.count} 张图片`, 'success')
  } catch (error) {
    showNotice('复制失败', 'error', error instanceof Error ? error.message : '请重试')
  }
}

export function dragToChat(ids: string[]): void {
  museApi.desktop.startAssetDrag(ids)
  showNotice('原生文件拖放已准备', 'success', '请从弹出的“拖到聊天”窗口按住并拖入聊天框')
}
