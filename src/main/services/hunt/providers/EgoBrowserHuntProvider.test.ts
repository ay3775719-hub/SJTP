// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { huntPage, huntPageScript } from './huntPage'
import { egoScript, EgoBrowserHuntProvider, parseEgoOutput } from './EgoBrowserHuntProvider'

afterEach(() => {
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it.each([
  ['xiaohongshu', 'https://www.xiaohongshu.com/explore/xhs', 'xhs', '.note-container'],
  ['douyin', 'https://www.douyin.com/video/123', '123', '.xgplayer'],
  ['instagram', 'https://www.instagram.com/reel/ig/', 'ig', 'article']
])('discovers %s post metadata and extracts ordered public image/video sources', (provider, url, key, root) => {
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList)
  document.body.innerHTML =
    '<article><a href="' + url + '"><img alt="title" src="https://cdn.example.com/cover.jpg"></a></article>'
  const params = { provider, limit: 12, action: 'discover' }
  expect(huntPage(params)).toMatchObject({
    results: [{ postKey: key, title: 'title', provider, coverUrl: 'https://cdn.example.com/cover.jpg' }]
  })
  const content =
    '<header><img src="https://cdn.example.com/avatar.jpg"></header><div class="swiper-slide"><img src="https://cdn.example.com/a.jpg"></div>' +
    '<video poster="https://cdn.example.com/p.jpg"><source src="https://cdn.example.com/b.mp4"></video><video src="blob:private"></video>'
  document.body.innerHTML = '<article class="' + root!.slice(1) + '">' + content + '</article>'
  expect(huntPage({ ...params, action: 'detail' })).toMatchObject({
    items: [
      { position: 0, mediaType: 'image', mediaUrl: 'https://cdn.example.com/a.jpg' },
      {
        position: 1,
        mediaType: 'video',
        mediaUrl: 'https://cdn.example.com/b.mp4',
        posterUrl: 'https://cdn.example.com/p.jpg'
      }
    ]
  })
})

it('a visible challenge pauses before carousel interaction', () => {
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList)
  document.body.innerHTML = '<div role="dialog">安全验证</div><article><button aria-label="Next"></button></article>'
  const click = vi.spyOn(HTMLElement.prototype, 'click')
  expect(huntPage({ provider: 'instagram', action: 'detail', advance: true, limit: 8 })).toMatchObject({ paused: true })
  expect(click).not.toHaveBeenCalled()
})

it('keeps navigation input out of the executable text and refuses to spawn when disabled', async () => {
  const url = 'https://example.org/?q=INJECTION_TOKEN'
  const script = egoScript({ action: 'detail', name: 'space', url, limit: 3, provider: 'web' })
  expect(script).not.toContain('INJECTION_TOKEN')
  expect(script).toContain('task.handOff()')
  expect(script).toContain('task.finish({keep:[]})')
  await expect(
    new EgoBrowserHuntProvider(true).fetchGroupByUrl({
      provider: 'web',
      pageUrl: url,
      limit: 3,
      taskId: 'test',
      signal: new AbortController().signal
    })
  ).rejects.toThrow(/ego-browser/)
})

it('reads tagged UTF-8 payloads on Windows stderr and stdout without treating diagnostics as results', () => {
  const payload = 'MUSE_HUNT:{"title":"山和海"}\r\n[56 "Muse-Hunt" ready: p1 "山和海"]\r\n'
  expect(parseEgoOutput(0, '', payload)).toEqual({ title: '山和海' })
  expect(parseEgoOutput(0, payload, 'diagnostics')).toEqual({ title: '山和海' })
  expect(() => parseEgoOutput(1, '', payload)).toThrow()
  expect(() => parseEgoOutput(0, '', 'no results')).toThrow()
  expect(() => parseEgoOutput(0, payload, payload)).toThrow()
})

function detail(provider: string) {
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList)
  document.body.innerHTML =
    '<div class="xgplayer note-slider"><img src="https://example.com/poster.jpg"><video src="blob:https://example.com/opaque"></video></div>'
  return () => huntPage({ provider, action: 'detail', limit: 12 })
}

it('extracts an XHS MSE video from the selected note and supports originVideoKey', () => {
  const read = detail('xiaohongshu')
  const video = {
    media: { stream: { h264: [{ masterUrl: 'https://sns-video-bd.xhscdn.com/real.mp4' }] } },
    originVideoKey: 'folder/video.mp4'
  }
  vi.stubGlobal('__INITIAL_STATE__', {
    note: {
      currentNoteId: 'active',
      noteDetailMap: {
        other: { note: { video: { originVideoKey: 'wrong' } } },
        active: { note: { video } }
      }
    }
  })
  expect(read()).toMatchObject({ items: [{ mediaType: 'video', mediaUrl: 'https://sns-video-bd.xhscdn.com/real.mp4' }] })
  video.media.stream.h264.length = 0
  expect(read()).toMatchObject({
    items: [{ mediaType: 'video', mediaUrl: 'https://sns-video-bd.xhscdn.com/folder/video.mp4' }]
  })
})

it('resolves Douyin blob players via player config, router data, render data or resource timing without executing page data', () => {
  const read = detail('douyin')
  const video = document.querySelector('video')!
  const url = 'https://v.douyinvod.com/video/tos/123?mime_type=video_mp4'
  const expected = { items: [{ mediaType: 'video', mediaUrl: url }] }
  Object.assign(video, { player: { config: { url: [{ src: url }] } } })
  expect(read()).toMatchObject(expected)
  Object.assign(video, { player: undefined })
  const state = { loaderData: { post: { video: { play_addr: { url_list: [url] } } } } }
  vi.stubGlobal('_ROUTER_DATA', state)
  expect(read()).toMatchObject(expected)
  vi.stubGlobal('_ROUTER_DATA', undefined)
  const render = document.createElement('script')
  render.id = 'RENDER_DATA'
  render.type = 'application/json'
  render.textContent = encodeURIComponent(JSON.stringify(state))
  document.body.append(render)
  expect(read()).toMatchObject(expected)
  render.textContent = 'throw Error("not JSON")'
  vi.stubGlobal('performance', {
    getEntriesByType: () => [
      { name: url },
      { name: 'https://v.douyinvod.com/audio.m4a' },
      { name: 'https://v.douyinvod.com/segment.m4s' }
    ]
  })
  expect(read()).toMatchObject(expected)
  vi.stubGlobal('performance', { getEntriesByType: () => [] })
  expect(read()).toMatchObject({ items: [] })
})

it('the serialized page callback resolves signed media without references to the Node module', () => {
  detail('xiaohongshu')
  const url = 'https://sns-video-bd.xhscdn.com/tos/clip.mp4?expires=123&sign=opaque'
  vi.stubGlobal('__INITIAL_STATE__', {
    note: {
      currentNoteId: 'test',
      noteDetailMap: {
        test: { note: { video: { media: { stream: { h265: [{ masterUrl: url }] } } } } }
      }
    }
  })
  const inspect = window.eval('(' + huntPageScript() + ')')
  expect(inspect({ provider: 'xiaohongshu', action: 'detail', limit: 1 })).toMatchObject({
    items: [{ mediaType: 'video', mediaUrl: url }]
  })
})

it('reads non-anchor Douyin waterfall cards, nested wrapper IDs and RENDER_DATA at browser precision', () => {
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList)
  document.body.innerHTML =
    '<div id="waterfall_item_9876543210987654321"><img src="https://cdn.example/x.jpg"><span class="title">山</span><span data-e2e="like-count">1.2万</span></div><div data-e2e="search-card-wrapper"><div data-aweme-id="222" data-type="note"><span class="count">800+</span></div></div>'
  const script = document.createElement('script')
  script.type = 'application/json'
  script.id = 'RENDER_DATA'
  script.textContent = encodeURIComponent(
    JSON.stringify({
      data: [
        {
          aweme_info: {
            aweme_id: '333',
            desc: '海',
            author: { nickname: '甲' },
            statistics: { digg_count: 766, collect_count: 390 },
            video: { cover: { url_list: ['https://cdn.example/y.jpg'] } }
          }
        }
      ]
    })
  )
  document.body.append(script)
  const inspect = Function('return (' + huntPageScript() + ')')()
  expect(inspect({ action: 'discover', provider: 'douyin', limit: 10 }).results).toMatchObject([
    { pageUrl: 'https://www.douyin.com/video/9876543210987654321', title: '山', likes: 12000 },
    { pageUrl: 'https://www.douyin.com/note/222', likes: 800 },
    { postKey: '333', author: '甲', title: '海', likes: 766, collections: 390, coverUrl: 'https://cdn.example/y.jpg' }
  ])
})
it('parses visible Xiaohongshu likes and preserves an unknown count', () => {
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList)
  document.body.innerHTML =
    '<section class="note-item"><a href="https://www.xiaohongshu.com/explore/a"></a><span class="like-wrapper"><span class="count">1.2万</span></span></section><a href="https://www.xiaohongshu.com/explore/b"></a>'
  const { results } = huntPage({ action: 'discover', provider: 'xiaohongshu', limit: 2 })
  expect(results?.map((r) => r.likes)).toEqual([12000, undefined])
})

it.for(['image', 'all', 'video'] as const)('uses the correct Douyin search tab for %s', async (mediaFilter) => {
  const provider = new EgoBrowserHuntProvider(true)
  const run = vi.spyOn(provider as unknown as { run: (input: unknown, command: { url: string }) => Promise<unknown> }, 'run')
    .mockResolvedValue({ result: [] })
  await provider.discoverByKeyword({
    provider: 'douyin', mediaFilter, keyword: '图 文', limit: 10, taskId: 'search', signal: new AbortController().signal
  })
  const url = new URL(run.mock.calls[0]![1].url)
  expect(url.searchParams.get('type')).toBe(mediaFilter === 'video' ? 'video' : 'general')
})

it('counts only matching slides against the ego-browser detail limit', () => {
  document.body.innerHTML = '<article><video src="https://cdn.example.com/v.mp4"></video><img src="https://cdn.example.com/p.jpg"></article>'
  const input = { provider: 'instagram', action: 'detail', limit: 1, mediaFilter: 'image' as const }
  expect(huntPage(input)).toMatchObject({ filtered: true, items: [{ mediaType: 'image', position: 0 }] })
  document.body.querySelector('img')!.remove()
  expect(huntPage(input)).toMatchObject({ filtered: true, items: [] })
})
