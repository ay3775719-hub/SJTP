// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { museApi } from '../api/client'
import { WindowControls } from './WindowControls'

vi.mock('../api/client', () => ({
  museApi: { window: { minimize: vi.fn(), toggleMaximize: vi.fn(), close: vi.fn() } }
}))

const onParentDoubleClick = vi.fn()
let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  act(() => root.render(<div onDoubleClick={onParentDoubleClick}><WindowControls /></div>))
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

describe('WindowControls', () => {
  it('calls each window action without passing the React click event', () => {
    const minimizeButton = container.querySelector<HTMLButtonElement>('button[aria-label="最小化"]')!
    const maximizeButton = container.querySelector<HTMLButtonElement>('button[aria-label="最大化或还原"]')!
    const closeButton = container.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!

    act(() => {
      minimizeButton.click()
      maximizeButton.click()
      closeButton.click()
    })

    expect(vi.mocked(museApi.window.minimize).mock.calls).toEqual([[]])
    expect(vi.mocked(museApi.window.toggleMaximize).mock.calls).toEqual([[]])
    expect(vi.mocked(museApi.window.close).mock.calls).toEqual([[]])
  })

  it('stops double-clicks on the window buttons from reaching the parent', () => {
    const buttons = container.querySelectorAll('button')
    expect(buttons).toHaveLength(3)

    act(() => {
      for (const button of buttons) {
        button.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      }
    })

    expect(onParentDoubleClick).not.toHaveBeenCalled()
  })
})
