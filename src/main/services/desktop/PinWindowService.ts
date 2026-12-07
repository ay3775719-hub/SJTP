import { BrowserWindow } from 'electron'
import type { AssetRepository } from '../../database/repositories/AssetRepository'
import { MuseError } from '../../errors'
import { logger, serializeError } from '../../logger'

export class PinWindowService {
  private readonly windows = new Map<string, BrowserWindow>()

  constructor(
    private readonly assets: Pick<AssetRepository, 'get'>,
    private readonly preload: string,
    private readonly rendererHtmlPath: string
  ) {}

  open(assetId: string): void {
    const existing = this.windows.get(assetId)
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore()
      existing.show()
      existing.focus()
      return
    }
    const asset = this.assets.get(assetId)
    if (!asset) throw new MuseError('ASSET_NOT_FOUND', '素材已不存在')
    const ratio = asset.width > 0 && asset.height > 0 ? asset.width / asset.height : 1
    const window = new BrowserWindow({
      width: Math.round(Math.max(260, 520 * Math.min(1, ratio))),
      height: Math.round(Math.max(260, 520 * Math.min(1, 1 / ratio))),
      minWidth: 180,
      minHeight: 180,
      title: asset.filename,
      show: false,
      frame: false,
      alwaysOnTop: true,
      resizable: true,
      backgroundColor: '#111317',
      webPreferences: {
        preload: this.preload,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    })
    this.windows.set(assetId, window)
    window.once('ready-to-show', () => window.show())
    window.once('closed', () => this.windows.delete(assetId))
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', (event) => event.preventDefault())
    window.webContents.on('context-menu', (event) => event.preventDefault())
    const devUrl = process.env.ELECTRON_RENDERER_URL
    const url = devUrl ? new URL(devUrl) : null
    url?.searchParams.set('pinAssetId', assetId)
    const load = url ? window.loadURL(url.toString()) : window.loadFile(this.rendererHtmlPath, { query: { pinAssetId: assetId } })
    void load.catch((error) => {
      if (window.isDestroyed()) return
      logger.error('Pin window failed to load', serializeError(error))
      window.destroy()
    })
  }

  closeAll(): void {
    for (const window of this.windows.values()) {
      if (!window.isDestroyed()) window.destroy()
    }
    this.windows.clear()
  }
}
