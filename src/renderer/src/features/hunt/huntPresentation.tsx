import { useState } from 'react'
import { FilmStrip, ImageSquare, Play } from '@phosphor-icons/react'
import type { HuntConfig, HuntItem, HuntTask } from '@shared/types/domain'
import { manualReviewOnly } from '@shared/huntPolicy'
import { Badge } from '../../components/ui/badge'
import s from './hunt.module.css'

export const platforms = { xiaohongshu: '小红书', douyin: '抖音', instagram: 'Instagram', web: '网页' }
export type PolicyChoice = HuntConfig['savePolicy'] | 'manual_review'
export const policies = {
  keep_group: '整组保留',
  single_best: '单张精选（每帖最佳 1 张）',
  smart_pick: '智能精选',
  stage_all: '全部暂存',
  manual_review: '人工审核（跳过 AI 识别）'
} satisfies Record<PolicyChoice, string>
export function policyChoice(task: HuntTask): PolicyChoice {
  return manualReviewOnly(task) ? 'manual_review' : task.savePolicy
}
export function policyPatch(choice: PolicyChoice, task?: HuntTask) {
  if (choice === 'manual_review') return { savePolicy: 'stage_all', skipEvaluation: true } as const
  // Performance-only edits must preserve an existing direct-import task.
  if (task?.config.skipEvaluation && policyChoice(task) === choice) return { savePolicy: choice }
  return { savePolicy: choice, skipEvaluation: false }
}
export const itemStates = {
  pending: '等待下载',
  downloading: '下载中',
  staged: '已暂存',
  evaluating: '识别中',
  imported: '已入库',
  review: '待审核',
  rejected: '已淘汰',
  failed: '失败',
  cache_missing: '缓存缺失'
}
const flags = { watermark: '水印', collage: '拼图', advertisement: '广告', textPoster: '文字海报' }
export const risks = (item: HuntItem) =>
  Object.entries(flags)
    .filter(([key]) => item.flags?.[key as keyof typeof flags])
    .map(([, label]) => label)
export function match(item: HuntItem) {
  return item.score == null ? '暂无评分' : '匹配 ' + Math.round(item.score * 100) + '%'
}
export function duration(ms: number | null) {
  if (ms == null) return '视频'
  const seconds = Math.max(1, Math.round(ms / 1000))
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
}
export function ItemState({ item }: { item: HuntItem }) {
  const variant =
    item.state === 'review'
      ? 'warning'
      : item.state === 'imported'
        ? 'success'
        : item.state === 'failed' || item.state === 'cache_missing'
          ? 'destructive'
          : 'secondary'
  return <Badge variant={variant}>{itemStates[item.state]}</Badge>
}
export function Preview({ item, large = false }: { item: HuntItem; large?: boolean }) {
  const [failedKey, fail] = useState<string | null>(null)
  const video = item.mediaType === 'video'
  const Icon = video ? FilmStrip : ImageSquare
  const key = item.previewCacheKey ?? item.assetId
  return (
    <span className={large ? s.largePreview : s.preview}>
      {key && failedKey !== key && item.state !== 'cache_missing' ? (
        <img
          loading={large ? 'eager' : 'lazy'}
          alt={video ? '视频封面' : '图片预览'}
          src={
            item.previewCacheKey
              ? 'muse://local/hunt-preview/' + encodeURIComponent(item.id)
              : 'muse://local/thumbnail/' + encodeURIComponent(key)
          }
          onError={() => fail(key)}
        />
      ) : (
        <Icon size={36} aria-hidden />
      )}
      {video && (
        <span className={s.time}>
          <Play weight="fill" size={11} aria-label="视频" />
          {duration(item.durationMs)}
        </span>
      )}
    </span>
  )
}
