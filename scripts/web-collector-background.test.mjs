import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'

async function loadWorker(t, chrome) {
  globalThis.chrome = chrome
  t.after(() => { delete globalThis.chrome })
  t.mock.timers.enable({apis:['setTimeout']})
  await import('../browser-extension/src/background.js?test=' + crypto.randomUUID())
}

test('group items retain the existing native protocol and only show one final result', async (t) => {
  let listener
  const nativeRequests = []
  const toasts = []
  const badges = []
  const chrome = {
    contextMenus: { onClicked: { addListener() {} }, remove(_id, callback) { callback() }, create() {} },
    tabs: { create: async () => undefined },
    runtime: {
      onInstalled: { addListener() {} }, onStartup: { addListener() {} },
      onMessage: { addListener(callback) { listener = callback } },
      getManifest: () => ({ version: '0.4.0' }), lastError: null,
      sendNativeMessage(_host, envelope, callback) {
        nativeRequests.push(envelope)
        callback({ status: nativeRequests.length === 2 ? 'already_collected' : 'saved' })
      }
    },
    storage: { local: { set: async () => undefined } },
    action: {
      setBadgeBackgroundColor: async () => undefined,
      setBadgeText: async ({ text }) => { badges.push(text) },
      setTitle: async () => undefined
    },
    scripting: { executeScript: async (request) => { toasts.push(request) } }
  }
  await loadWorker(t, chrome)
  const tab = { id: 3, url: 'https://www.instagram.com/p/post/', title: 'post' }
  const send = (message) => new Promise((resolve) => {
    assert.equal(listener(message, { tab }, resolve), true)
  })
  const base = { pageUrl: tab.url, collectedAt: new Date().toISOString(), extensionVersion: '0.4.0' }
  const first = await send({ type: 'collect_group_image', payload: { ...base, imageUrl: 'https://cdn.example.com/a.jpg' } })
  const second = await send({ type: 'collect_group_image', payload: { ...base, imageUrl: 'https://cdn.example.com/b.jpg' } })
  assert.equal(first.status, 'saved')
  assert.equal(second.status, 'already_collected')
  assert.equal(toasts.length, 0)
  assert.equal(badges.length, 0)
  assert.deepEqual(nativeRequests.map((item) => item.type), ['collect_image', 'collect_image'])
  assert.ok(nativeRequests.every((item) => item.payload.pageUrl === tab.url))
  assert.ok(nativeRequests.every((item) => item.payload.domain === 'www.instagram.com'))

  await send({ type: 'collect_group_complete', summary: '整组：保存 1 张，已存在 1 张，失败 0 张', failed: 0 })
  assert.equal(toasts.length, 1)
  assert.deepEqual(badges, ['✓'])
})

const xhs = 'https://www.xiaohongshu.com/explore/current'
const douyin = 'https://www.douyin.com/video/731'
const clip = 'https://v.douyinvod.com/video/tos/clip?mime_type=video_mp4'
const retry = '暂未解析到该视频直链，请先播放 1 秒后重试'
async function worker(t, pageUrl) {
  const { window } = new JSDOM('<video src="blob:' + pageUrl + '/opaque"></video>', {
    url: pageUrl,
    runScripts: 'outside-only'
  })
  t.after(() => window.close())
  const hooks = {},
    sent = [],
    worlds = []
  const event = (name) => ({
    addListener(fn, filter, extra) {
      hooks[name] = fn
      if (filter) hooks.filter = { filter, extra }
    }
  })
  const chrome = {
    tabs: { onRemoved: event('removed'), onUpdated: event('updated') },
    webRequest: { onResponseStarted: event('response') },
    contextMenus: { onClicked: event('clicked') },
    runtime: {
      onInstalled: event('install'),
      onStartup: event('startup'),
      onMessage: event('message'),
      sendNativeMessage(_host, envelope, reply) {
        if (envelope.type === 'status') return reply({ available: true, protocolVersion: 2 })
        sent.push(envelope)
        reply({ accepted: true, taskId: 'task', groupId: 'group', itemCount: envelope.payload.items.length })
      }
    },
    scripting: {
      async executeScript({ world, target, func, args = [] }) {
        if (world !== 'MAIN') return []
        worlds.push(target.tabId)
        const run = window.eval('(' + func.toString() + ')')
        return [{ result: run(...args) }]
      }
    }
  }
  await loadWorker(t, chrome)
  const submit = (
    tabId = 3,
    items = [{ position: 0, mediaType: 'video', mediaUrl: window.document.querySelector('video').src }]
  ) =>
    new Promise((resolve) =>
      hooks.message(
        {
          type: 'submit_group',
          payload: {
            provider: pageUrl === xhs ? 'xiaohongshu' : pageUrl === douyin ? 'douyin' : 'instagram',
            postKey: pageUrl.split('/').pop(),
            pageUrl,
            title: '',
            coverage: 'complete',
            items
          }
        },
        { tab: { id: tabId, url: pageUrl }, frameId: 0 },
        resolve
      )
    )
  const response = (url, size, mime = 'application/octet-stream', options = {}) =>
    hooks.response({
      url,
      tabId: 3,
      frameId: 0,
      type: 'xmlhttprequest',
      statusCode: 200,
      responseHeaders: [
        { name: 'Content-Type', value: mime },
        { name: 'Content-Length', value: String(size) }
      ],
      ...options
    })
  return { window, hooks, submit, sent, worlds, response }
}
test('manifest grants read-only webRequest and no cookies or blocking access', () => {
  const { permissions } = JSON.parse(readFileSync(new URL('../browser-extension/manifest.json', import.meta.url), 'utf8'))
  assert.ok(permissions.includes('webRequest'))
  assert.ok(!permissions.includes('cookies') && !permissions.includes('webRequestBlocking'))
})

test('MAIN resolves only the selected XHS note and preserves a mixed group', async (t) => {
  const { window, submit, sent, worlds } = await worker(t, xhs)
  const url = 'https://sns-video-bd.xhscdn.com/current.mp4'
  const poster = 'https://img.xhscdn.com/cover.jpg'
  window.__INITIAL_STATE__ = {
    note: {
      currentNoteId: 'other',
      noteDetailMap: {
        other: { note: { video: { originVideoKey: 'wrong.mp4' } } },
        current: {
          note: {
            video: { media: { stream: { h264: [{ masterUrl: 'blob:invalid', backupUrls: [url] }] } } },
            imageList: [{ urlDefault: poster }]
          }
        }
      }
    }
  }
  const image = { position: 0, mediaType: 'image', mediaUrl: 'https://img.example.org/p.jpg' }
  assert.ok((await submit(3, [image, { position: 1, mediaType: 'video', mediaUrl: 'blob:' + xhs + '/opaque' }])).accepted)
  assert.deepEqual(worlds, [3])
  assert.deepEqual(sent[0].payload.items, [image, { position: 1, mediaType: 'video', mediaUrl: url, posterUrl: poster }])
})
test('Douyin selects current aweme from encoded render data, xgplayer and recent performance entries', async (t) => {
  const { window, submit, sent } = await worker(t, douyin)
  const script = window.document.createElement('script')
  script.id = 'RENDER_DATA'
  script.textContent = encodeURIComponent(
    JSON.stringify({
      list: [
        { aweme_id: '32', video: { play_addr: { url_list: ['https://bad.example/wrong.mp4'] } } },
        { aweme_id: '731', video: { play_addr: { url_list: [clip] } } }
      ]
    })
  )
  window.document.body.append(script)
  assert.ok((await submit()).accepted)
  assert.equal(sent[0].payload.items[0].mediaUrl, clip)
  script.remove()
  const video = window.document.querySelector('video')
  video.__xgplayer__ = { config: { url: [{ src: 'https://v.douyinvod.com/player.mp4' }] } }
  assert.ok((await submit()).accepted)
  assert.equal(sent[1].payload.items[0].mediaUrl, 'https://v.douyinvod.com/player.mp4')
  delete video.__xgplayer__
  window.performance.getEntriesByType = () => [
    { name: clip },
    { name: clip + '.m4s', transferSize: 1000 },
    { name: 'https://v.douyinvod.com/init.m4s' }
  ]
  assert.ok((await submit()).accepted)
  assert.equal(sent[2].payload.items[0].mediaUrl, clip)
})
test('passive cache is per tab, clears on navigation/close and rejects audio, fragments, tiny and failed responses', async (t) => {
  const { hooks, submit, sent, response } = await worker(t, douyin)
  assert.deepEqual(hooks.filter.filter.types.sort(), ['media', 'other', 'xmlhttprequest'])
  assert.deepEqual(hooks.filter.extra, ['responseHeaders'])
  response(clip, 2500000)
  response('https://v.douyinvod.com/low.mp4', 100000)
  response('https://v.douyinvod.com/part.mp4', 1500, 'video/mp4')
  response('https://v.douyinvod.com/av?mime_type=audio_mp4', 3000000)
  response('https://v.douyinvod.com/frag.m4s', 3000000, 'video/mp4')
  response('https://v.douyinvod.com/fail', 3000000, 'video/mp4', { statusCode: 403 })
  assert.equal((await submit(4)).message, retry)
  assert.ok((await submit()).accepted)
  assert.equal(sent[0].payload.items[0].mediaUrl, clip)
  hooks.updated(3, { url: 'https://www.douyin.com/video/new' })
  assert.equal((await submit()).message, retry)
  response('https://media.example.org/no-ext', 500000, 'video/webm')
  assert.ok((await submit()).accepted)
  hooks.removed(3)
  assert.equal((await submit()).message, retry)
  assert.equal(sent.length, 2)
  assert.doesNotMatch(JSON.stringify(sent), /blob:/)
})
test('unresolved media never leaves the extension, including ambiguous multiple videos', async (t) => {
  const { submit, sent, response, window } = await worker(t, 'https://www.instagram.com/reel/abc')
  window.performance.getEntriesByType = () => [
    { name: 'https://cdninstagram.com/encrypted.m3u8' },
    { name: 'https://cdninstagram.com/audio.m4a' }
  ]
  assert.equal((await submit()).message, retry)
  response('https://s.cdninstagram.com/one.mp4', 950000, 'video/mp4')
  assert.equal(
    (
      await submit(
        3,
        ['blob:first', 'blob:second'].map((mediaUrl, position) => ({ position, mediaType: 'video', mediaUrl }))
      )
    ).message,
    retry
  )
  assert.equal(sent.length, 0)
})

test('prefers current XHS note over a previous timing hint and removes private resolver fields', async (t) => {
  const { window, submit, sent } = await worker(t, xhs)
  const master = 'https://sns-video-bd.xhscdn.com/selected.mp4'
  window.__INITIAL_STATE__ = {
    note: { noteDetailMap: { current: { note: { video: { media: { stream: { h264: [{ masterUrl: master }] } } } } } } }
  }
  const item = {
    position: 0,
    mediaType: 'video',
    mediaUrl: 'https://sns-video-bd.xhscdn.com/other.mp4',
    videoSource: 'blob:' + xhs + '/opaque',
    needsVideoUrlResolve: true,
    posterUrl: 'blob:private'
  }
  assert.ok((await submit(3, [item])).accepted)
  assert.deepEqual(sent[0].payload.items, [{ position: 0, mediaType: 'video', mediaUrl: master }])
})

test('unloaded page slots cannot silently use a neighboring post or another frame', async (t) => {
  const { window, submit, sent, response } = await worker(t, xhs)
  window.__INITIAL_STATE__ = {
    note: { currentNoteId: 'other', noteDetailMap: { other: { note: { video: { originVideoKey: 'wrong.mp4' } } } } }
  }
  response('https://sns-video-bd.xhscdn.com/other.mp4', 600000, 'video/mp4', { frameId: 2 })
  assert.equal((await submit()).message, retry)
  assert.equal(sent.length, 0)
})
test('MAIN resolves an Instagram video from a complete resource and ignores audio initialization', async (t) => {
  const { window, submit, sent } = await worker(t, 'https://www.instagram.com/reel/abc')
  const url = 'https://s.cdninstagram.com/post.mp4?dl=1'
  window.performance.getEntriesByType = () => [
    { name: url },
    { name: 'https://s.cdninstagram.com/audio.mp4' },
    { name: 'https://s.cdninstagram.com/init.mp4' }
  ]
  assert.ok((await submit()).accepted)
  assert.equal(sent[0].payload.items[0].mediaUrl, url)
})
