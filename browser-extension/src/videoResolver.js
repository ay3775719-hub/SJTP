// Serialized both by chrome.scripting and by the fixed ego-browser driver.
// Keep every dependency local. Never execute site scripts or fetch media here.
export function resolvePageVideo({ provider, pageUrl, source, allowFallback = true }, target) {
  if (pageUrl && location.href !== pageUrl) return { changed: true }
  const base = new URL(location.href)
  function http(value) {
    if (typeof value !== 'string' || value.length > 8192 || !/^(?:https?:)?\/\//i.test(value)) return
    try {
      const url = new URL(value, base)
      if (!url.username && !url.password && /^https?:$/.test(url.protocol)) return url.href
    } catch {
      /* invalid site data */
    }
  }
  function media(value) {
    const url = http(value)
    if (
      url &&
      !/mime[_-]?type=audio|(?:^|[/?_.&=-])(?:audio|init|segment|chunk|frag)(?:[/?_.&=-]|\d|$)|\.(?:m4s|m4a|mp3|aac|ts|m3u8|mpd|jpg|png|webp)(?:[?#]|$)/i.test(
        url
      )
    )
      return url
  }
  function first(data, depth = 0) {
    if (!data || depth > 4) return
    if (typeof data === 'string') return media(data)
    const list = Array.isArray(data) ? data : [data.url, data.src, data.url_list, data.urlList]
    for (const entry of list.slice(0, 20)) {
      const url = first(entry, depth + 1)
      if (url) return url
    }
  }
  const videos = target
    ? [target]
    : Array.from(document.querySelectorAll('video')).filter((v) => !v.closest('header,nav,aside'))
  const exact = source && videos.find((v) => v.currentSrc === source || v.src === source)
  const visible = videos.filter((v) => {
    const r = v.getBoundingClientRect()
    return (
      r.width &&
      r.height &&
      r.bottom > 0 &&
      r.right > 0 &&
      r.top < innerHeight &&
      r.left < innerWidth &&
      getComputedStyle(v).visibility !== 'hidden'
    )
  })
  const video = target || exact || (allowFallback && (visible.length === 1 ? visible[0] : videos.length === 1 && videos[0]))
  let posterUrl = http(video?.poster)
  if (video) {
    const direct = first([video.currentSrc, video.src, ...Array.from(video.querySelectorAll('source'), (s) => s.src)])
    if (direct) return { mediaUrl: direct, posterUrl }
    for (const player of [video.player, video.__xgplayer__]) {
      const url = first([player?.config?.url, player?.config?.src, player?.url, player?.src])
      if (url) return { mediaUrl: url, posterUrl: posterUrl || http(player?.config?.poster) }
    }
  }
  // Global state and Resource Timing cannot identify a particular carousel
  // slot when several videos share the same document.
  if (!allowFallback) return { posterUrl }
  if (provider === 'xiaohongshu') {
    const store = window.__INITIAL_STATE__?.note
    const map = store?.noteDetailMap
    const id = base.pathname.match(/\/(?:explore|discovery\/item|search_result)\/([\w-]+)/)?.[1] || store?.currentNoteId
    const entry = id ? map?.[id] : map && Object.keys(map).length === 1 ? Object.values(map)[0] : null
    const note = entry?.note || entry
    const info = note?.video
    const stream = info?.media?.stream
    posterUrl ||= http(note?.imageList?.[0]?.urlDefault) || http(note?.imageList?.[0]?.url) || http(info?.cover?.url)
    for (const codec of ['h264', 'h265']) {
      const variants = stream?.[codec]
      if (!Array.isArray(variants)) continue
      for (const variant of variants.slice(0, 12)) {
        const url = first([variant?.masterUrl, variant?.backupUrls])
        if (url) return { mediaUrl: url, posterUrl }
      }
    }
    const key = info?.originVideoKey || info?.consumer?.originVideoKey || info?.media?.video?.originVideoKey
    if (typeof key === 'string' && /^\/?[\w./-]+$/.test(key) && !key.includes('..')) {
      const url = media('https://sns-video-bd.xhscdn.com/' + key.replace(/^\//, ''))
      if (url) return { mediaUrl: url, posterUrl }
    }
  }
  if (provider === 'douyin') {
    const id = base.searchParams.get('modal_id') || base.pathname.match(/\/video\/(\d+)/)?.[1]
    const decode = (value) => {
      if (typeof value !== 'string') return value
      if (value.length > 8000000) return
      try {
        return JSON.parse(value)
      } catch {
        try {
          return JSON.parse(decodeURIComponent(value))
        } catch {
          return
        }
      }
    }
    const queue = [window._ROUTER_DATA, window.RENDER_DATA, document.getElementById('RENDER_DATA')?.textContent].map(
      (value) => [decode(value), false]
    )
    const seen = new Set()
    let fallback
    for (let i = 0; i < queue.length; i++) {
      const [node, inherited] = queue[i]
      if (!node || typeof node !== 'object' || seen.has(node)) continue
      seen.add(node)
      const key = node.aweme_id ?? node.awemeId ?? node.item_id ?? node.itemId
      if (id && key != null && String(key) !== id) continue
      const matched = inherited || Boolean(id && key != null)
      const url = first(node.play_addr || node.playAddr)
      if (url) {
        const result = {
          mediaUrl: url,
          posterUrl: posterUrl || http(node.cover?.url_list?.[0]) || http(node.cover?.urlList?.[0])
        }
        if (matched || !id) return result
        fallback ||= result
      }
      for (const name of Object.keys(node)) {
        if (queue.length >= 5000) break
        const child = node[name]
        if (child && typeof child === 'object') queue.push([child, matched])
      }
    }
    if (fallback) return fallback
  }
  const entries = performance.getEntriesByType?.('resource') || []
  for (const entry of entries.slice(-250).reverse()) {
    if (entry.encodedBodySize > 0 && entry.encodedBodySize < 50000) continue
    const url = media(entry.name)
    if (!url) continue
    const { hostname, pathname } = new URL(url)
    const file = /\.(mp4|webm|mov)$/i.test(pathname)
    const xhs = /(^|\.)xhscdn\.com$/i.test(hostname) && (/video/i.test(hostname + pathname) || file)
    const douyin = /(^|\.)douyinvod\.com$/i.test(hostname) || /\/video\/tos|mime_type=video_mp4/i.test(url)
    if (provider === 'xiaohongshu' ? xhs : provider === 'douyin' ? douyin : file) return { mediaUrl: url, posterUrl }
  }
  return { posterUrl }
}
