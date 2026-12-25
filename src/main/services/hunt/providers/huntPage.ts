import { parseLikes } from './engagement'
import type { HuntDiscovery } from './HuntProvider'
import { resolvePageVideo } from '../../../../../browser-extension/src/videoResolver.js'

// ego-browser serializes the callback, so the shared resolver must travel with it.
// No page or prompt data is included in the script source.
export function huntPageScript() {
  return `input => (${huntPage.toString()})(input, ${resolvePageVideo.toString()}, ${parseLikes.toString()})`
}

export function huntPage(
  input: { provider: string; action: string; limit: number; advance?: boolean; mediaFilter?: 'image' | 'video' | 'all' },
  resolveVideo = resolvePageVideo,
  likesOf = parseLikes
) {
  const { provider, action, limit } = input
  const visible = (el: Element) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden'
  const query = (root: ParentNode, selector: string) => Array.from(root.querySelectorAll<HTMLElement>(selector))
  const text = (el: Element | null) => el?.textContent?.trim() ?? ''
  const overlays = query(
    document,
    '[role="dialog"],[class*="login-modal"],[class*="login-container"],[class*="captcha"],[id*="captcha"],[class*="verify-wrap"],iframe[src*="captcha"]'
  ).filter(visible)
  const body = document.body?.innerText ?? ''
  const blocked =
    /\/(accounts\/login|login|challenge|captcha|verify)(\/|$)/i.test(location.pathname) ||
    overlays.some(
      (el) =>
        /captcha|verify-wrap|login-modal|login-container/i.test(el.className + ' ' + el.id + ' ' + el.getAttribute('src')) ||
        /登录|验证码|安全验证|log in|sign in|verify/i.test(text(el))
    ) ||
    /请完成验证|拖动滑块|访问受限|访问过于频繁|请求过于频繁|网络环境存在风险|登录后查看|请先登录|登录后可见|扫码登录|验证码登录|verify you are human|confirm you're human|log in to continue|access denied|suspicious activity|please wait a few minutes/i.test(
      body
    )
  if (blocked) return { paused: true, pageUrl: location.href }
  if (action === 'auth') return { paused: false }
  const http = (value?: string | null) => {
    if (!value) return undefined
    try {
      const url = new URL(value, location.href)
      return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : undefined
    } catch {
      return undefined
    }
  }
  const src = (el: HTMLImageElement | null) => http(el?.currentSrc || el?.getAttribute('data-src') || el?.src)
  const author = (el: ParentNode) =>
    text(el.querySelector('[data-e2e="user-name"],.author-wrapper .name,.author .name,header a,.username')).slice(0, 200) ||
    undefined
  if (action === 'discover') {
    const selector =
      provider === 'xiaohongshu'
        ? 'a[href*="/explore/"],a[href*="/search_result/"],a[href*="/discovery/item/"]'
        : provider === 'douyin'
          ? 'a[href*="/video/"],a[href*="/note/"],a[href*="modal_id="]'
          : 'a[href*="/p/"],a[href*="/reel/"],a[href*="/reels/"]'
    const found = new Map<string, HuntDiscovery>()
    const cardSelector =
      '[id^="waterfall_item_"],[data-e2e="search-card-wrapper"],[data-aweme-id],[aweme_id],[data-aweme_id]'
    const add = (postKey: string, pageUrl: string, video: boolean, info: Partial<HuntDiscovery>) => {
      const previous = found.get(postKey)
      if (!previous && found.size >= limit) return
      found.set(postKey, {
        provider: provider as HuntDiscovery['provider'],
        pageUrl: previous?.pageUrl ?? pageUrl,
        postKey,
        author: previous?.author || info.author,
        title: (previous?.title || info.title || '').slice(0, 500),
        mediaKind: previous?.mediaKind ?? (video ? 'video' : 'image'),
        coverage: 'unknown',
        coverUrl: previous?.coverUrl ?? info.coverUrl,
        likes: previous?.likes ?? info.likes,
        collections: previous?.collections ?? info.collections,
        publishedAt: previous?.publishedAt ?? info.publishedAt
      })
    }
    for (const el of query(document, provider === 'douyin' ? selector + ',' + cardSelector : selector)) {
      if (!visible(el)) continue
      const card = el.closest('section.note-item,article,li,[data-e2e="search-card-wrapper"],[id^="waterfall_item_"]') ?? el
      const anchor = el.matches(selector) ? el : card.querySelector(selector)
      const href = http(anchor?.getAttribute('href'))
      const url = href ? new URL(href) : null
      const node = el.matches('[data-aweme-id],[aweme_id],[data-aweme_id]')
        ? el
        : card.querySelector('[data-aweme-id],[aweme_id],[data-aweme_id]')
      const id =
        card.id.match(/^waterfall_item_(\d+)/)?.[1] ??
        node?.getAttribute('data-aweme-id') ??
        node?.getAttribute('aweme_id') ??
        node?.getAttribute('data-aweme_id')
      const postKey =
        url?.pathname.match(/\/(?:explore|search_result|discovery\/item|video|note|p|reels?)\/([\w-]+)/)?.[1] ||
        url?.searchParams.get('modal_id') ||
        (provider === 'douyin' && id && /^\d+$/.test(id) ? id : null)
      if (!postKey) continue
      const image = anchor?.querySelector('img') ?? card.querySelector('img')
      const note =
        !!card.querySelector('[data-e2e*="image-group"],[data-e2e*="note"],[data-type="note"],.swiper-slide') ||
        card.matches('[data-type="note"]') ||
        text(card).includes('图文')
      const video = href
        ? !!card.querySelector('video,.play-icon,[aria-label*="Reel"]') || /\/(video|reels?)\//.test(url!.pathname)
        : !note
      const pageUrl = href ?? 'https://www.douyin.com/' + (video ? 'video/' : 'note/') + postKey
      const date =
        card.querySelector('time')?.getAttribute('datetime') || text(card.querySelector('.date,[data-e2e="publish-time"]'))
      // Xiaohongshu's 24-hex note identifiers carry the same timestamp used by OpenCLI.
      const noteTime =
        provider === 'xiaohongshu' && /^[a-f0-9]{24}$/i.test(postKey) ? parseInt(postKey.slice(0, 8), 16) * 1000 : 0
      const likes = card.querySelector(
        '.like-wrapper .count,[data-e2e*="like-count"],[data-e2e="video-like"],[data-e2e*="digg"],.like-count,.count'
      )
      add(postKey, pageUrl, video, {
        author: author(card),
        title:
          text(card.querySelector('.title,[data-e2e="video-desc"],[data-e2e="search-card-desc"]')) ||
          image?.alt ||
          text(anchor ?? card),
        likes: likesOf(text(likes) || likes?.getAttribute('aria-label')),
        collections: likesOf(text(card.querySelector('[data-e2e*="collect-count"],.collect-wrapper .count'))),
        coverUrl: src(image) ?? http(card.querySelector('video')?.poster),
        publishedAt: /^\d{4}[-/]\d\d?[-/]\d\d?/.test(date)
          ? date.slice(0, 32)
          : noteTime >= 1e12 && noteTime <= Date.now()
            ? new Date(noteTime).toISOString()
            : undefined
      })
    }
    if (provider === 'douyin') {
      // Inspect bounded JSON data only. Preserve long numeric IDs when decoding embedded JSON.
      const state = window as unknown as Record<string, unknown>
      const pending: unknown[] = [state._ROUTER_DATA, state.RENDER_DATA, document.getElementById('RENDER_DATA')?.textContent]
      const visited = new Set<object>()
      for (let n = 0; n < pending.length && n < 12000; n++) {
        let raw = pending[n]
        if (typeof raw === 'string' && n < 3 && raw.length <= 8000000) {
          try {
            const json = raw.trim().startsWith('%') ? decodeURIComponent(raw) : raw
            raw = JSON.parse(json.replace(/("aweme_id"\s*:\s*)(\d{16,})/g, '$1"$2"'))
          } catch {
            continue
          }
        }
        if (!raw || typeof raw !== 'object' || visited.has(raw)) continue
        visited.add(raw)
        const entry = raw as {
          aweme_id?: number | string
          desc?: string
          statistics?: { digg_count?: number; collect_count?: number }
          author?: { nickname?: string }
          video?: { cover?: { url_list?: string[] } }
          images?: { url_list?: string[] }[]
          create_time?: number
        }
        const id = String(entry.aweme_id ?? '')
        if (
          /^\d+$/.test(id) &&
          (typeof entry.aweme_id === 'string' || Number.isSafeInteger(entry.aweme_id)) &&
          (entry.video || entry.images || entry.desc || entry.statistics)
        ) {
          const note = !!entry.images?.length
          const date = Number(entry.create_time) * 1000
          add(id, 'https://www.douyin.com/' + (note ? 'note/' : 'video/') + id, !note, {
            author: typeof entry.author?.nickname === 'string' ? entry.author.nickname.slice(0, 200) : undefined,
            title: typeof entry.desc === 'string' ? entry.desc : '',
            likes: likesOf(entry.statistics?.digg_count),
            collections: likesOf(entry.statistics?.collect_count),
            coverUrl: http(entry.images?.[0]?.url_list?.[0] ?? entry.video?.cover?.url_list?.[0]),
            publishedAt: date > 0 && date < 1e13 ? new Date(date).toISOString() : undefined
          })
        }
        for (const child of Object.values(raw)) {
          if (pending.length >= 12000) break
          if (child && typeof child === 'object') pending.push(child)
        }
      }
    }
    const results = Array.from(found.values())
    return { results }
  }
  const selectors: Record<string, string> = {
    xiaohongshu: '#noteContainer,.note-container,.note-detail-mask,.note-slider,.swiper',
    douyin: '[data-e2e="video-detail"],[data-e2e="feed-active-video"],[data-e2e="video-player"],.xgplayer',
    instagram: '[role="dialog"] article,article,[role="dialog"]',
    web: 'article,main'
  }
  const root = query(document, selectors[provider]!).find(visible) ?? document.querySelector('main') ?? document.body
  const selectorsMedia =
    provider === 'xiaohongshu'
      ? '.swiper-slide img,.note-slider img,.carousel img,.swiper-slide video,video'
      : provider === 'douyin'
        ? 'video,.swiper-slide img,[class*="picture"] img,[class*="slide"] img,[data-e2e*="image"] img'
        : 'img,video'
  const nodes = query(root, selectorsMedia).filter(
    (node) =>
      !node.closest('header,nav,aside,[class*="avatar"],[class*="comment"],[class*="recommend"],.swiper-slide-duplicate')
  )
  const singleVideo = nodes.filter((node) => node instanceof HTMLVideoElement).length === 1
  const items = []
  let filtered = false
  const seen = new Set()
  for (const node of nodes) {
    const video = node instanceof HTMLVideoElement
    const el = node as HTMLImageElement
    if (
      !video &&
      ((el.naturalWidth && el.naturalWidth < 120) ||
        el.closest('li,.swiper-slide,.xgplayer,.player-container,[data-e2e="video-player"]')?.querySelector('video'))
    )
      continue
    const resolved = video ? resolveVideo({ provider, allowFallback: singleVideo }, node) : undefined
    const mediaUrl = video ? http(resolved?.mediaUrl) : src(el)
    if (!mediaUrl || seen.has(mediaUrl)) continue
    seen.add(mediaUrl)
    const mediaType = video ? 'video' : 'image'
    if (input.mediaFilter && input.mediaFilter !== 'all' && mediaType !== input.mediaFilter) {
      filtered = true
      continue
    }
    items.push({
      position: items.length,
      mediaUrl,
      mediaType,
      posterUrl: video ? (http(node.poster) ?? http(resolved?.posterUrl)) : undefined,
      width: (video ? node.videoWidth : el.naturalWidth) || undefined,
      height: (video ? node.videoHeight : el.naturalHeight) || undefined
    })
    if (items.length >= limit) break
  }
  const next = query(
    root,
    'button[aria-label="Next"],button[aria-label="下一步"],button[aria-label="下一张"],.swiper-button-next,button._al47'
  ).find((el) => visible(el) && !el.matches('[disabled],[aria-disabled="true"],.swiper-button-disabled'))
  const total =
    query(root, '.swiper-pagination-bullet').length ||
    Number(text(root.querySelector('.swiper-pagination-total'))) ||
    undefined
  if (input.advance && next) next.click()
  return {
    items,
    filtered,
    next: Boolean(next),
    expectedCount: total,
    author: author(root),
    title: (text(root.querySelector('#detail-title,h1')) || document.title).slice(0, 500),
    note: text(root.querySelector('#detail-desc,[data-e2e="video-desc"],h1')).slice(0, 5000)
  }
}
