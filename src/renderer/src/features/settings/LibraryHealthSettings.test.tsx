// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { LibraryHealthReport } from '@shared/types/domain'
import { LibraryHealthSettings } from './LibraryHealthSettings'

const desktop = vi.hoisted(() => ({
  inspectLibraryHealth: vi.fn(),
  cleanupOrphanThumbnails: vi.fn(),
  compactDatabase: vi.fn()
}))
vi.mock('../../api/client', () => ({ museApi: { desktop } }))

const report: LibraryHealthReport = {
  totalAssets: 8, missingOriginals: [{ assetId: 'missing', filename: 'missing.png' }], missingOriginalCount: 1,
  orphanThumbnailCount: 2, orphanThumbnailBytes: 2048, databaseBytes: 8192,
  reclaimableDbBytes: 4096, unanalyzedAiCount: 7, checkedAt: '2026-01-01T00:00:00.000Z'
}
let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  act(() => root.render(<LibraryHealthSettings />))
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

const button = (label: string): HTMLButtonElement =>
  [...container.querySelectorAll('button')].find((element) => element.textContent === label)!
const metrics = (): string[] => [...container.querySelectorAll('dd')].map((element) => element.textContent ?? '')

it('checks the library and refreshes all metrics after cleanup and VACUUM', async () => {
  desktop.inspectLibraryHealth.mockResolvedValueOnce(report)
    .mockResolvedValueOnce({ ...report, orphanThumbnailCount: 0, orphanThumbnailBytes: 0 })
    .mockResolvedValueOnce({ ...report, orphanThumbnailCount: 0, orphanThumbnailBytes: 0, databaseBytes: 4096, reclaimableDbBytes: 0 })
  desktop.cleanupOrphanThumbnails.mockResolvedValue({ removedCount: 2, freedBytes: 2048 })
  desktop.compactDatabase.mockResolvedValue({ beforeBytes: 8192, afterBytes: 4096, freedBytes: 4096 })

  expect(button('清理孤儿缩略图').disabled).toBe(true)
  await act(async () => button('检查素材库健康').click())
  expect(metrics()).toEqual(['1', '2 个 · 2.0 KB', '8.0 KB · 可回收 4.0 KB', '7'])
  expect(container.querySelector('details li')?.textContent).toBe('missing.png')
  expect(button('清理孤儿缩略图').disabled).toBe(false)

  await act(async () => button('清理孤儿缩略图').click())
  expect(desktop.cleanupOrphanThumbnails).toHaveBeenCalledOnce()
  expect(button('清理孤儿缩略图').disabled).toBe(true)
  expect(metrics()[1]).toBe('0 个 · 0 B')
  expect(container.querySelector('[role="status"]')?.textContent).toBe('已清理 2 个孤儿缩略图，释放 2.0 KB')

  await act(async () => button('压缩数据库 (VACUUM)').click())
  expect(desktop.compactDatabase).toHaveBeenCalledOnce()
  expect(desktop.inspectLibraryHealth).toHaveBeenCalledTimes(3)
  expect(metrics()[2]).toBe('4.0 KB · 可回收 0 B')
  expect(container.querySelector('[role="status"]')?.textContent).toContain('释放 4.0 KB')
})
