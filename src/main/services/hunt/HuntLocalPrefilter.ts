import { stat } from 'node:fs/promises'
import { setImmediate as yieldToMain } from 'node:timers/promises'
import type { HuntCapabilities, HuntItem, HuntTask } from '@shared/types/domain'
import type { AssetRepository } from '../../database/repositories/AssetRepository'
import type { DuplicateRepository, IndexedImage } from '../../database/repositories/DuplicateRepository'
import type { EmbeddingRepository } from '../../database/repositories/EmbeddingRepository'
import { NEAR_DUPLICATE_TOP_K, scorePair } from '../duplicates/NearDuplicateScorer'
import { computePerceptualHash, perceptualHashDistance, perceptualHashLshKeys } from '../duplicates/PerceptualHashService'
import { cosineForNormalized, normalizeEmbedding } from '../embeddings/vectorMath'
import type { HuntStagingService } from './HuntStagingService'

type VisualIndex = NonNullable<HuntCapabilities['visualIndex']>
type Staging = Pick<HuntStagingService, 'requireFile'>
type Buckets = Map<string, IndexedImage[]>
type Recall = { width: number; height: number; pHash: string; neighbors: IndexedImage[] }

export interface VisualEmbeddingPort {
  ready(): boolean
  status(): Omit<VisualIndex, 'ready'>
  ensure(assetId: string, signal: AbortSignal): Promise<void>
  embed(previewPath: string, signal: AbortSignal): Promise<Float32Array>
}

export interface PrefilterResult {
  policyVersion: string
  matches: Map<string, IndexedImage>
  scores: Map<string, number>
}

export interface HuntLocalPrefilter {
  status(): VisualIndex
  inspect(task: HuntTask, items: HuntItem[], staging: Staging, signal: AbortSignal): Promise<PrefilterResult>
}

export function needsEvaluation(item: HuntItem): boolean {
  return item.role === 'media' && item.state === 'staged' && !item.decision
}

export function prioritize(items: HuntItem[], scores: Map<string, number>, policy: HuntTask['savePolicy']): HuntItem[] {
  if (!scores.size) return items
  const score = (item: HuntItem) => scores.get(item.id) ?? -Infinity
  const compare = (a: HuntItem, b: HuntItem) => score(b) - score(a)
  if (policy !== 'single_best') return items.sort(compare)
  const groups = new Map<string, HuntItem[]>()
  for (const item of items) {
    const group = groups.get(item.groupId)
    if (group) group.push(item)
    else groups.set(item.groupId, [item])
  }
  // Stable ties retain post order even when the best item comes last in its post.
  return [...groups.values()].map((group) => group.sort(compare)).sort((a, b) => compare(a[0]!, b[0]!)).flat()
}

async function buildBuckets(rows: IndexedImage[], signal: AbortSignal): Promise<Buckets> {
  const buckets: Buckets = new Map()
  for (const [index, row] of rows.entries()) {
    if (index && index % 512 === 0) await yieldToMain(undefined, { signal })
    for (const key of perceptualHashLshKeys(row.pHash)) {
      const bucket = buckets.get(key)
      if (bucket) bucket.push(row)
      else buckets.set(key, [row])
    }
  }
  return buckets
}

function staticImage(item: HuntItem) {
  // WebImageDownloader converts static WebP to JPEG/PNG. Retained WebP files are animated.
  return item.mediaType === 'image' && item.cacheKey && !/\.(gif|webp)$/i.test(item.cacheKey)
    && (item.width ?? 0) > 0 && (item.height ?? 0) > 0
}

async function recall(item: HuntItem, staging: Staging, buckets: Buckets): Promise<Recall> {
  const pHash = await computePerceptualHash(await staging.requireFile(item))
  const rows = new Set<IndexedImage>()
  for (const key of perceptualHashLshKeys(pHash)) {
    for (const row of buckets.get(key) ?? []) rows.add(row)
  }
  const neighbors = [...rows]
    .map((row) => ({ row, distance: perceptualHashDistance(pHash, row.pHash) }))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, NEAR_DUPLICATE_TOP_K)
    .map(({ row }) => row)
  return { width: item.width!, height: item.height!, pHash, neighbors }
}

// Keep the deadline at the port boundary too, even if a provider ignores cancellation.
async function ensureReference(port: VisualEmbeddingPort, id: string, signal: AbortSignal) {
  const until = AbortSignal.any([signal, AbortSignal.timeout(5_000)])
  let abort!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(until.reason)
    until.addEventListener('abort', abort, { once: true })
  })
  try {
    await Promise.race([port.ensure(id, until), cancelled])
  } catch {
    signal.throwIfAborted() // A paused or slow index can still have a usable vector.
  } finally {
    until.removeEventListener('abort', abort)
  }
}

export class HuntLocalPrefilterService implements HuntLocalPrefilter {
  constructor(
    private readonly visual: VisualEmbeddingPort,
    private readonly embeddings: EmbeddingRepository,
    private readonly duplicates: DuplicateRepository,
    private readonly assets: AssetRepository
  ) {}

  status(): VisualIndex {
    const { modelName, completed, totalEligible } = this.visual.status()
    return { ready: this.visual.ready(), modelName, completed, totalEligible }
  }

  private async references(ids: string[], signal: AbortSignal) {
    const valid: string[] = []
    for (const id of new Set(ids)) {
      signal.throwIfAborted()
      const path = this.assets.getAnalysisImagePath(id)
      if (!path || this.assets.isTrashed(id)) continue
      const file = await stat(path).catch(() => null)
      if (!file?.isFile() || !file.size) continue
      signal.throwIfAborted()
      await ensureReference(this.visual, id, signal)
      valid.push(id)
    }
    return valid
  }

  async inspect(task: HuntTask, items: HuntItem[], staging: Staging, signal: AbortSignal): Promise<PrefilterResult> {
    signal.throwIfAborted()
    const result: PrefilterResult = { policyVersion: 'near-duplicate-v1', matches: new Map(), scores: new Map() }
    if (task.config.localPrefilter === false || this.visual.ready() !== true) return result
    const staged = items.filter(needsEvaluation)
    if (!staged.length) return result
    const references = await this.references(task.config.referenceAssetIds ?? [], signal)
    const recalls = new Map<string, Recall>()
    const ids = new Set(references)
    if (task.config.dedupeAcrossTasks !== false && staged.some(staticImage)) {
      const buckets = await buildBuckets(this.duplicates.indexedImages(), signal)
      for (const item of staged) {
        signal.throwIfAborted()
        if (!buckets.size || !staticImage(item)) continue
        try {
          const candidate = await recall(item, staging, buckets)
          recalls.set(item.id, candidate)
          for (const neighbor of candidate.neighbors) ids.add(neighbor.id)
        } catch { signal.throwIfAborted() }
      }
    }
    signal.throwIfAborted()
    if (!ids.size) return result
    // One batched read, bounded by 20 neighbors per staged image plus references.
    const vectors = this.embeddings.getCompletedVectors([...ids])
    for (const [id, vector] of vectors) {
      try { normalizeEmbedding(vector) } catch { vectors.delete(id) }
    }
    const samples = references.flatMap((id) => {
      const vector = vectors.get(id)
      return vector && !this.assets.isTrashed(id) && this.assets.getAnalysisImagePath(id) ? [vector] : []
    })
    for (const item of staged) {
      signal.throwIfAborted()
      const candidate = recalls.get(item.id)
      if (!samples.length && !candidate?.neighbors.some((row) => vectors.has(row.id))) continue
      try {
        const preview = await staging.requireFile(item, true)
        const vector = normalizeEmbedding(await this.visual.embed(preview, signal))
        signal.throwIfAborted()
        if (samples.length) {
          result.scores.set(item.id, Math.max(...samples.map((sample) => cosineForNormalized(vector, sample))))
        }
        if (!candidate) continue
        for (const row of candidate.neighbors) {
          const existing = vectors.get(row.id)
          if (!existing || candidate.width * candidate.height > row.width * row.height) continue
          const pair = scorePair(candidate, row, cosineForNormalized(vector, existing))
          if (pair.qualifies && pair.visualSimilarity >= 0.98 && pair.perceptualHashDistance <= 2 && pair.aspectRatioScore >= 0.99) {
            result.matches.set(item.id, row)
            break
          }
        }
      } catch {
        // A single broken preview or unavailable inference never drops a candidate.
        signal.throwIfAborted()
      }
    }
    return result
  }
}
