import { useRef, type KeyboardEvent } from 'react'
import { ArrowSquareOut, CaretLeft, CaretRight, Check, X } from '@phosphor-icons/react'
import type { HuntItem, HuntGroup } from '@shared/types/domain'
import { Sheet, SheetContent, SheetTitle, SheetDescription } from '../../components/ui/sheet'
import { ScrollArea } from '../../components/ui/scroll-area'
import { Badge } from '../../components/ui/badge'
import { useHuntStore } from './useHuntStore'
import { ItemState, Preview, duration, match, platforms, risks } from './huntPresentation'
import s from './hunt.module.css'

export function HuntReviewSheet({
  item,
  group,
  queueIds,
  currentIndex
}: {
  item: HuntItem
  group: HuntGroup
  queueIds: string[]
  currentIndex: number
}) {
  const { loading, review, rescueItems, rejectItems, openPost, error } = useHuntStore()
  const analysis = item.analysis
  const hasEvaluation = item.score != null || !!analysis
  const canRescue = item.state === 'review' || item.state === 'rejected'
  const processing = useRef(false)
  const sheet = useRef<HTMLElement>(null)
  const queued = currentIndex >= 0
  const move = (direction: number) => {
    const id = queueIds[currentIndex + direction]
    if (!id || loading || processing.current) return
    review(id, queueIds)
    sheet.current?.focus()
  }
  const apply = async (action: typeof rescueItems) => {
    if (loading || processing.current || !canRescue) return
    processing.current = true
    try {
      if (!(await action([item.id]))) return
      const state = useHuntStore.getState()
      if (state.reviewItemId !== item.id) return
      const next =
        queued &&
        queueIds.slice(currentIndex + 1).find((id) => {
          const current = state.activeDetail?.items.find((row) => row.id === id)
          return current?.state === 'review' || current?.state === 'rejected'
        })
      if (next) {
        review(next, queueIds)
        sheet.current?.focus()
      } else review(null)
    } finally {
      processing.current = false
    }
  }
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (
      !queued ||
      event.defaultPrevented ||
      event.altKey ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.nativeEvent.isComposing
    )
      return
    const target = event.target as HTMLElement
    if (
      target.closest('input,textarea,select,[contenteditable="true"]') ||
      !event.currentTarget.contains(document.activeElement)
    )
      return
    if (event.key === 'Enter' && target.closest('button')) return
    if (!['ArrowLeft', 'ArrowRight', 'Enter', 'Backspace', 'Delete'].includes(event.key)) return
    event.preventDefault()
    event.stopPropagation()
    if (event.repeat || loading) return
    if (event.key === 'ArrowLeft') move(-1)
    else if (event.key === 'ArrowRight') move(1)
    else if (event.key === 'Enter' && canRescue) void apply(rescueItems)
    else if (item.state === 'review' && (event.key === 'Delete' || event.key === 'Backspace')) void apply(rejectItems)
    else if (currentIndex + 1 < queueIds.length) move(1)
    else review(null)
  }
  const encoded = encodeURIComponent(item.id)
  const original =
    item.assetId && (!item.cacheKey || (!!item.expiresAt && Date.parse(item.expiresAt) <= Date.now()))
      ? encodeURIComponent(item.assetId)
      : null
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) review(null)
      }}
    >
      <SheetContent
        tabIndex={-1}
        onKeyDown={onKeyDown}
        onOpenAutoFocus={(e) => {
          if (queued) {
            e.preventDefault()
            sheet.current?.focus()
          }
        }}
      >
        <header tabIndex={-1} ref={sheet} className={s.dialogHeader + ' ' + s.reviewFocus}>
          <SheetTitle className={s.reviewHeading}>
            审核{item.mediaType === 'video' ? '视频' : '图片'}
            {queued && (
              <span aria-live="polite">
                {currentIndex + 1} / {queueIds.length}
              </span>
            )}
          </SheetTitle>
          <SheetDescription className={s.truncate}>
            {platforms[group.provider]} · {group.title || '未命名作品'}
          </SheetDescription>
        </header>
        {queued && (
          <div className={s.reviewNav}>
            <button className={s.button} disabled={loading || currentIndex === 0} onClick={() => move(-1)}>
              <CaretLeft size={14} />
              上一张
            </button>
            <span>← / → 切换</span>
            <button className={s.button} disabled={loading || currentIndex === queueIds.length - 1} onClick={() => move(1)}>
              下一张
              <CaretRight size={14} />
            </button>
          </div>
        )}
        <ScrollArea key={item.id}>
          <div className={s.body}>
            {item.mediaType === 'video' && item.state !== 'cache_missing' ? (
              <video
                className={s.reviewVideo}
                controls
                playsInline
                preload="metadata"
                aria-label="审核视频播放器"
                poster={original ? 'muse://local/thumbnail/' + original : 'muse://local/hunt-preview/' + encoded}
                src={original ? 'muse://local/preview/' + original : 'muse://local/hunt-media/' + encoded}
              />
            ) : original && item.mediaType === 'image' ? (
              <span className={s.largePreview}>
                <img src={'muse://local/preview/' + original} alt="已入库图片" />
              </span>
            ) : (
              <Preview item={item} large />
            )}
            <div className={s.between}>
              <div className={s.row}>
                <ItemState item={item} />
                {item.width && item.height ? item.width + ' × ' + item.height : '尺寸未知'}
                {item.mediaType === 'video' && ' · ' + duration(item.durationMs)}
              </div>
              <button className={s.ghost} title={group.pageUrl} onClick={() => void openPost(group.pageUrl)}>
                <ArrowSquareOut size={16} />
                打开原帖
              </button>
            </div>
            {item.state === 'cache_missing' && <p className={s.alert}>暂存缓存已清理，请打开原帖重新采集。</p>}
            {item.errorMessage && <p className={s.error}>{item.errorMessage}</p>}
            {hasEvaluation ? (
              <div className={s.section}>
                <div className={s.between}>
                  <h3>AI 匹配理由</h3>
                  <Badge>{match(item)}</Badge>
                </div>
                {item.reason ? (
                  <ul className={s.reasons}>
                    {item.reason
                      .split(/[，；;\n]+/)
                      .filter(Boolean)
                      .map((reason, i) => (
                        <li key={i}>{reason}</li>
                      ))}
                  </ul>
                ) : (
                  <p className={s.muted}>暂无匹配理由</p>
                )}
                <div className={s.row}>
                  <span className={s.muted}>风险标记</span>
                  {risks(item).length
                    ? risks(item).map((label) => (
                        <Badge key={label} variant="warning">
                          {label}
                        </Badge>
                      ))
                    : item.flags
                      ? '未发现风险'
                      : '尚未评估'}
                </div>
              </div>
            ) : item.reason && <p className={s.muted}>{item.reason}</p>}
            {analysis && (
              <div className={s.section}>
                <h3>AI 描述</h3>
                <p className={s.muted}>{analysis.description}</p>
                <dl className={s.attributes}>
                  <dt>主体</dt>
                  <dd>{analysis.primaryObject.value}</dd>
                  <dt>场景</dt>
                  <dd>{analysis.primaryScene.value}</dd>
                  <dt>风格</dt>
                  <dd>{analysis.primaryStyle.value}</dd>
                </dl>
              </div>
            )}
          </div>
        </ScrollArea>
        {error && (
          <p role="alert" className={s.error}>
            {error}
          </p>
        )}
        {canRescue && (
          <footer className={s.footer}>
            {queued && <span className={s.shortcut}>Enter 入库{item.state === 'review' ? ' · Delete 淘汰' : ''}</span>}
            {item.state === 'review' && (
              <button className={s.button} disabled={loading} onClick={() => void apply(rejectItems)}>
                <X />
                标记淘汰
              </button>
            )}
            <button className={s.primary} disabled={loading} onClick={() => void apply(rescueItems)}>
              <Check />
              {item.state === 'review' ? '立即入库' : '捞回入库'}
            </button>
          </footer>
        )}
      </SheetContent>
    </Sheet>
  )
}
