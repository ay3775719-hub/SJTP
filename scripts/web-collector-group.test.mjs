import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'

const source = readFileSync(new URL('../browser-extension/src/content/imageContextMenu.js', import.meta.url), 'utf8')
const images = ['https://cdn.example.com/first.jpg', 'https://cdn.example.com/second.jpg', 'https://cdn.example.com/third.jpg']

function setup(t, { site = 'instagram', initial = 0, failureAt = -1, cssIcons = false, nesting = 0 } = {}) {
  const url = site === 'douyin' ? 'https://www.douyin.com/video/731' : site === 'instagram' ? 'https://www.instagram.com/p/example/' : 'https://www.xiaohongshu.com/explore/example'
  const next = cssIcons ? '<button data-direction="next" class="_afxw _al46 _al47"><div class="_9zm2"></div></button>'
    : site === 'instagram' ? '<button data-direction="next" aria-label="Next">next</button>' : '<button data-direction="next" class="swiper-button-next">next</button>'
  const previous = cssIcons ? '<button data-direction="previous" class="_afxw _al46 _al48"><div class="_9zm0"></div></button>'
    : site === 'instagram' ? '<button data-direction="previous" aria-label="Previous">prev</button>' : '<button data-direction="previous" class="swiper-button-prev">prev</button>'
  const photoMarkup = `${'<div>'.repeat(nesting)}<img id="photo" src="${images[initial]}">${'</div>'.repeat(nesting)}`
  const dom = new JSDOM(`<!doctype html><article id="post"><img id="avatar" src="https://cdn.example.com/avatar.jpg">${photoMarkup}${previous}${next}</article><article id="unrelated"><img src="https://cdn.example.com/unrelated.jpg"></article>`, {
    url, runScripts: 'outside-only', pretendToBeVisual: true
  })
  t.after(() => dom.window.close())
  const { window } = dom
  const { document } = window
  const photo = document.querySelector('#photo')
  const avatar = document.querySelector('#avatar')
  const nextButton = document.querySelector('[data-direction="next"]')
  const previousButton = document.querySelector('[data-direction="previous"]')
  nextButton.getBoundingClientRect = () => ({ left: 460, right: 490, top: 285, bottom: 315, width: 30, height: 30 })
  previousButton.getBoundingClientRect = () => ({ left: 110, right: 140, top: 285, bottom: 315, width: 30, height: 30 })
  let index = initial
  let moves = 0
  const update = () => {
    photo.src = images[index]
    nextButton.disabled = index === images.length - 1
    previousButton.disabled = index === 0
    moves++
  }
  nextButton.onclick = () => { if (index < images.length - 1) { index++; update() } }
  previousButton.onclick = () => { if (index > 0) { index--; update() } }
  update()
  for (const image of [photo, avatar]) {
    Object.defineProperties(image, { naturalWidth: { value: 500 }, naturalHeight: { value: 500 } })
    image.getBoundingClientRect = () => image === photo
      ? { left: 100, right: 500, top: 100, bottom: 500, width: 400, height: 400 }
      : { left: 530, right: 570, top: 100, bottom: 140, width: 40, height: 40 }
  }
  const messages = []
  window.chrome = { runtime: {
    onMessage: { addListener() {} }, getManifest: () => ({ version: 'test' }),
    sendMessage: async (message) => {
      messages.push(message)
      if (message.type === 'collect_group_image') return message.payload.imageUrl === images[failureAt]
        ? { ok: false, status: 'download_failed' } : { ok: true, status: 'saved' }
      return { ok: true, status: 'saved' }
    }
  } }
  document.elementsFromPoint = () => [photo]
  document.elementFromPoint = () => photo
  window.eval(source)
  return {
    window, document, photo, messages, get index() { return index }, get moves() { return moves },
    carousel: () => window.eval('findCarousel(document.querySelector("#photo"))'),
    payload: () => window.eval('buildPayload(document.querySelector("#photo").src, "", 500, 500)'),
    read: () => window.eval('readCarousel(findCarousel(document.querySelector("#photo")), buildPayload(document.querySelector("#photo").src, "", 500, 500))')
  }
}

test('Instagram carousel reads every slide in order, stays within the post, and returns to the original slide', async (t) => {
  const h = setup(t, { initial: 1 })
  assert.ok(h.carousel())
  const result = await h.read()
  assert.deepEqual(Array.from(result.payloads, (payload) => payload.imageUrl), images)
  assert.ok(result.payloads.every((payload) => payload.pageUrl === 'https://www.instagram.com/p/example/'))
  assert.equal(result.incomplete, false)
  assert.equal(h.index, 1)
  assert.ok(h.moves >= 4)
})

test('Instagram carousel controls with labels on their SVG icons are recognized', async (t) => {
  const h = setup(t)
  for (const label of ['Next', 'Previous']) {
    const button = h.document.querySelector(`[aria-label="${label}"]`)
    button.removeAttribute('aria-label')
    button.innerHTML = `<svg aria-label="${label}"></svg>`
  }
  assert.ok(h.carousel())
  const result = await h.read()
  assert.deepEqual(Array.from(result.payloads, (payload) => payload.imageUrl), images)
})

test('Instagram CSS-only arrows show the group action and collect every slide', async (t) => {
  const h = setup(t, { cssIcons: true, initial: 1 })
  h.window.eval('showAction(150, 150, buildPayload(document.querySelector("#photo").src, "", 500, 500), document.querySelector("#photo").getBoundingClientRect(), document.querySelector("#photo"))')
  assert.ok(h.document.querySelector('#muse-web-collector-group-action'))
  const result = await h.read()
  assert.deepEqual(Array.from(result.payloads, (payload) => payload.imageUrl), images)
  assert.equal(h.index, 1)
})

test('unlabelled Instagram icon arrows still work when their CSS class names change', async (t) => {
  const h = setup(t, { cssIcons: true })
  for (const button of h.document.querySelectorAll('#post button')) {
    button.className = 'changed-class-name'
    button.innerHTML = '<span class="changed-icon"></span>'
  }
  assert.ok(h.carousel())
  const result = await h.read()
  assert.deepEqual(Array.from(result.payloads, (payload) => payload.imageUrl), images)
  assert.equal(result.incomplete, false)
})

test('deeply nested post images still find their own carousel', async (t) => {
  const h = setup(t, { nesting: 14 })
  assert.ok(h.carousel())
  const result = await h.read()
  assert.equal(result.payloads.length, 3)
})

test('controls added after the hover action appears reveal the group action without moving the pointer', async (t) => {
  const h = setup(t)
  const controls = Array.from(h.document.querySelectorAll('#post button'))
  controls.forEach((button) => button.remove())
  h.window.eval('showAction(150, 150, buildPayload(document.querySelector("#photo").src, "", 500, 500), document.querySelector("#photo").getBoundingClientRect(), document.querySelector("#photo"))')
  assert.equal(h.document.querySelector('#muse-web-collector-group-action'), null)
  h.document.querySelector('#post').append(...controls)
  await new Promise((resolve) => setTimeout(resolve, 450))
  assert.ok(h.document.querySelector('#muse-web-collector-group-action'))
})

test('an adjacent post carousel cannot add a group action to a single-image post', (t) => {
  const h = setup(t)
  const controls = Array.from(h.document.querySelectorAll('#post button'))
  h.document.querySelector('#unrelated').append(...controls)
  assert.equal(h.carousel(), null)
})

function setupNote(t, slides, controls = '') {
  const h = setup(t, { site: 'xiaohongshu' })
  const { document, photo } = h
  document.querySelectorAll('#post button').forEach((button) => button.remove())
  const root = document.createElement('div')
  root.className = 'note-slider'
  root.innerHTML = `<div class="swiper-wrapper">${slides}</div>${controls}<div class="overlay"></div>`
  photo.replaceWith(root)
  const active = root.querySelector('.swiper-slide-active')
  const overlay = root.querySelector('.overlay')
  active.getBoundingClientRect = photo.getBoundingClientRect
  document.elementsFromPoint = () => [overlay, root]
  document.elementFromPoint = () => overlay
  const read = () => h.window.eval(`readCarousel(findCarousel(document.querySelector('.swiper-slide-active')), buildPayload('${images[1]}', '', 500, 500))`)
  return { ...h, root, active, overlay, read }
}

test('Xiaohongshu overlay hover collects the note in slide order without arrows, duplicates or adjacent images', async (t) => {
  const h = setupNote(t, `
    <div class="swiper-slide swiper-slide-duplicate" data-swiper-slide-index="2"><img src="https://cdn.example.com/clone.jpg"></div>
    <div class="swiper-slide swiper-slide-active" data-swiper-slide-index="1"><img class="note-slider-img" src="${images[1]}"></div>
    <div class="swiper-slide" data-swiper-slide-index="2" style="background-image:url('${images[2]}')"></div>
    <div class="swiper-slide" data-swiper-slide-index="0"><img data-src="${images[0]}" src="https://cdn.example.com/placeholder.jpg"></div>
    <div class="swiper-slide" data-swiper-slide-index="3"><img src="${images[1]}"></div>`)
  h.overlay.dispatchEvent(new h.window.MouseEvent('pointermove', { bubbles: true, clientX: 200, clientY: 200 }))
  await new Promise((resolve) => setTimeout(resolve, 1300))
  const action = h.document.querySelector('#muse-web-collector-group-action')
  assert.ok(action)
  action.click()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const items = h.messages.filter((message) => message.type === 'collect_group_image')
  assert.deepEqual(items.map((item) => item.payload.imageUrl), images)
  assert.ok(items.every((item) => item.payload.pageUrl === h.window.location.href))
  assert.equal(h.messages.at(-1).failed, 0)
})

test('Xiaohongshu lazy virtual slides load via the note arrows and restore the starting photo', async (t) => {
  const h = setupNote(t, `<div class="swiper-slide swiper-slide-active" data-swiper-slide-index="1"><img src="${images[1]}"></div>`,
    '<div class="fraction">2 / 3</div><div class="arrow-controller"><div class="left"></div><div class="right"></div></div>')
  const steps = []
  for (const [selector, delta] of [['.left', -1], ['.right', 1]]) {
    h.root.querySelector(selector).onclick = () => {
      const index = Number(h.active.dataset.swiperSlideIndex) + delta
      steps.push(index)
      h.active.dataset.swiperSlideIndex = String(index)
      h.active.innerHTML = ''
      h.window.setTimeout(() => { h.active.innerHTML = `<img src="${images[index]}">` }, 40)
    }
  }
  const result = await h.read()
  assert.deepEqual(Array.from(result.payloads, (item) => item.imageUrl), images)
  assert.deepEqual(steps, [0, 1, 2, 1])
  assert.equal(result.incomplete, false)
})

test('Xiaohongshu missing slides report an incomplete group without collecting an avatar', async (t) => {
  const h = setupNote(t, `<div class="swiper-slide swiper-slide-active"><img src="${images[1]}"></div><div class="swiper-slide"></div>`)
  const result = await h.read()
  assert.deepEqual(Array.from(result.payloads, (item) => item.imageUrl), [images[1]])
  assert.equal(result.incomplete, true)
})

test('Xiaohongshu single slide does not pick up another note group', (t) => {
  const h = setupNote(t, `<div class="swiper-slide swiper-slide-active"><img src="${images[0]}"></div>`)
  h.document.querySelector('#unrelated').innerHTML = '<div class="swiper-button-next"></div>'
  assert.equal(h.window.eval('findCarousel(document.querySelector(".swiper-slide-active"))'), null)
})

test('Xiaohongshu group enforces the slide cap and warns about the remainder', async (t) => {
  const h = setupNote(t, Array.from({ length: 32 }, (_, i) =>
    `<div class="swiper-slide ${i === 0 ? 'swiper-slide-active' : ''}"><img src="https://cdn.example.com/${i}.jpg"></div>`).join(''))
  const result = await h.read()
  assert.equal(result.payloads.length, 30)
  assert.equal(result.incomplete, true)
})

test('Xiaohongshu swiper is detected and reads unloaded slides by advancing', async (t) => {
  const h = setup(t, { site: 'xiaohongshu' })
  assert.ok(h.carousel())
  const result = await h.read()
  assert.deepEqual(Array.from(result.payloads, (payload) => payload.imageUrl), images)
  assert.equal(result.incomplete, false)
  assert.equal(h.index, 0)
})

test('one group action sends each image and reports partial failures without stopping the rest', async (t) => {
  const h = setup(t, { failureAt: 1 })
  h.window.eval('showAction(150, 150, buildPayload(document.querySelector("#photo").src, "", 500, 500), document.querySelector("#photo").getBoundingClientRect(), document.querySelector("#photo"))')
  const action = h.document.querySelector('#muse-web-collector-group-action')
  assert.ok(action)
  action.click()
  for (let attempt = 0; attempt < 20 && !h.messages.some((message) => message.type === 'collect_group_complete'); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  assert.deepEqual(h.messages.filter((message) => message.type === 'collect_group_image').map((message) => message.payload.imageUrl), images)
  assert.match(h.messages.find((message) => message.type === 'collect_group_complete').summary, /保存 2 张，已存在 0 张，失败 1 张/)
  assert.equal(h.index, 0)
})

test('single image without carousel controls keeps the existing single-image action', (t) => {
  const h = setup(t)
  h.document.querySelectorAll('#post button').forEach((button) => button.remove())
  assert.equal(h.carousel(), null)
  h.window.eval('showAction(150, 150, buildPayload(document.querySelector("#photo").src, "", 500, 500), document.querySelector("#photo").getBoundingClientRect(), document.querySelector("#photo"))')
  assert.ok(h.document.querySelector('#muse-web-collector-image-action'))
  assert.equal(h.document.querySelector('#muse-web-collector-group-action'), null)
})

test('v2 submission sends a single ordered group and skips legacy delivery on receipt', async t => {
  const h = setup(t)
  h.window.chrome.runtime.sendMessage = async msg => { h.messages.push(msg); return {accepted:true,taskId:'t',groupId:'g',itemCount:3} }
  h.window.eval('showAction(200,200,buildPayload(document.querySelector("#photo").src,"",500,500),document.querySelector("#photo").getBoundingClientRect(),document.querySelector("#photo"))')
  h.document.querySelector('#muse-web-collector-group-action').click()
  for (let i=0; i<50 && !h.messages.length; i++) await new Promise(resolve => setTimeout(resolve,50))
  assert.equal(h.messages[0].type,'submit_group')
  assert.equal(h.messages[0].payload.provider,'instagram')
  assert.deepEqual(Array.from(h.messages[0].payload.items, i=>i.mediaUrl),images)
  assert.equal(h.messages.some(m=>m.type==='collect_group_image'),false)
})

test('v2 keeps both direct and unresolved video slots in a Douyin group', t => {
  const h=setup(t,{site:'douyin'})
  h.document.querySelector('#post').innerHTML='<video src="https://cdn.example.com/clip.mp4" poster="https://cdn.example.com/cover.jpg"></video><video src="blob:opaque"></video>'
  const items=h.window.eval('readPostMedia(document.querySelector("#post"))')
  assert.equal(items.length,2)
  assert.equal(items[1].needsVideoUrlResolve,true)
  assert.equal(items[1].mediaType,'video')
  assert.equal(items[0].mediaType,'video')
  const post=h.window.eval('groupPayload(readPostMedia(document.querySelector("#post")), false, document.querySelector("#post"))')
  assert.equal(post.provider,'douyin')
  assert.equal(post.postKey,'731')
  assert.equal(post.items[0].mediaUrl,'https://cdn.example.com/clip.mp4')
  assert.equal(items[0].posterUrl,'https://cdn.example.com/cover.jpg')
})

test('native v2 negotiates before dispatch, falls back only on legacy and never retries a lost receipt', async t => {
  const sent = []
  let version = 1, listener, loseReply = false
  const noop = { addListener() {} }
  const chrome = {
    contextMenus: { onClicked: noop },
    runtime: {
      onInstalled: noop, onStartup: noop, onMessage: { addListener(fn) { listener = fn } },
      sendNativeMessage(_host, envelope, reply) {
        sent.push(envelope)
        if (envelope.type === 'status') return reply({ available:true, protocolVersion:version })
        reply(loseReply ? undefined : { accepted:true, taskId:'task', groupId:'group', itemCount:1 })
      }
    }
  }
  globalThis.chrome = chrome
  t.after(() => { delete globalThis.chrome })
  await import('../browser-extension/src/background.js?test=' + crypto.randomUUID())
  const payload = { provider:'instagram', pageUrl:'https://www.instagram.com/reel/clip/', postKey:'clip', title:'Clip',
    coverage:'complete', items:[{ position:0, mediaType:'video', mediaUrl:'https://cdn.example.com/video.mp4' }] }
  const send = () => new Promise(resolve => listener({type:'submit_group',payload},{tab:{url:payload.pageUrl}},resolve))
  assert.equal((await send()).legacy,true)
  assert.equal(sent.length,1)
  version = 2
  const receipt = await send()
  assert.equal(receipt.accepted,true)
  assert.equal(receipt.message,'已提交 1 项到 Muse，含 1 个视频')
  assert.equal(sent.at(-1).protocolVersion,2)
  assert.equal(sent.at(-1).payload,payload)
  loseReply = true
  const error = await send()
  assert.equal(error.legacy,undefined)
  assert.match(error.message,/回执/)
  assert.doesNotMatch(error.message,/任务列表/)
  assert.deepEqual(sent.map(s=>s.type),['status','status','submit_group','status','submit_group'])
})

test('hover distinguishes a video play mark and label from the Muse image sparkle', async t => {
  const h = setup(t, { site: 'douyin' })
  const { document, window, photo } = h
  const video = document.createElement('video')
  video.src = 'https://cdn.example.com/hover.mp4'
  video.getBoundingClientRect = () => photo.getBoundingClientRect()
  document.body.appendChild(video)
  const hover = async element => {
    document.elementsFromPoint = () => [element]
    document.elementFromPoint = () => element
    element.dispatchEvent(new window.MouseEvent('pointermove', { clientX: 180, clientY: 190, bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 1310))
    return document.querySelector('#muse-web-collector-image-action')
  }
  const button = await hover(video)
  assert.equal(button?.dataset.mediaType, 'video')
  assert.equal(button.title, '保存视频到 Muse')
  assert.equal(button.getAttribute('aria-label'), button.title)
  assert.ok(button.querySelector('svg path'))
  assert.match(button.textContent, /存视频/)
  assert.doesNotMatch(button.textContent, /✦/)
  window.eval('removeAction()')
  video.remove() // the image no longer shares its hit area with the player
  const image = await hover(photo)
  assert.equal(image?.dataset.mediaType, 'image')
  assert.equal(image.title, '保存图片到 Muse')
  assert.match(image.textContent, /✦Muse/)
  assert.notEqual(image.firstChild.style.background, button.firstChild.style.background)
})

test('mixed group identifies the media and reports item and video counts on v2 acknowledgement', async t => {
  const h = setup(t, { site: 'douyin' })
  const post = h.document.querySelector('#post')
  post.className = 'gallery'
  post.querySelectorAll('button,#avatar').forEach(el => el.remove())
  const video = h.document.createElement('video')
  video.src = 'https://cdn.example.com/clip.mp4'
  post.append(video)
  let accept
  h.window.chrome.runtime.sendMessage = msg => {
    h.messages.push(msg)
    return new Promise(resolve => { accept = resolve })
  }
  h.window.eval('showAction(200,200,buildPayload(document.querySelector("#photo").src,"",500,500),document.querySelector("#photo").getBoundingClientRect(),document.querySelector("#photo"))')
  const button = h.document.querySelector('#muse-web-collector-group-action')
  assert.equal(button.textContent, '✦ 采集整组')
  assert.match(button.title, /视频/)
  button.click()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(h.messages.length, 1)
  assert.equal(h.messages[0].type, 'submit_group')
  assert.deepEqual(Array.from(h.messages[0].payload.items, item => item.mediaType), ['image','video'])
  assert.match(button.textContent, /提交 2 项 · 1 个视频/)
  accept({ accepted: true, taskId: 'task', groupId: 'group', itemCount: 2 })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.match(button.textContent, /已提交 2 项 · 1 个视频/)
})

for (const site of ['xiaohongshu', 'douyin']) {
  test(site + ' sees the MSE player through its overlay and never submits its poster as an image', async (t) => {
    const { window, document, photo } = setup(t, { site })
    const player = document.querySelector('#post')
    player.className = 'xgplayer'
    player.querySelectorAll('button').forEach((el) => el.remove())
    const overlay = document.createElement('div')
    const video = document.createElement('video')
    video.src = 'blob:' + window.location.origin + '/video-id'
    video.getBoundingClientRect = photo.getBoundingClientRect
    player.append(video, overlay)
    document.elementsFromPoint = () => [overlay, photo]
    document.elementFromPoint = () => overlay
    const sent = []
    window.chrome.runtime.sendMessage = async (msg) => {
      sent.push(msg)
      return { message: '暂未解析到该视频直链，请先播放 1 秒后重试' }
    }
    overlay.dispatchEvent(new window.MouseEvent('pointermove', { clientX: 180, clientY: 180, bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 1300))
    const action = document.querySelector('#muse-web-collector-image-action')
    assert.equal(action?.dataset.mediaType, 'video')
    assert.ok(action.querySelector('svg path'))
    assert.match(action.textContent, /存视频/)
    assert.match(action.firstChild.style.background, /#ff7a45|255, 122, 69/)
    action.click()
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(sent[0].type, 'submit_group')
    assert.equal(sent[0].payload.items[0].mediaType, 'video')
    assert.match(action.textContent, /先播放 1 秒后重试/)
    assert.equal(action.style.width, 'auto')
    assert.equal(action.style.maxWidth, '260px')
  })
}

test('video hit testing excludes hidden, navigation and small previews and upgrades a visible poster', async (t) => {
  const { window, document, photo } = setup(t, { site: 'douyin' })
  const vid = document.createElement('video')
  vid.src = 'blob:' + window.location.origin + '/playing'
  vid.getBoundingClientRect = photo.getBoundingClientRect
  const nav = document.createElement('nav')
  document.body.append(nav)
  nav.append(vid)
  const hit = () => window.eval('resolveImageAt(document.querySelector("#photo"),180,180,false)')
  assert.equal(hit().anchorElement, photo)
  photo.after(vid)
  vid.style.visibility = 'hidden'
  assert.equal(hit().anchorElement, photo)
  vid.style.visibility = 'visible'
  vid.getBoundingClientRect = () => ({ left: 175, right: 195, top: 175, bottom: 195, width: 20, height: 20 })
  assert.equal(hit().anchorElement, photo)
  window.eval(
    'showAction(180,180,buildPayload(document.querySelector("#photo").src,"",500,500),document.querySelector("#photo").getBoundingClientRect(),document.querySelector("#photo"))'
  )
  vid.getBoundingClientRect = photo.getBoundingClientRect
  photo.dispatchEvent(new window.MouseEvent('pointermove', { clientX: 180, clientY: 180, bubbles: true }))
  assert.equal(document.querySelector('#muse-web-collector-image-action')?.dataset.mediaType, 'video')
  window.performance.getEntriesByType = () => [
    { name: 'https://v.douyinvod.com/video/tos/clip?mime_type=video_mp4' },
    { name: 'https://v.douyinvod.com/audio?mime_type=audio_mp4' },
    { name: 'https://v.douyinvod.com/init.m4s' }
  ]
  assert.match(hit().payload.imageUrl, /video\/tos\/clip/)
})

test('Xiaohongshu note keeps a blob video and adjacent image in order', async (t) => {
  const h = setupNote(
    t,
    '<div class="swiper-slide swiper-slide-active"><video src="blob:https://www.xiaohongshu.com/clip"></video></div><div class="swiper-slide"><img src="' +
      images[0] +
      '"></div>'
  )
  const result = await h.read()
  assert.equal(result.payloads.length, 2)
  assert.equal(result.payloads[0].needsVideoUrlResolve, true)
  assert.equal(result.payloads[1].imageUrl, images[0])
  assert.equal(result.incomplete, false)
})
