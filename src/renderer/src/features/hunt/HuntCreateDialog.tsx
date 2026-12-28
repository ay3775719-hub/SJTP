import { HuntCollectorPicker } from './HuntCollectorPicker'
import { collectorNames, defaultCollector } from '@shared/schemas/hunt'
import type { CollectorId, EngineSelection } from '@shared/types/domain'
import { HuntEnginePicker, taskEngine, useDefaultEngine, labelFor } from './HuntEnginePicker'
import { useMemo, useRef, useState, type FormEvent } from 'react'
import { Check, Lightning, LinkSimple, Play, Sparkle, X } from '@phosphor-icons/react'
import { museApi } from '../../api/client'
import type { HuntConfig, HuntInput, HuntPlan, HuntPlatform, HuntTask, HuntPatch } from '@shared/types/domain'
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '../../components/ui/dialog'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs'
import { Switch } from '../../components/ui/switch'
import { useAssetStore } from '../../stores/useAssetStore'
import { useVisualSimilarityStore } from '../../stores/useVisualSimilarityStore'
import { flattenFolderTree } from '../sidebar/folderTree'
import { useHuntStore } from './useHuntStore'
import { PerformanceFields, SavePolicyField, type Tuning } from './HuntFields'
import { platforms, policyChoice, policyPatch, type PolicyChoice } from './huntPresentation'
import s from './hunt.module.css'

const choices: HuntPlatform[] = ['xiaohongshu', 'douyin', 'instagram']
const avoidPresets = ['纯白底商品图', '多图拼接', '大字封面海报', '过度磨皮失真', '纯平铺静物']
const avoidKey = 'muse:hunt-avoid-presets'
function readAvoidPresets(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(avoidKey) ?? '[]')
    return Array.isArray(stored) ? avoidPresets.filter((item) => stored.includes(item)) : []
  } catch {
    return []
  }
}
const presets: Record<string, Tuning> = {
  高性能全自动: { batchSize: 8, concurrency: 2, targetGroups: 10, turnCap: 40 },
  极速拉满: { batchSize: 8, concurrency: 3, targetGroups: 10, turnCap: 40 },
  稳健省额度: { batchSize: 8, concurrency: 1, targetGroups: 5, turnCap: 20 }
}
const reject = { rejectWatermark: '大面积水印', rejectAd: '广告', rejectCollage: '拼图', rejectTextPoster: '文字海报' }
const split = (text: string) => [
  ...new Set(
    text
      .split(/[，,、\n]/)
      .map((v) => v.trim())
      .filter(Boolean)
  )
]
const splitCriteria = (text: string) => [
  ...new Set(
    text
      .split(/[\r\n;；]+/)
      .map((v) => v.trim())
      .filter(Boolean)
  )
]
function platformForUrl(url: string): HuntPlatform {
  const hostname = new URL(url).hostname
  if (/(^|\.)(xiaohongshu\.com|xhslink\.com)$/.test(hostname)) return 'xiaohongshu'
  if (/(^|\.)douyin\.com$/.test(hostname)) return 'douyin'
  if (/(^|\.)instagram\.com$/.test(hostname)) return 'instagram'
  return 'web'
}
function DraftFields({ plan, keyword, limit, onLimit }: {
  plan: HuntPlan
  keyword: boolean
  limit: number
  onLimit: (limit: number) => void
}) {
  return (
    <div className={s.section}>
      {plan.styleBrief && (
        <label>
          参考风格标尺（AI 提炼）
          <textarea name="styleBrief" rows={3} maxLength={500} defaultValue={plan.styleBrief} />
        </label>
      )}
      {keyword && (
        <label>
          搜索关键词
          <textarea
            name="searchKeywords"
            aria-label="搜索关键词"
            rows={2}
            defaultValue={plan.searchKeywords.join('，')}
            required
          />
        </label>
      )}
      {keyword && (
        <div className={s.fields}>
          <label>
            发布时间
            <select name="publishTime" defaultValue={plan.publishTime ?? 'anytime'}>
              <option value="anytime">不限</option>
              <option value="day">一天内</option>
              <option value="week">一周内</option>
              <option value="half-year">半年内</option>
            </select>
          </label>
          <label>
            排序方式
            <select name="sort" defaultValue={plan.sort ?? 'comprehensive'}>
              <option value="comprehensive">综合</option>
              <option value="latest">最新</option>
              <option value="most-liked">最多点赞</option>
              <option value="most-collected">最多收藏</option>
            </select>
          </label>
          <label>
            最低点赞数
            <input type="number" name="minLikes" min="0" max="100000000" required defaultValue={plan.minLikes ?? 0} />
          </label>
        </div>
      )}
      <div className={s.fields}>
        <label>
          优先保留（每行一条）
          <textarea name="positiveCriteria" rows={3} defaultValue={plan.positiveCriteria.join('\n')} />
        </label>
        <label>
          排除条件（每行一条）
          <textarea name="negativeCriteria" rows={3} defaultValue={plan.negativeCriteria.join('\n')} />
        </label>
      </div>
      <div className={s.fields}>
        <label>
          最小长边（px）
          <input required type="number" name="minLongEdge" defaultValue={plan.minLongEdge} min={0} max={100000} />
        </label>
        <label>
          画幅
          <select name="orientation" defaultValue={plan.orientation}>
            <option value="any">不限</option>
            <option value="portrait">竖图</option>
            <option value="landscape">横图</option>
            <option value="square">方形</option>
          </select>
        </label>
        <label>
          每组上限
          <input
            required
            type="number"
            name="perGroupLimit"
            min={1}
            max={30}
            value={Number.isNaN(limit) ? '' : limit}
            onChange={(event) => onLimit(event.currentTarget.valueAsNumber)}
          />
        </label>
      </div>
      <div className={s.row}>
        <span className={s.muted}>自动过滤</span>
        {Object.entries(reject).map(([key, label]) => (
          <label className={s.toggle} key={key}>
            <input type="checkbox" name={key} defaultChecked={plan[key as keyof typeof reject]} />
            {label}
          </label>
        ))}
      </div>
      {plan.suggestedTags.length > 0 && <p className={s.muted}>AI 建议标签 · {plan.suggestedTags.join('、')}</p>}
    </div>
  )
}

export function HuntCreateDialog({ initial }: { initial?: HuntTask }) {
  const { createPreset, setCreateDialog, loading, error, planPrompt, createAndStart, updateTaskConfig } = useHuntStore()
  const folders = useAssetStore((state) => state.bootstrap?.folders)
  const paths = useMemo(() => flattenFolderTree(folders ?? []), [folders])
  const [draft, setDraft] = useState(initial)
  const collectorDefault = useHuntStore((st) => st.capabilities?.collector ?? defaultCollector)
  const [collector, setCollector] = useState<CollectorId>()
  const selectedCollector = draft ? (draft.config.collector ?? defaultCollector) : (collector ?? collectorDefault)
  const defaults = useDefaultEngine()
  const defaultName = useHuntStore((st) => st.capabilities?.brain?.statuses?.[defaults.engineId]?.modelName)
  const [override, setOverride] = useState<{ brain: EngineSelection; name?: string }>()
  const selection = draft?.config.brain ?? override?.brain ?? defaults
  const [mode, setMode] = useState(initial?.mode ?? 'keyword')
  const [prompt, setPrompt] = useState('')
  const [urls, setUrls] = useState('')
  const [selected, setSelected] = useState<HuntPlatform[]>(['xiaohongshu'])
  const [policy, setPolicy] = useState<PolicyChoice>(() => initial ? policyChoice(initial) : 'keep_group')
  const manual = policy === 'manual_review'
  const [media, setMedia] = useState<HuntConfig['mediaFilter']>(initial?.mediaFilter ?? 'all')
  const [folder, setFolder] = useState(initial?.folderId ?? createPreset?.folderId ?? '')
  const folderChanged = useRef(false)
  const [references, setReferences] = useState(createPreset?.referenceAssets ?? [])
  const [referenceFolderId, setReferenceFolderId] = useState(createPreset?.referenceFolderId ?? '')
  const [picking, setPicking] = useState(false)
  const [pickError, setPickError] = useState('')
  const pickVersion = useRef(0)
  const [avoid, setAvoid] = useState(readAvoidPresets)
  const submittingDisabled = loading || (mode === 'keyword' && picking)
  const [subfolders, setSubfolders] = useState(initial?.createGroupSubfolders ?? false)
  const [perGroupLimit, setPerGroupLimit] = useState(initial?.plan?.perGroupLimit ?? initial?.config.perGroupLimit ?? 12)
  const previousLimit = useRef(perGroupLimit > 1 ? perGroupLimit : 12)
  const firstOnly = perGroupLimit === 1
  function changeLimit(value: number) {
    if (Number.isInteger(value) && value > 1 && value <= 30) previousLimit.current = value
    setPerGroupLimit(value)
  }
  const [dedupeAcrossTasks, setDedupe] = useState(initial?.config.dedupeAcrossTasks !== false)
  const [localPrefilter, setLocalPrefilter] = useState(initial?.config.localPrefilter !== false)
  const visualIndex = useHuntStore((state) => state.capabilities?.visualIndex)
  const [writeAiTags, setWriteAiTags] = useState(initial?.config.writeAiTags === true)
  const [tags, setTags] = useState(initial?.config.presetTags?.join('，') ?? '')
  const [tuning, tune] = useState<Tuning>(() => (initial ? settings(initial) : presets['高性能全自动']!))
  const [warning, warn] = useState('')
  function toggleAvoid(item: string) {
    const next = avoid.includes(item) ? avoid.filter((value) => value !== item) : [...avoid, item]
    setAvoid(next)
    try {
      localStorage.setItem(avoidKey, JSON.stringify(next))
    } catch {
      warn('无法保存避雷偏好，本次选择仍然有效。')
    }
  }
  async function chooseReferenceFolder(id: string) {
    const version = ++pickVersion.current
    setReferenceFolderId(id)
    setReferences([])
    setPickError('')
    setPicking(Boolean(id))
    if (!folderChanged.current) setFolder(id)
    if (!id) return
    try {
      const items = await museApi.hunt.pickReferenceAssets({ folderId: id, limit: 4 })
      if (version !== pickVersion.current) return
      setReferences(items)
      if (!items.length) setPickError('该文件夹及子文件夹暂无可用样图，请换一个文件夹或填写画面需求。')
    } catch {
      if (version === pickVersion.current) {
        setReferenceFolderId('')
        if (!folderChanged.current) setFolder('')
        setPickError('读取参考图失败，请重新选择文件夹。')
      }
    } finally {
      if (version === pickVersion.current) setPicking(false)
    }
  }
  function settings(task: HuntTask) {
    const { batchSize, concurrency, targetGroups, turnCap } = task.config
    return { batchSize, concurrency, targetGroups, turnCap }
  }
  const links = useMemo(() => {
    if (mode !== 'links') return []
    return draft?.config.links ?? [...new Set(urls.trim().split(/\s+/).filter(Boolean))]
  }, [mode, urls, draft])
  const batchSize = Math.max(1, tuning.batchSize || 1)
  const target = tuning.targetGroups || 1
  const groups = mode === 'links' && links.length ? Math.min(links.length, target === 10 ? 30 : target) : target
  const mediaCount = Math.min(draft?.config.maxTotalItems ?? 120, groups * (perGroupLimit || 1))
  const planning = mode === 'keyword' || (draft?.prompt ?? prompt).trim() ? 1 : 0
  const turns = manual ? planning
    : Math.ceil(mediaCount / batchSize) + (mode === 'keyword' ? Math.ceil(groups / batchSize) : 0) + planning
  const bulkDownload = firstOnly && selectedCollector === 'opencli' && (mode === 'links'
    ? links.some((url) => URL.canParse(url) && ['xiaohongshu', 'instagram'].includes(platformForUrl(url)))
    : (draft?.platforms ?? selected).includes('xiaohongshu'))
  const close = () => setCreateDialog(false)
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (submittingDisabled) return
    const element = e.currentTarget
    const form = new FormData(element)
    warn('')
    const options = {
      ...tuning,
      perGroupLimit,
      dedupeAcrossTasks,
      localPrefilter,
      writeAiTags,
      ...policyPatch(policy, draft),
      mediaFilter: media,
      folderId: folder || null,
      createGroupSubfolders: subfolders,
      presetTags: split(tags)
    }
    if (options.presetTags.length > 20 || options.presetTags.some((t) => t.length > 60))
      return warn('最多可设置 20 个标签，每个不超过 60 个字。')
    if (draft) {
      const keywords = split(String(form.get('searchKeywords') ?? ''))
      if (mode === 'keyword' && (!keywords.length || keywords.length > 10)) return warn('请输入 1 至 10 个搜索关键词。')
      const positiveCriteria = splitCriteria(String(form.get('positiveCriteria') ?? ''))
      const negativeCriteria = splitCriteria(String(form.get('negativeCriteria') ?? ''))
      if (
        positiveCriteria.length > 40 ||
        negativeCriteria.length > 40 ||
        [...positiveCriteria, ...negativeCriteria].some((line) => line.length > 300)
      )
        return warn('优先保留与排除条件各最多 40 条，每条不超过 300 个字。')
      const patch: HuntPatch = {
        ...options,
        ...(form.has('styleBrief') && { styleBrief: String(form.get('styleBrief')).trim() }),
        ...(mode === 'keyword'
          ? {
              searchKeywords: keywords,
              publishTime: form.get('publishTime') as HuntPlan['publishTime'],
              sort: form.get('sort') as HuntPlan['sort'],
              minLikes: Number(form.get('minLikes'))
            }
          : {}),
        positiveCriteria,
        negativeCriteria,
        minLongEdge: Number(form.get('minLongEdge')),
        orientation: form.get('orientation') as HuntPlan['orientation'],
        rejectWatermark: form.has('rejectWatermark'),
        rejectAd: form.has('rejectAd'),
        rejectCollage: form.has('rejectCollage'),
        rejectTextPoster: form.has('rejectTextPoster')
      }
      if ((await updateTaskConfig(draft.id, patch)) && (await createAndStart({ taskId: draft.id })) && element.isConnected)
        close()
      return
    }
    if (
      mode === 'links' &&
      (!links.length ||
        links.length > 30 ||
        links.some(
          (url) => !URL.canParse(url) || !/^https?:\/\//i.test(url) || new URL(url).username || new URL(url).password
        ))
    )
      return warn('请填写 1 至 30 个有效的 HTTP(S) 作品链接，每行一个。')
    if (mode === 'keyword' && !selected.length) return warn('请至少选择一个搜索平台。')
    if (mode === 'keyword' && !prompt.trim() && !references.length && (!referenceFolderId || pickError))
      return warn('请填写画面需求或选择参考图。')
    const input: HuntInput = {
      // Let the main process resolve the current default even when account status is still loading.
      collector,
      brain: override?.brain,
      ...options,
      ...(mode === 'keyword' && {
        referenceAssetIds: references.map((item) => item.id),
        referenceFolderId: pickError ? null : referenceFolderId || null,
        ...(avoid.length && { negativeCriteria: avoid }),
        ...(avoid.includes('多图拼接') && { rejectCollage: true }),
        ...(avoid.includes('大字封面海报') && { rejectTextPoster: true })
      }),
      prompt: prompt.trim(),
      mode,
      links,
      platforms: links.length ? [...new Set(links.map(platformForUrl))] : selected
    }
    if ((e.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'plan') {
      const result = await planPrompt(input)
      if (!result || !element.isConnected) return
      if (result.state !== 'draft' || !result.plan) {
        warn(result.errorMessage || '规划已暂停，请关闭弹窗并查看任务详情。')
        return
      }
      setDraft(result)
      changeLimit(firstOnly ? 1 : result.plan.perGroupLimit)
      setCreateDialog(true, result.id)
      tune(settings(result))
      setMedia(result.mediaFilter ?? media)
    } else if ((await createAndStart({ ...input, autoRun: true })) && element.isConnected) close()
  }
  const preset = Object.keys(presets).find((key) =>
    Object.entries(presets[key]!).every(([name, n]) => tuning[name as keyof Tuning] === n)
  )
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <DialogContent>
        <header className={s.dialogHeader}>
          <DialogTitle>{draft ? '确认找图方案' : '新建找图任务'}</DialogTitle>
          <DialogDescription>
            {draft
              ? mode === 'keyword'
                ? '调整关键词和筛选条件，确认后沿用这份草案。'
                : '调整筛选条件，确认后按链接顺序采集。'
              : '描述想找的画面、选择参考样图，或粘贴作品链接，按原帖收集图片和视频。'}
          </DialogDescription>
        </header>
        <form className={s.form} onSubmit={(e) => void submit(e)}>
          <div className={s.body} key={draft?.id ?? 'new'}>
            {draft?.plan ? (
              <>
                <div className={s.meta}>
                  {draft.platforms.map((key) => platforms[key]).join(' · ')}
                  <strong>{draft.title}</strong>
                </div>
                <DraftFields plan={draft.plan} keyword={mode === 'keyword'} limit={perGroupLimit} onLimit={changeLimit} />
              </>
            ) : (
              <Tabs value={mode} onValueChange={(value) => setMode(value as HuntTask['mode'])}>
                <TabsList className={s.segment} aria-label="创建模式">
                  <TabsTrigger value="keyword">
                    <Sparkle size={16} />
                    AI 智能找图
                  </TabsTrigger>
                  <TabsTrigger value="links">
                    <LinkSimple size={16} />
                    多链接批量抓整组
                  </TabsTrigger>
                </TabsList>
                <TabsContent value="keyword" className={s.mode}>
                  <textarea
                    rows={3}
                    aria-label="画面需求"
                    maxLength={5000}
                    required={!references.length && !referenceFolderId}
                    placeholder="例如，找 10 组雪山日照金山的横构图，或直接选参考样图，这里补一句“近半年 1000 赞以上”"
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                  />
                  <label className={s.referenceSource}>
                    <span className={s.muted}>参考风格（可选）</span>
                    <select aria-label="按文件夹参考风格" value={referenceFolderId}
                      onChange={(e) => void chooseReferenceFolder(e.target.value)}>
                      <option value="">按文件夹选择样图</option>
                      {paths.map(({ folder, pathLabel }) => (
                        <option key={folder.id} value={folder.id}>{pathLabel}</option>
                      ))}
                    </select>
                  </label>
                  {(picking || pickError || references.length > 0) && (
                    <div className={s.referenceStrip} aria-live="polite">
                      {references.map((item) => (
                        <span className={s.referenceTile} key={item.id}>
                          <img src={item.thumbnailUrl} alt={item.filename} width={48} height={48} />
                          <button type="button" aria-label={'移除参考图 ' + item.filename} onClick={() => {
                            if (references.length === 1) void chooseReferenceFolder('')
                            else setReferences(references.filter((ref) => ref.id !== item.id))
                          }}><X size={12} weight="bold" /></button>
                        </span>
                      ))}
                      <span className={s.muted}>
                        {picking ? '正在挑选样图…' : pickError || `已选 ${references.length} 张样图 · 可不写描述直接按样图风格开跑`}
                      </span>
                      {references.some((item) => item.mediaType === 'video') && (
                        <small className={s.muted}>视频参考仅分析封面画面（主体、构图与色调），暂不分析动作或音频。</small>
                      )}
                    </div>
                  )}
                  <div className={s.avoidRow} role="group" aria-label="常用避雷">
                    <span className={s.muted}>常用避雷（点击选用）</span>
                    {avoidPresets.map((item) => (
                      <button key={item} type="button" className={s.chip} aria-pressed={avoid.includes(item)}
                        onClick={() => toggleAvoid(item)}>{item}</button>
                    ))}
                  </div>
                  <div className={s.row}>
                    <span className={s.muted}>搜索平台</span>
                    {choices.map((id) => (
                      <button
                        type="button"
                        key={id}
                        className={s.chip}
                        aria-pressed={selected.includes(id)}
                        onClick={() =>
                          setSelected(selected.includes(id) ? selected.filter((k) => k !== id) : [...selected, id])
                        }
                      >
                        {selected.includes(id) && <Check weight="bold" />}
                        {platforms[id]}
                      </button>
                    ))}
                  </div>
                </TabsContent>
                <TabsContent value="links" className={s.mode}>
                  <textarea
                    rows={3}
                    aria-label="作品链接"
                    placeholder="每行一个小红书、抖音、Instagram 或网页链接，最多 30 条"
                    value={urls}
                    onChange={(e) => setUrls(e.target.value)}
                  />
                  <input
                    aria-label="补充筛选要求"
                    maxLength={5000}
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    placeholder="补充筛选要求（可选）"
                  />
                </TabsContent>
              </Tabs>
            )}
            <div className={s.fields}>
              <label>
                媒体类型
                <select
                  aria-label="媒体类型"
                  value={media}
                  onChange={(e) => setMedia(e.target.value as HuntConfig['mediaFilter'])}
                >
                  <option value="all">全部（图文+视频）</option>
                  <option value="image">仅图片</option>
                  <option value="video">仅视频</option>
                </select>
              </label>
              <SavePolicyField value={policy} onChange={setPolicy} />
            </div>
            {manual && (
              <p className={s.muted} aria-live="polite">
                {mode === 'links' ? '跳过 AI 识别，下载后直接待审核。' : 'AI 只负责规划搜索，采集完成后由你挑选入库。'}
              </p>
            )}
            <div className={s.section}>
              <div className={s.fields}>
                <label>
                  目标文件夹
                  <select aria-label="目标文件夹" value={folder} onChange={(e) => {
                    folderChanged.current = true
                    setFolder(e.target.value)
                  }}>
                    <option value="">不指定文件夹</option>
                    {paths.map(({ folder, pathLabel }) => (
                      <option key={folder.id} value={folder.id}>
                        {pathLabel}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  预设标签
                  <input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="多个标签用逗号隔开" />
                </label>
              </div>
              <div className={s.toggle}>
                <Switch
                  id="hunt-first-only"
                  aria-label="每帖仅抓首图（1 张）"
                  aria-describedby="hunt-first-hint"
                  checked={firstOnly}
                  onCheckedChange={(enabled) => changeLimit(enabled ? 1 : previousLimit.current)}
                />
                <label htmlFor="hunt-first-only">
                  每帖仅抓首图（1 张）
                  <small className={s.tagHint} id="hunt-first-hint">
                    {manual
                      ? '每个帖子仅暂存第 1 项供你审核'
                      : bulkDownload ? '仅暂存并评估首项，节省 AI 轮次' : '每个帖子只抓第 1 张，不下载其余图，极速省额度'}
                  </small>
                </label>
              </div>
              {bulkDownload && (
                <div className={s.row}>
                  <span className={s.collectorWarning}>OpenCLI 会临时下载小红书或 Instagram 整组媒体。</span>
                  {!draft && (
                    <button type="button" className={s.chip} onClick={() => setCollector('ego-browser')}>
                      本次用 ego-browser 只下载首图
                    </button>
                  )}
                </div>
              )}
              <div className={s.toggle}>
                <Switch
                  aria-label="按组自动建子文件夹"
                  id="hunt-subfolders"
                  checked={subfolders}
                  onCheckedChange={setSubfolders}
                />
                <label htmlFor="hunt-subfolders">按组自动建子文件夹</label>
              </div>
              <div className={s.toggle}>
                <Switch id="hunt-ai-tags" checked={writeAiTags} onCheckedChange={setWriteAiTags} />
                <label htmlFor="hunt-ai-tags">
                  同步将 AI 建议词写入手动标签
                  <small className={s.tagHint}>
                    {manual ? '仅使用规划时生成的建议标签' : '关闭时 AI 词条仍可供搜索，不污染左侧标签栏'}
                  </small>
                </label>
              </div>
              <div className={s.toggle}>
                <Switch id="hunt-dedupe" checked={dedupeAcrossTasks} onCheckedChange={setDedupe} />
                <label htmlFor="hunt-dedupe">跳过历史已抓过的帖子与库中已有图</label>
              </div>
              <div className={s.toggle}>
                <Switch id="hunt-prefilter" aria-describedby="hunt-prefilter-hint"
                  checked={localPrefilter} onCheckedChange={setLocalPrefilter} />
                <div>
                  <label htmlFor="hunt-prefilter">本地视觉预筛与近似去重</label>
                  <small id="hunt-prefilter-hint" className={s.tagHint}>
                    {visualIndex?.ready ? (
                      <>本地模型已就绪（已索引 {visualIndex.completed} / {visualIndex.totalEligible}），
                        {manual
                          ? dedupeAcrossTasks ? '高度相似的图片会标注原因，留待你审核' : '由你审核采集结果'
                          : dedupeAcrossTasks ? '自动跳过高度雷同图并优先评贴合样图的候选' : '仅优先评贴合样图的候选'}</>
                    ) : (
                      <>本地视觉模型尚未准备，开启后将在模型就绪时生效 · <button type="button" className={s.setupLink}
                        onClick={() => useVisualSimilarityStore.getState().openSetup()}>去准备模型</button></>
                    )}
                  </small>
                </div>
              </div>
            </div>
            <div className={s.section}>
              <div className={s.between}>
                <h3>采集通道</h3>
                <span className={s.engineSummary}>
                  {(draft ? '' : collector ? '仅本次 · ' : '沿用当前设置 · ') + collectorNames[selectedCollector]}
                </span>
                {!draft && <HuntCollectorPicker value={selectedCollector} onChoose={setCollector} />}
              </div>
              {!draft && selectedCollector === 'opencli' && mode === 'keyword' && selected.includes('instagram') && (
                <p className={s.collectorWarning}>
                  OpenCLI 仅支持 Instagram 帖子链接。请使用多链接模式或切换到 ego-browser。
                </p>
              )}
              <div className={s.between}>
                <h3>AI 引擎与模型</h3>
                <span className={s.engineSummary}>
                  {draft
                    ? taskEngine(draft)
                    : (override ? '仅本次 · ' : '沿用当前设置 · ') +
                      labelFor(selection, override ? override.name : defaultName)}
                </span>
                {!draft && <HuntEnginePicker value={selection} onChoose={(brain, name) => setOverride({ brain, name })} />}
              </div>
              <p className={s.muted} aria-live="polite" aria-atomic="true">
                {manual ? '仅计算规划轮次，' : (
                  <>
                    {selection.engineId !== 'codex-chatgpt' && '建议每批 4 张。'}
                    按当前每批 {batchSize} 张、每组 {perGroupLimit || 1} 项估算，
                  </>
                )}
                <strong>约需 {turns} 轮</strong>，不含重试。
              </p>
            </div>
            <div className={s.section}>
              <div className={s.between}>
                <h3>性能与预算</h3>
                <div className={s.row}>
                  {Object.keys(presets).map((name) => (
                    <button
                      type="button"
                      className={s.chip}
                      key={name}
                      aria-pressed={preset === name}
                      onClick={() => tune(presets[name]!)}
                    >
                      {name}
                    </button>
                  ))}
                </div>
              </div>
              <PerformanceFields value={tuning} onChange={tune} />
            </div>
          </div>
          {(error || warning) && (
            <p role="alert" className={s.error}>
              {warning || error}
            </p>
          )}
          <footer className={s.footer}>
            {!draft && (
              <button type="submit" value="plan" disabled={submittingDisabled} className={s.button}>
                先生成方案草案
              </button>
            )}
            <button type="submit" value="start" className={s.primary} disabled={submittingDisabled}>
              {draft ? <Play /> : <Lightning weight="fill" />}
              {loading ? '正在提交…' : draft ? '确认并启动' : '一键规划并开跑'}
            </button>
          </footer>
        </form>
      </DialogContent>
    </Dialog>
  )
}
