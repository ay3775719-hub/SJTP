import type { SQLInputValue } from 'node:sqlite'
import type { ColorBucket } from '@shared/constants/colorBuckets'

const HUE_RANGES: Partial<Record<ColorBucket, [number, number] | 'red'>> = {
  red: 'red', orange: [15, 45], yellow: [45, 70], green: [70, 165], cyan: [165, 195],
  blue: [195, 255], purple: [255, 300], pink: [300, 345], brown: [15, 50]
}

/** Matches the local palette of the current asset (SQL alias a). */
export function buildColorBucketPredicate(bucket: ColorBucket, prefix: string, params: Record<string, SQLInputValue>): string {
  const common = `COALESCE(nsc.ratio,nsc.population,0)>=@${prefix}_ratio`
  params[`${prefix}_ratio`] = 0.02
  const range = HUE_RANGES[bucket]
  if (range) {
    params[`${prefix}_sat`] = bucket === 'brown' ? 0.12 : 0.08
    params[`${prefix}_light_min`] = 0.08
    params[`${prefix}_light_max`] = bucket === 'brown' ? 0.65 : 0.93
    const hue = range === 'red'
      ? '(nsc.hue<=15 OR nsc.hue>=345)'
      : `nsc.hue BETWEEN ${range[0]} AND ${range[1]}`
    return `EXISTS (SELECT 1 FROM asset_colors nsc WHERE nsc.asset_id=a.id AND ${common}
      AND nsc.saturation>=@${prefix}_sat AND nsc.lightness BETWEEN @${prefix}_light_min AND @${prefix}_light_max AND ${hue})`
  }
  if (bucket === 'black') return `EXISTS (SELECT 1 FROM asset_colors nsc WHERE nsc.asset_id=a.id AND ${common} AND nsc.lightness<=0.16)`
  if (bucket === 'white') return `EXISTS (SELECT 1 FROM asset_colors nsc WHERE nsc.asset_id=a.id AND ${common} AND nsc.lightness>=0.88 AND nsc.saturation<=0.18)`
  if (bucket === 'gray') return `EXISTS (SELECT 1 FROM asset_colors nsc WHERE nsc.asset_id=a.id AND ${common} AND nsc.saturation<=0.12 AND nsc.lightness BETWEEN 0.16 AND 0.88)`
  if (bucket === 'warm-neutral') return `EXISTS (SELECT 1 FROM asset_colors nsc WHERE nsc.asset_id=a.id AND ${common} AND nsc.hue BETWEEN 15 AND 70 AND nsc.saturation BETWEEN 0.04 AND 0.28 AND nsc.lightness BETWEEN 0.28 AND 0.9)`
  return `EXISTS (SELECT 1 FROM asset_colors nsc WHERE nsc.asset_id=a.id AND ${common} AND nsc.hue BETWEEN 165 AND 255 AND nsc.saturation BETWEEN 0.04 AND 0.28 AND nsc.lightness BETWEEN 0.28 AND 0.9)`
}
