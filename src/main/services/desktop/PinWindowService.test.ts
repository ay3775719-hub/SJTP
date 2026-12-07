import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindowConstructorOptions } from 'electron'
import type { Asset } from '@shared/types/domain'
import { PinWindowService } from './PinWindowService'

const { FakeWindow, windows } = vi.hoisted(() => {
  class FakeWindow {
    readonly show = vi.fn()
    readonly focus = vi.fn()
    readonly restore = vi.fn()
    readonly isMinimized = vi.fn(() => false)
    readonly loadFile = vi.fn(async () => {})
    readonly loadURL = vi.fn(async () => {})
    readonly callbacks = new Map<string, () => void>()
    readonly webContents = {
      setWindowOpenHandler: vi.fn<(handler: () => { action: 'deny' }) => void>(),
      on: vi.fn<(event: string, handler: (event: { preventDefault(): void }) => void) => void>()
    }
    private destroyed = false

    constructor(readonly options: BrowserWindowConstructorOptions) { windows.push(this) }
    isDestroyed(): boolean { return this.destroyed }
    once(event: string, callback: () => void): void { this.callbacks.set(event, callback) }
    destroy(): void {
      this.destroyed = true
      this.callbacks.get('closed')?.()
    }
  }
  const windows: FakeWindow[] = []
  return { FakeWindow, windows }
})
vi.mock('electron', () => ({ BrowserWindow: FakeWindow }))
vi.mock('../../logger', () => ({ logger: { error: vi.fn() }, serializeError: (error: unknown) => error }))

const get = vi.fn<(id: string) => Asset | null>()

beforeEach(() => {
  windows.length = 0
  get.mockReset()
  get.mockImplementation((id) => ({ id, filename: `${id}.png`, width: 1900, height: 800 }) as Asset)
  vi.stubEnv('ELECTRON_RENDERER_URL', undefined)
})

afterEach(() => vi.unstubAllEnvs())

describe('PinWindowService', () => {
  it('opens an isolated local renderer, focuses the existing pin and closes all remaining pins', () => {
    const service = new PinWindowService({ get }, 'preload.cjs', 'index.html')
    service.open('reference')
    const first = windows[0]!
    expect(first.options).toMatchObject({
      width: 520, height: 260, minWidth: 180, minHeight: 180, frame: false, alwaysOnTop: true,
      resizable: true, backgroundColor: '#111317',
      webPreferences: { preload: 'preload.cjs', contextIsolation: true, nodeIntegration: false, sandbox: true }
    })
    expect(first.loadFile).toHaveBeenCalledWith('index.html', { query: { pinAssetId: 'reference' } })
    expect(first.webContents.setWindowOpenHandler.mock.calls[0]?.[0]()).toEqual({ action: 'deny' })
    const preventDefault = vi.fn()
    const eventHandlers = new Map(first.webContents.on.mock.calls)
    eventHandlers.get('will-navigate')?.({ preventDefault })
    eventHandlers.get('context-menu')?.({ preventDefault })
    expect(preventDefault).toHaveBeenCalledTimes(2)

    first.isMinimized.mockReturnValueOnce(true)
    service.open('reference')
    expect(windows).toHaveLength(1)
    expect(first.restore).toHaveBeenCalledOnce()
    expect(first.show).toHaveBeenCalledOnce()
    expect(first.focus).toHaveBeenCalledOnce()

    service.open('another')
    service.closeAll()
    expect(windows.every((window) => window.isDestroyed())).toBe(true)
    service.open('reference')
    expect(windows).toHaveLength(3)
  })

  it('passes the asset ID to the development entry and rejects missing assets', () => {
    vi.stubEnv('ELECTRON_RENDERER_URL', 'http://localhost:5173/?mode=dev')
    const service = new PinWindowService({ get }, 'preload.cjs', 'index.html')
    service.open('reference#1')
    expect(windows[0]?.loadURL).toHaveBeenCalledWith('http://localhost:5173/?mode=dev&pinAssetId=reference%231')

    get.mockReturnValueOnce(null)
    expect(() => service.open('missing')).toThrow('素材已不存在')
    expect(windows).toHaveLength(1)
  })
})
