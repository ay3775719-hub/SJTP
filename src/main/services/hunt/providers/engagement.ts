// This self-contained parser is also serialized into ego-browser's fixed page script.
export function parseLikes(input: unknown): number | undefined {
  if (typeof input === 'number') return Number.isFinite(input) && input >= 0 ? Math.floor(input) : undefined
  if (typeof input !== 'string') return
  const match = /^(?:获赞|点赞|赞)?(\d+(?:\.\d+)?)(万|亿|w|k|m)?\+?(?:次?赞|点赞)?$/i.exec(input.replace(/[\s,，]/g, ''))
  if (!match) return
  const scale: Record<string, number> = { 万: 10000, w: 10000, 亿: 100000000, k: 1000, m: 1000000 }
  const count = Math.round(Number(match[1]) * (scale[match[2]?.toLowerCase() ?? ''] ?? 1))
  return Number.isSafeInteger(count) ? count : undefined
}
