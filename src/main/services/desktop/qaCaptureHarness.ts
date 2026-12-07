import { app, type BrowserWindow } from 'electron'
import { writeFileSync } from 'node:fs'
import type { DesktopAction } from '@shared/types/domain'

export function attachQaCaptureHarness(window: BrowserWindow, sendDesktopAction: (action: DesktopAction) => void): void {
  window.webContents.once('did-finish-load', () => {
    const capturePath = process.env.MUSE_CAPTURE_PATH
    if (capturePath) setTimeout(async () => {
      const previewImportPath = process.env.MUSE_QA_PREVIEW_IMPORT_PATH
      if (previewImportPath) {
        const importPaths = [previewImportPath, process.env.MUSE_QA_PREVIEW_IMPORT_PATH_2].filter((value): value is string => Boolean(value))
        await window.webContents.executeJavaScript(`window.muse.assets.importPaths(${JSON.stringify(importPaths)})`)
        await new Promise((resolve) => setTimeout(resolve, 1400))
        await window.webContents.executeJavaScript(`(() => { const card = document.querySelector('.asset-card'); card?.dispatchEvent(new MouseEvent('click', { bubbles: true })); card?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); })()`)
        await new Promise((resolve) => setTimeout(resolve, 900))
        if (process.env.MUSE_QA_VIEWER_ACTION === 'zoom-pan') {
          await window.webContents.executeJavaScript(`(() => {
            const stage = document.querySelector('.preview-image-stage');
            if (!stage) return;
            const rect = stage.getBoundingClientRect();
            stage.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: rect.right - 100, clientY: rect.bottom - 80, deltaY: -650 }));
            stage.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 7, button: 0, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 }));
            window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 7, clientX: rect.left + rect.width / 2 - 150, clientY: rect.top + rect.height / 2 - 90 }));
            window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 7, clientX: rect.left + rect.width / 2 - 150, clientY: rect.top + rect.height / 2 - 90 }));
          })()`)
          await new Promise((resolve) => setTimeout(resolve, 400))
        }
        if (process.env.MUSE_QA_VIEWER_ACTION === 'double-click') {
          await window.webContents.executeJavaScript(`document.querySelector('.preview-image-stage')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 768, clientY: 512 }))`)
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
        if (process.env.MUSE_QA_VIEWER_ACTION === 'double-click-twice') {
          await window.webContents.executeJavaScript(`(() => { const stage = document.querySelector('.preview-image-stage'); stage?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 768, clientY: 512 })); stage?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 768, clientY: 512 })); })()`)
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
        if (process.env.MUSE_QA_VIEWER_ACTION === 'zoom-switch') {
          await window.webContents.executeJavaScript(`document.querySelector('.preview-arrow.left')?.click()`)
          await new Promise((resolve) => setTimeout(resolve, 500))
        }
        if (process.env.MUSE_QA_VIEWER_ACTION === 'resize-fit') {
          window.setSize(1200, 800)
          await new Promise((resolve) => setTimeout(resolve, 500))
        }
        if (process.env.MUSE_QA_VIEWER_ACTION === 'escape') {
          await window.webContents.executeJavaScript(`window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }))`)
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
        if (process.env.MUSE_QA_VIEWER_ACTION === 'actual-key') {
          await window.webContents.executeJavaScript(`window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: '1', ctrlKey: true }))`)
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
        if (process.env.MUSE_QA_VIEWER_ACTION === 'fit-key') {
          await window.webContents.executeJavaScript(`window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: '0', ctrlKey: true }))`)
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
      }
      if (process.env.MUSE_QA_OPEN_SMART_COLLECTION === 'true') {
        await window.webContents.executeJavaScript(`document.querySelector('[aria-label="创建智能集合"]')?.click()`)
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
      if (process.env.MUSE_QA_CREATE_SMART_COLLECTION === 'true') {
        await window.webContents.executeJavaScript(`(() => { document.querySelector('[aria-label="创建智能集合"]')?.click(); setTimeout(() => { const name = document.querySelector('.smart-field-label input'); if (name) { const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; setter.call(name, 'PNG 图片'); name.dispatchEvent(new Event('input', { bubbles: true })); } setTimeout(() => document.querySelector('.smart-modal footer .primary')?.click(), 350); }, 250); })()`)
        await new Promise((resolve) => setTimeout(resolve, 1200))
      }
      if (process.env.MUSE_QA_SELECT_FIRST === 'true') {
        await window.webContents.executeJavaScript(`document.querySelector('.asset-card')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))`)
        await new Promise((resolve) => setTimeout(resolve, 450))
      }
      if (process.env.MUSE_QA_FIND_SIMILAR) {
        sendDesktopAction({ type: 'find-similar', assetId: process.env.MUSE_QA_FIND_SIMILAR })
        await new Promise((resolve) => setTimeout(resolve, Number(process.env.MUSE_QA_FIND_SIMILAR_WAIT_MS ?? 2_000)))
      }
      if (process.env.MUSE_QA_OPEN_DUPLICATES === 'true') {
        sendDesktopAction({ type: 'open-duplicates' })
        await new Promise((resolve) => setTimeout(resolve, Number(process.env.MUSE_QA_DUPLICATES_WAIT_MS ?? 4_000)))
      }
      if (process.env.MUSE_QA_OPEN_AI_SETTINGS === 'true') {
        await window.webContents.executeJavaScript(`document.querySelector('.sidebar-settings')?.click()`)
        await new Promise((resolve) => setTimeout(resolve, 3800))
      }
      if (process.env.MUSE_QA_OPEN_SUGGESTIONS === 'true') {
        await window.webContents.executeJavaScript(`document.querySelector('[aria-label="整理建议入口"] button')?.click()`)
        await new Promise((resolve) => setTimeout(resolve, 900))
      }
      if (process.env.MUSE_QA_IMPORT_PATH) {
        await window.webContents.executeJavaScript(`(async () => { window.__MUSE_QA_IMPORT_RESULT__ = await window.muse.assets.importPaths([${JSON.stringify(process.env.MUSE_QA_IMPORT_PATH)}]); return window.__MUSE_QA_IMPORT_RESULT__; })()`)
        await new Promise((resolve) => setTimeout(resolve, Number(process.env.MUSE_QA_IMPORT_WAIT_MS ?? 8_000)))
      }
      if (process.env.MUSE_QA_OPEN_TRASH === 'true') {
        if (process.env.MUSE_QA_TRASH_IMPORTED === 'true') {
          await window.webContents.executeJavaScript(`(async () => { const ids = (window.__MUSE_QA_IMPORT_RESULT__?.imported ?? []).map((asset) => asset.id); if (ids.length) await window.muse.assets.remove(ids); })()`)
          await new Promise((resolve) => setTimeout(resolve, 500))
        }
        await window.webContents.executeJavaScript(`[...document.querySelectorAll('button')].find((button) => button.textContent?.includes('回收站'))?.click()`)
        await new Promise((resolve) => setTimeout(resolve, 700))
        if (process.env.MUSE_QA_SHOW_EMPTY_TRASH_CONFIRM === 'true') {
          await window.webContents.executeJavaScript(`[...document.querySelectorAll('button')].find((button) => button.textContent?.includes('清空回收站'))?.click()`)
          await new Promise((resolve) => setTimeout(resolve, 350))
        }
      }
      if (process.env.MUSE_QA_OPEN_AGENT === 'true') {
        await window.webContents.executeJavaScript(`document.querySelector('.sidebar-agent')?.click()`)
        await new Promise((resolve) => setTimeout(resolve, Number(process.env.MUSE_QA_AGENT_WAIT_MS ?? 1_200)))
        if (process.env.MUSE_QA_AGENT_PROMPT) {
          await window.webContents.executeJavaScript(`(() => {
            const input = document.querySelector('.muse-agent-panel textarea');
            if (!input) return;
            const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
            setter.call(input, ${JSON.stringify(process.env.MUSE_QA_AGENT_PROMPT)});
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }));
          })()`)
          await new Promise((resolve) => setTimeout(resolve, Number(process.env.MUSE_QA_AGENT_PROMPT_WAIT_MS ?? 20_000)))
        }
      }
      if (process.env.MUSE_QA_NATURAL_SEARCH) {
        const searchQuery = process.env.MUSE_QA_NATURAL_SEARCH
        await window.webContents.executeJavaScript(`(() => {
          const input = document.querySelector('#asset-search');
          if (!input) return;
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          setter.call(input, ${JSON.stringify(searchQuery)});
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }));
        })()`)
        await new Promise((resolve) => setTimeout(resolve, Number(process.env.MUSE_QA_NATURAL_SEARCH_WAIT_MS ?? 18_000)))
      }
      const diagnostics = await window.webContents.executeJavaScript(`JSON.stringify((() => { const overlay = document.querySelector('.preview-overlay'); const stage = document.querySelector('.preview-image-stage'); const image = document.querySelector('.preview-image-transform img'); const galleryTitle = document.querySelector('.gallery-title'); return { url: location.href, title: document.title, muse: Boolean(window.muse), qaImport: window.__MUSE_QA_IMPORT_RESULT__ ?? null, filename: document.querySelector('.preview-top > span')?.textContent, gallery: galleryTitle ? { text: galleryTitle.textContent, renderedCards: document.querySelectorAll('.asset-card').length, emptyState: document.querySelector('.empty-library')?.textContent } : null, bodyScroll: { width: document.body.scrollWidth, clientWidth: document.body.clientWidth, height: document.body.scrollHeight, clientHeight: document.body.clientHeight }, overlay: overlay ? { rect: overlay.getBoundingClientRect().toJSON(), display: getComputedStyle(overlay).display, position: getComputedStyle(overlay).position, zIndex: getComputedStyle(overlay).zIndex, background: getComputedStyle(overlay).backgroundColor } : null, viewer: stage ? { mode: stage.dataset.zoomMode, zoom: stage.dataset.zoom, overflow: getComputedStyle(stage).overflow, scrollWidth: stage.scrollWidth, clientWidth: stage.clientWidth, scrollHeight: stage.scrollHeight, clientHeight: stage.clientHeight, imageTransform: image?.style.transform, panTransform: document.querySelector('.preview-image-transform')?.style.transform } : null } })())`)
      writeFileSync(`${capturePath}.json`, diagnostics, 'utf8')
      await window.webContents.executeJavaScript(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
      const image = await window.webContents.capturePage()
      writeFileSync(capturePath, image.toPNG())
      app.quit()
    }, 1500)
  })
}
