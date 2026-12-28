import { useEffect, useId, useRef, useState } from 'react'
import { CaretRight, Check, FilmStrip, ImageSquare } from '@phosphor-icons/react'
import type { FolderTreeRow } from '../sidebar/folderTree'
import { showNotice } from '../../stores/useNoticeStore'
import { HuntGroupActions } from './HuntGroupActions'
import type { HuntGroup, HuntItem, HuntTask } from '@shared/types/domain'
import { Badge } from '../../components/ui/badge'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../components/ui/collapsible'
import { useHuntStore } from './useHuntStore'
import { ItemState, Preview, itemStates, match, platforms, risks } from './huntPresentation'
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
interface Props {
  task: HuntTask
  group: HuntGroup
  items: HuntItem[]
  folders: FolderTreeRow[]
  activeAssetSet: ReadonlySet<string>
}

const rescuable = (item: HuntItem) => item.state === 'review' || item.state === 'rejected'

function filteredHint(group: HuntGroup, items: HuntItem[]) {
  if (group.state !== 'rejected' || items.length) return null
  if (group.errorMessage === '该作品仅含视频，已按仅图片过滤') return '已跳过 · 仅含视频'
  if (group.errorMessage === '该作品仅含图片，已按仅视频过滤') return '已跳过 · 仅含图片'
  return null
}

export function HuntGroupCard({ task, group, items, folders, activeAssetSet }: Props) {
  const [open, setOpen] = useState(false)
  const metaId = useId()
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const anchor = useRef<string | null>(null)
  const { rescueItems, loading, review } = useHuntStore()
  const override = task.checkpoint?.groupFolders?.[group.id]
  const folder = override && folders.find((row) => row.folder.id === override)?.pathLabel
  const activeImportedCount = items.filter((i) => i.state === 'imported' && i.assetId && activeAssetSet.has(i.assetId)).length
  const first = items[0]
  const commonState = first && items.length >= 2 && ['rejected', 'review', 'imported'].includes(first.state)
    && items.every((i) => i.state === first.state) ? first.state : null
  const riskLabels = items.map((item) => risks(item).join(' · '))
  const commonRisk = items.length >= 2 && riskLabels.every((label) => label === riskLabels[0]) ? riskLabels[0] : ''
  const eligible = items.filter(rescuable)
  const selected = eligible.filter((item) => selectedIds.has(item.id))
  useEffect(() => {
    if (selected.length !== selectedIds.size) setSelectedIds(new Set(selected.map((item) => item.id)))
    if (!eligible.some((item) => item.id === anchor.current)) anchor.current = null
  }, [eligible, selected, selectedIds.size])

  function selectAll() {
    anchor.current = null
    setOpen(true)
    setSelectedIds(new Set(eligible.map((item) => item.id)))
  }
  function clearSelection() {
    anchor.current = null
    setSelectedIds(new Set())
  }
  function toggle(id: string, shift: boolean) {
    const start = shift ? eligible.findIndex((item) => item.id === anchor.current) : -1
    const end = eligible.findIndex((item) => item.id === id)
    const range = start < 0 ? [id] : eligible.slice(Math.min(start, end), Math.max(start, end) + 1).map((item) => item.id)
    anchor.current = id
    setSelectedIds((previous) => {
      const next = new Set(previous)
      for (const key of range) {
        if (previous.has(id)) next.delete(key)
        else next.add(key)
      }
      return next
    })
  }
  async function save(ids: string[], batch = false) {
    if (!(await rescueItems(ids))) return
    const detail = useHuntStore.getState().activeDetail
    const blocked = detail?.items.filter((item) => ids.includes(item.id) && item.state === 'review' && item.errorMessage) ?? []
    if (blocked.length) {
      showNotice('有 ' + blocked.length + ' 项仍待审核', 'error', blocked[0]!.errorMessage!)
      return
    }
    if (batch) clearSelection()
    showNotice('已入库 ' + ids.length + ' 项素材', 'success')
  }
  const number = '第 ' + String(group.ordinal + 1).padStart(2, '0') + ' 组'
  const count = (state: string) => items.filter((i) => i.state === state).length
  const title = group.title || group.author || '未命名作品'
  const hint = filteredHint(group, items)
  const actions = (
    <HuntGroupActions number={number} task={task} group={group} folders={folders}
      activeImportedCount={activeImportedCount} eligibleCount={eligible.length}
      reviewCount={count('review')} filtered={!!hint} onSelectAll={selectAll} />
  )
  if (hint) return (
    <div className={s.filteredGroup}>
      <span>{number}</span>
      <span className={s.truncate} title={title}>{title}</span>
      <Badge variant="outline">{platforms[group.provider]}</Badge>
      <span>{hint}</span>
      <div className={s.row + ' ' + s.groupActions} role="group" aria-label={number + '操作'}>
        {actions}
      </div>
    </div>
  )
  const coverage = { complete: '完整', partial: '部分', unknown: '已获取' }[group.coverage]
  return (
    <Collapsible open={open} onOpenChange={setOpen} className={s.group}>
      <div className={s.groupHeader}>
        <CollapsibleTrigger asChild>
          <button className={s.groupToggle} aria-describedby={metaId} aria-label={(open ? '收起' : '展开') + number}>
            <CaretRight size={15} weight="bold" className={s.caret} />
            <span className={s.stack}>
              <span className={s.row}>
                <span className={s.muted}>{number}</span>
                <strong className={s.truncate} title={title}>
                  {title}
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
              <span id={metaId} className={s.meta}>
                {coverage} {items.length}
                {group.expectedCount ? '/' + group.expectedCount : ''}
                {override !== undefined && (
                  <span className={s.groupFolder} title={folder || undefined}>
                    {folder ? '归入 ' + folder : '本组不归入'}
                  </span>
                )}
                {commonState ? (
                  <span>全部{itemStates[commonState]}</span>
                ) : items.length ? (
                  <>
                    {count('imported') > 0 && <span>已入库 {count('imported')}</span>}
                    {count('review') > 0 && <span>待审核 {count('review')}</span>}
                    {count('rejected') > 0 && <span>淘汰 {count('rejected')}</span>}
                  </>
                ) : (
                  <span>{states[group.state]}</span>
                )}
                {commonRisk && <span className={s.groupRisk}>· {commonRisk}</span>}
              </span>
            </span>
          </button>
        </CollapsibleTrigger>
        <div className={s.row + ' ' + s.groupActions} role="group" aria-label={number + '操作'}>
          {selected.length > 0 ? (
            <>
              <button type="button" className={s.primary} disabled={loading}
                onClick={() => void save(selected.map((item) => item.id), true)}>
                入库已选（{selected.length}）
              </button>
              <button type="button" className={s.ghost} disabled={loading} onClick={clearSelection}>取消</button>
            </>
          ) : actions}
        </div>
      </div>
      <CollapsibleContent className={s.groupContent}>
        {group.errorMessage && <p className={s.error}>{group.errorMessage}</p>}
        {group.coverReason && <p className={s.muted}>封面判断 · {group.coverReason}</p>}
        {!items.length ? (
          <p className={s.muted}>暂无媒体条目</p>
        ) : (
          <div className={s.grid} data-selecting={selected.length > 0}>
            {items.map((item, index) => {
              const num = String(index + 1).padStart(2, '0')
              const checked = rescuable(item) && selectedIds.has(item.id)
              return (
                <div key={item.id} className={s.tile + (checked ? ' ' + s.tileSelected : '')}>
                  <button type="button" data-hunt-item={item.id} className={s.tileBody} onClick={() => review(item.id)}>
                    <Preview item={item} />
                    {!commonState && <span className={s.corner}><ItemState item={item} /></span>}
                    <span className={s.caption}><span>#{num}</span>{item.score != null && match(item)}</span>
                    {!commonRisk && riskLabels[index] && <span className={s.risk}>{riskLabels[index]}</span>}
                  </button>
                  {rescuable(item) && (
                    <div className={s.tileActions}>
                      <button type="button" aria-label={'单独入库 #' + num} title="单独将此项入库"
                        disabled={loading} onClick={() => void save([item.id])}>入库</button>
                      <button type="button" role="checkbox" aria-checked={checked} aria-label={'选择 #' + num}
                        title="勾选后批量入库（按住 Shift 可连选）"
                        disabled={loading} onClick={(event) => toggle(item.id, event.shiftKey)}>
                        {checked && <Check size={16} weight="bold" aria-hidden />}
                      </button>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </CollapsibleContent>
    </Collapsible>
  )
}
