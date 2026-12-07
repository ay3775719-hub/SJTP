import { FlipHorizontal, PushPin, X } from '@phosphor-icons/react'
import { useEffect, useState } from 'react'
import type { Asset } from '@shared/types/domain'
import { museApi } from '../../api/client'
import './pinWindow.css'

export default function PinWindow({ assetId }: { assetId: string }): React.JSX.Element {
  const [asset, setAsset] = useState<Asset | null>(null)
  const [error, setError] = useState('')
  const [alwaysOnTop, setAlwaysOnTop] = useState(true)
  const [opacity, setOpacity] = useState(100)
  const [mirrored, setMirrored] = useState(false)

  useEffect(() => {
    let active = true
    void museApi.assets.get(assetId).then((image) => {
      if (!active) return
      if (image) setAsset(image)
      else setError('找不到参考图片')
    }).catch(() => { if (active) setError('无法加载参考图片') })

    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') museApi.window.close()
    }
    window.addEventListener('keydown', closeOnEscape)
    return () => {
      active = false
      window.removeEventListener('keydown', closeOnEscape)
    }
  }, [assetId])

  const togglePinned = async (): Promise<void> => {
    try {
      await museApi.window.setAlwaysOnTop(!alwaysOnTop)
      setAlwaysOnTop(!alwaysOnTop)
    } catch { setError('无法更改置顶状态') }
  }

  const changeOpacity = (value: number): void => {
    setOpacity(value)
    void museApi.window.setOpacity(value / 100).catch(() => setError('无法更改透明度'))
  }

  return <main className="pin-window">
    {asset && <img src={asset.mediaType === 'video' ? asset.thumbnailUrl : asset.previewUrl} alt={asset.filename} draggable={false}
      className={mirrored ? 'mirrored' : undefined} onError={() => setError('无法加载参考图片')} />}
    {error && <span role="status">{error}</span>}
    <div className="pin-hud no-drag" role="group" aria-label="参考小窗操作">
      <button type="button" title="窗口置顶" aria-label="窗口置顶" aria-pressed={alwaysOnTop}
        onClick={() => void togglePinned()}><PushPin size={15} weight={alwaysOnTop ? 'fill' : 'regular'} /></button>
      <input type="range" min={25} max={100} value={opacity} aria-label="窗口透明度" aria-valuetext={`${opacity}%`}
        title={`透明度 ${opacity}%`} onChange={(event) => changeOpacity(event.currentTarget.valueAsNumber)} />
      <button type="button" title="水平镜像" aria-label="水平镜像" aria-pressed={mirrored}
        onClick={() => setMirrored((value) => !value)}><FlipHorizontal size={15} /></button>
      <button type="button" title="关闭参考小窗 (Esc)" aria-label="关闭参考小窗"
        onClick={() => museApi.window.close()}><X size={16} /></button>
    </div>
  </main>
}
