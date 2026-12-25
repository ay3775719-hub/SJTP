import type { BoardData } from '@shared/types/domain'

const width = 2400, height = 1800
const background = '#111318'
const sans = '"Microsoft YaHei UI", "PingFang SC", "Segoe UI", system-ui, sans-serif'
const mono = '"Cascadia Mono", "Consolas", monospace'
type Frame = [number, number, number, number]
const frames: Record<number, Frame[]> = {
  1: [[64, 64, 2272, 1376]],
  2: [[64, 64, 1124, 1376], [1212, 64, 1124, 1376]],
  3: [[64, 64, 1348, 1376], [1436, 64, 900, 676], [1436, 764, 900, 676]],
  4: [[64, 64, 1124, 676], [1212, 64, 1124, 676], [64, 764, 1124, 676], [1212, 764, 1124, 676]]
}

export function splitKeywords(value: string) {
  return [...new Set(value.split(/[,，、]/).map(word => word.trim()).filter(Boolean))].slice(0, 6)
}

// Describe only observable properties until the user requests a model turn.
export function localKeywords({ items, palette }: BoardData) {
  const formats = new Set(items.map(({ width, height }) => width === height ? '方形构图' : width > height ? '横幅构图' : '竖幅构图'))
  const shape = formats.size > 1 ? '横竖混排' : [...formats][0]!
  if (!palette.length) return shape
  let brightness = 0, saturation = 0, warmth = 0
  for (const { hex, ratio } of palette) {
    const channel = (start: number) => parseInt(hex.slice(start, start + 2), 16) / 255
    const r = channel(1), g = channel(3), b = channel(5)
    const max = Math.max(r, g, b)
    brightness += ratio * (.2126*r + .7152*g + .0722*b)
    saturation += ratio * (max ? 1 - Math.min(r, g, b) / max : 0)
    warmth += ratio * (r - b)
  }
  return [shape, warmth > .1 ? '暖色调' : warmth < -.1 ? '冷色调' : '中性色调',
    brightness < .35 ? '低明度' : brightness > .7 ? '高明度' : '中明度',
    saturation < .25 ? '低饱和' : saturation > .65 ? '高饱和' : '中饱和'].join('、')
}

function photo(ctx: CanvasRenderingContext2D, bitmap: ImageBitmap, [x,y,w,h]: Frame) {
  const scale = Math.max(w / bitmap.width, h / bitmap.height)
  const sw = w / scale, sh = h / scale
  ctx.save()
  ctx.beginPath()
  ctx.roundRect(x, y, w, h, 24)
  ctx.clip()
  ctx.drawImage(bitmap, (bitmap.width - sw) / 2, (bitmap.height - sh) / 2, sw, sh, x, y, w, h)
  ctx.restore()
  ctx.strokeStyle = '#ffffff30'
  ctx.lineWidth = 1
  ctx.stroke()
}

export async function renderMoodboardCanvas(canvas: HTMLCanvasElement, board: BoardData, signal: AbortSignal) {
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = background
  ctx.fillRect(0, 0, width, height)
  ctx.imageSmoothingQuality = 'high'
  await Promise.all(board.items.map(async (item, i) => {
    const bitmap = await createImageBitmap(new Blob([item.pngBytes], { type: 'image/png' }))
    try {
      if (!signal.aborted) photo(ctx, bitmap, frames[board.items.length]![i]!)
    } finally {
      bitmap.close()
    }
  }))
  if (!signal.aborted) renderBoardCaption(canvas, board, board.defaultTitle, localKeywords(board))
}

// Edits only repaint the caption band. Exports read this same canvas.
export function renderBoardCaption(canvas: HTMLCanvasElement, board: BoardData, title: string, keywords: string) {
  const ctx = canvas.getContext('2d')!
  ctx.save()
  ctx.fillStyle = background
  ctx.fillRect(0, 1442, width, height - 1442)
  ctx.textBaseline = 'middle'
  ctx.fillStyle = '#f4f5f8'
  ctx.font = '600 76px ' + sans
  ctx.fillText(title.trim() || board.defaultTitle, 66, 1558, 1210)
  ctx.font = '36px ' + sans
  const words = splitKeywords(keywords)
  const gap = 16
  const widths = words.map(word => ctx.measureText(word).width + 56)
  const scale = Math.min(1, (1220 - gap * words.length) / Math.max(1, widths.reduce((sum, w) => sum + w, 0)))
  let x = 66
  words.forEach((word, i) => {
    const w = Math.max(34, widths[i]! * scale)
    ctx.fillStyle = '#20242c'
    ctx.beginPath()
    ctx.roundRect(x, 1648, w, 78, 39)
    ctx.fill()
    ctx.strokeStyle = '#ffffff24'
    ctx.stroke()
    ctx.fillStyle = '#d6dbe5'
    ctx.textAlign = 'center'
    ctx.fillText(word, x + w / 2, 1686, w - 28)
    x += w + gap
  })
  const slot = 984 / Math.max(1, board.palette.length)
  board.palette.forEach(({ hex }, i) => {
    const left = 1352 + i * slot
    ctx.beginPath()
    ctx.roundRect(left + 7, 1504, slot - 14, 104, 12)
    ctx.fillStyle = hex
    ctx.fill()
    ctx.strokeStyle = '#ffffff35'
    ctx.stroke()
    ctx.fillStyle = '#d6dbe5'
    ctx.font = '30px ' + mono
    ctx.textAlign = 'center'
    ctx.fillText(hex, left + slot / 2, 1647)
  })
  ctx.fillStyle = '#969ead'
  ctx.font = '600 26px ' + mono
  ctx.textAlign = 'right'
  ctx.letterSpacing = '5px'
  ctx.fillText('MUSE MOODBOARD', 2336, 1718)
  ctx.restore()
}

export async function boardPng(canvas: HTMLCanvasElement) {
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(data => data ? resolve(data) : reject(new Error('无法编码 PNG，请重试。')), 'image/png')
  })
  return new Uint8Array(await blob.arrayBuffer())
}
