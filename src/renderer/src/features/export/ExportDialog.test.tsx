// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ExportDialog from './ExportDialog'

const api = vi.hoisted(() => ({
  assets: { export: vi.fn() },
  desktop: { openFolderDialog: vi.fn(), openLastExportFolder: vi.fn() }
}))
vi.mock('../../api/client', () => ({ museApi: api }))

let container: HTMLDivElement
let root: Root
const destinationDir = 'D:/Muse exports'
const onClose = vi.fn()
const button = (name: string): HTMLButtonElement =>
  [...container.querySelectorAll('button')].find((element) => element.textContent === name)!
const select = (name: string): HTMLSelectElement =>
  [...container.querySelectorAll('label')].find((element) => element.firstChild?.textContent === name)!.querySelector('select')!
const change = (input: HTMLInputElement | HTMLSelectElement, value: string): void => {
  const prototype = input instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLSelectElement.prototype
  Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event(input instanceof HTMLInputElement ? 'input' : 'change', { bubbles: true }))
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  api.desktop.openFolderDialog.mockResolvedValue(destinationDir)
  api.desktop.openLastExportFolder.mockResolvedValue(undefined)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  act(() => root.render(<ExportDialog assetIds={['a', 'b']} onClose={onClose} />))
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

describe('ExportDialog', () => {
  it('selects the folder, submits conversion settings and opens the last successful directory', async () => {
    expect(container.textContent).toContain('已选 2 张图片')
    expect(button('开始导出').disabled).toBe(true)
    expect(container.querySelector('input[type="range"]')).toBeNull()
    await act(async () => button('选择目标文件夹').click())
    expect(api.desktop.openFolderDialog).toHaveBeenCalledOnce()
    expect(container.textContent).toContain(destinationDir)
    expect(button('开始导出').disabled).toBe(false)

    act(() => change(select('导出格式'), 'jpg'))
    expect(container.querySelector('input[type="range"]')).not.toBeNull()
    act(() => change(select('导出格式'), 'png'))
    expect(container.querySelector('input[type="range"]')).toBeNull()
    act(() => change(select('导出格式'), 'webp'))
    act(() => change(container.querySelector<HTMLInputElement>('input[type="range"]')!, '78'))
    act(() => change(select('长边上限'), '2048'))
    act(() => change(select('命名方式'), 'sequence'))
    act(() => change(container.querySelector<HTMLInputElement>('input[type="text"]')!, '参考图'))

    api.assets.export.mockResolvedValue({
      exportedCount: 1, failedCount: 1, destinationDir,
      files: [`${destinationDir}/参考图_001.webp`],
      failures: [{ assetId: 'b', filename: 'missing.png', message: '找不到素材' }]
    })
    await act(async () => button('开始导出').click())
    expect(api.assets.export).toHaveBeenCalledExactlyOnceWith({
      assetIds: ['a', 'b'], destinationDir, format: 'webp', quality: 78, maxLongEdge: 2048,
      naming: 'sequence', prefix: '参考图'
    })
    expect(container.querySelector('[role="status"]')?.textContent).toContain('成功 1 张，失败 1 张')
    expect(container.textContent).toContain('missing.png · 找不到素材')
    await act(async () => button('打开导出文件夹').click())
    expect(api.desktop.openLastExportFolder).toHaveBeenCalledExactlyOnceWith()
  })

  it('keeps export disabled when directory selection is canceled', async () => {
    api.desktop.openFolderDialog.mockResolvedValue(null)
    await act(async () => button('选择目标文件夹').click())
    expect(button('开始导出').disabled).toBe(true)
    expect(api.assets.export).not.toHaveBeenCalled()
  })
})
