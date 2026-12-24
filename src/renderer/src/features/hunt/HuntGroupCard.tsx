import { useState } from 'react'
import { ArrowSquareOut, CaretRight, FilmStrip, ImageSquare } from '@phosphor-icons/react'
import type { HuntGroup, HuntItem } from '@shared/types/domain'
import { Badge } from '../../components/ui/badge'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../components/ui/collapsible'
import { useHuntStore } from './useHuntStore'
import { ItemState, Preview, match, platforms, risks } from './huntPresentation'
import s from './hunt.module.css'

const states = {
  discovered: '已发现',
  fetching: '抓取中',
  staged: '已暂存',
  evaluating: '识别中',
  imported: '已入库',
  review: '待审核',
  rejected: '已淘汰',
  paused: '已暂停',
  failed: '抓取失败'
}
export function HuntGroupCard({ group, items, folder }: { group: HuntGroup; items: HuntItem[]; folder?: string }) {
  const [open, setOpen] = useState(false)
  const { approveGroup, openPost, loading, review } = useHuntStore()
  const number = '第 ' + String(group.ordinal + 1).padStart(2, '0') + ' 组'
  const count = (state: string) => items.filter((i) => i.state === state).length
  const coverage = { complete: '完整', partial: '部分', unknown: '已获取' }[group.coverage]
  return (
    <Collapsible open={open} onOpenChange={setOpen} className={s.group}>
      <div className={s.groupHeader}>
        <CollapsibleTrigger asChild>
          <button className={s.groupToggle} aria-label={(open ? '收起' : '展开') + number}>
            <CaretRight size={15} weight="bold" className={s.caret} />
            <span className={s.stack}>
              <span className={s.row}>
                <span className={s.muted}>{number}</span>
                <strong className={s.truncate} title={group.title}>
                  {group.title || group.author || '未命名作品'}
                </strong>
                <Badge variant="outline">{platforms[group.provider]}</Badge>
                {group.mediaKind === 'image' ? (
                  <Badge variant="secondary">
                    <ImageSquare />
                    图片
                  </Badge>
                ) : (
                  <Badge variant="video">
                    <FilmStrip size={13} />
                    {group.mediaKind === 'video' ? '视频' : '混合媒体'}
                  </Badge>
                )}
              </span>
              <span className={s.meta}>
                {coverage} {items.length}
                {group.expectedCount ? '/' + group.expectedCount : ''}
                {folder && (
                  <span className={s.groupFolder} title={folder}>
                    归入 {folder}
                  </span>
                )}
                {items.length ? (
                  <>
                    <span>已入库 {count('imported')}</span>
                    <span>待审核 {count('review')}</span>
                    <span>淘汰 {count('rejected')}</span>
                  </>
                ) : (
                  <span>{states[group.state]}</span>
                )}
              </span>
            </span>
          </button>
        </CollapsibleTrigger>
        <div className={s.row}>
          {count('review') + count('rejected') > 0 && (
            <button
              className={s.button}
              disabled={loading}
              onClick={() => void approveGroup(group.id)}
              title="将本组待审核和已淘汰的条目一起入库"
            >
              整组入库
            </button>
          )}
          <button className={s.ghost} onClick={() => void openPost(group.pageUrl)}>
            <ArrowSquareOut size={15} />
            打开原帖
          </button>
        </div>
      </div>
      <CollapsibleContent className={s.groupContent}>
        {group.errorMessage && <p className={s.error}>{group.errorMessage}</p>}
        {group.coverReason && <p className={s.muted}>封面判断 · {group.coverReason}</p>}
        {!items.length ? (
          <p className={s.muted}>暂无媒体条目</p>
        ) : (
          <div className={s.grid}>
            {items.map((item, index) => (
              <button key={item.id} data-hunt-item={item.id} className={s.tile} onClick={() => review(item.id)}>
                <Preview item={item} />
                <span className={s.corner}>
                  <ItemState item={item} />
                </span>
                <span className={s.caption}>
                  <span>#{String(index + 1).padStart(2, '0')}</span>
                  {match(item)}
                </span>
                {!!risks(item).length && <span className={s.risk}>{risks(item).join(' · ')}</span>}
              </button>
            ))}
          </div>
        )}
      </CollapsibleContent>
    </Collapsible>
  )
}
