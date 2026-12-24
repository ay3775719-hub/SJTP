const ACTION_ID = 'muse-web-collector-image-action'
const GROUP_ACTION_ID = 'muse-web-collector-group-action'
const CONTEXT_TTL_MS = 15000
const ACTION_WIDTH = 124
const ACTION_HEIGHT = 42
const HOVER_RESOLVE_INTERVAL_MS = 90
const HOVER_INTENT_DELAY_MS = 1200
const MAX_GROUP_IMAGES = 30
const IS_XHS = /(^|\.)xiaohongshu\.com$/i.test(location.hostname)
const XHS_SLIDER = '.note-slider, .slider-container, .swiper-container, .swiper, .swiper-wrapper'
const NEXT_CONTROLS = 'button[aria-label="Next"], button[aria-label="Next photo"], button[aria-label="Next slide"], button[aria-label="下一张"], button[aria-label="下一页"], button[title="Next"], button[title="下一张"], button:has(svg[aria-label="Next"]), button:has(svg[aria-label="下一张"]), [role="button"][aria-label="Next"], [role="button"][aria-label="下一张"], [role="button"]:has(svg[aria-label="Next"]), .swiper-button-next, .carousel-next, .arrow-controller.next'
const PREVIOUS_CONTROLS = 'button[aria-label="Previous"], button[aria-label="Previous photo"], button[aria-label="Previous slide"], button[aria-label="上一张"], button[aria-label="上一页"], button[title="Previous"], button[title="上一张"], button:has(svg[aria-label="Previous"]), button:has(svg[aria-label="上一张"]), [role="button"][aria-label="Previous"], [role="button"][aria-label="上一张"], [role="button"]:has(svg[aria-label="Previous"]), .swiper-button-prev, .carousel-prev, .arrow-controller.prev'
let lastContextImage = null
let lastContextAt = 0
let lastHoverResolveAt = 0
let lastPointerX = -1
let lastPointerY = -1
let hideActionTimer = null
let hoverIntentTimer = null
let hoverIntent = null
let actionAnchor = null
let groupCollecting = false
let groupActionTimer = null

document.addEventListener('pointermove', (event) => {
  if (groupCollecting) return
  lastPointerX = event.clientX
  lastPointerY = event.clientY
  if (event.target instanceof Element && event.target.closest(`#${ACTION_ID}, #${GROUP_ACTION_ID}`)) {
    cancelHoverIntent()
    cancelHideAction()
    return
  }
  // Keep the revealed action attached to its image, including when a site's
  // overlay receives pointer events. Do this before throttling so a quick
  // return to the image always cancels the pending hide.
  if (document.getElementById(ACTION_ID) && actionAnchor?.isConnected &&
      (!(actionAnchor instanceof HTMLImageElement) || isUsableImage(actionAnchor)) &&
      rectContainsPoint(actionAnchor.getBoundingClientRect(), event.clientX, event.clientY)) {
    cancelHoverIntent()
    cancelHideAction()
    // A player can replace a poster after the original action was revealed.
    if (!(actionAnchor instanceof HTMLVideoElement) && Date.now() - lastHoverResolveAt >= HOVER_RESOLVE_INTERVAL_MS) {
      lastHoverResolveAt = Date.now()
      upgradePoster()
    }
    return
  }
  const now = Date.now()
  if (now - lastHoverResolveAt < HOVER_RESOLVE_INTERVAL_MS) return
  lastHoverResolveAt = now
  const resolved = resolveImageAt(event.target, event.clientX, event.clientY, false)
  if (!resolved || !isHoverableRect(resolved.anchorRect)) {
    cancelHoverIntent()
    scheduleHideAction()
    return
  }
  cancelHideAction()
  const current = document.getElementById(ACTION_ID)
  if (current?.dataset.imageUrl === resolved.payload.imageUrl) {
    cancelHoverIntent()
    return
  }
  if (current) removeAction()
  scheduleHoverIntent(resolved)
}, { capture: true, passive: true })

function upgradePoster() {
  const button = document.getElementById(ACTION_ID)
  if (!button || button.disabled || button.dataset.mediaType !== 'image' || groupCollecting) return
  const hit = resolveVideoAt(document.elementsFromPoint(lastPointerX, lastPointerY), lastPointerX, lastPointerY)
  if (hit) showAction(lastPointerX, lastPointerY, hit.payload, hit.anchorRect, hit.anchorElement)
}

document.addEventListener('loadedmetadata', upgradePoster, true)
document.addEventListener('playing', upgradePoster, true)

document.addEventListener('pointerleave', (event) => {
  if (groupCollecting) return
  // Capture also sees pointerleave from every descendant, including the image
  // when entering our button. Only leaving the document should dismiss it.
  if (event.target !== document && event.target !== document.documentElement) return
  if (event.relatedTarget) return
  cancelHoverIntent()
  scheduleHideAction()
}, { capture: true, passive: true })
document.addEventListener('mouseout', (event) => {
  if (groupCollecting) return
  if (!event.relatedTarget) { cancelHoverIntent(); scheduleHideAction() }
}, { capture: true, passive: true })
window.addEventListener('blur', () => { if (!groupCollecting) { cancelHoverIntent(); removeAction() } })

document.addEventListener('contextmenu', (event) => {
  if (groupCollecting) return
  const resolved = resolveImageAt(event.target, event.clientX, event.clientY)
  lastContextImage = resolved?.payload || null
  lastContextAt = Date.now()
  cancelHoverIntent()
  removeAction()
  if (!resolved) return

  // Many image sites replace Chrome's context menu with their own DOM menu.
  // Keep that menu intact and place Muse in the image corner, away from the
  // pointer where browser/site menus normally open.
  setTimeout(() => showAction(event.clientX, event.clientY, resolved.payload, resolved.anchorRect, resolved.anchorElement), 0)
}, { capture: true })

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== 'get_last_context_image') return
  const fresh = lastContextImage && Date.now() - lastContextAt <= CONTEXT_TTL_MS
  if (fresh && lastContextImage.mediaType === 'video') {
    sendResponse({ group: groupPayload([lastContextImage], false) })
  } else sendResponse({ payload: fresh ? lastContextImage : null })
})

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !groupCollecting) { cancelHoverIntent(); removeAction() }
}, { capture: true })
document.addEventListener('scroll', () => { if (!groupCollecting) { cancelHoverIntent(); removeAction() } }, { capture: true, passive: true })

function scheduleHoverIntent(resolved) {
  const imageUrl = resolved.payload.imageUrl
  if (hoverIntent?.imageUrl === imageUrl ||
      (resolved.payload.mediaType === 'video' && hoverIntent?.anchorElement === resolved.anchorElement)) return
  cancelHoverIntent()
  hoverIntent = { imageUrl, anchorElement: resolved.anchorElement }
  hoverIntentTimer = setTimeout(() => {
    const pending = hoverIntent
    hoverIntentTimer = null
    hoverIntent = null
    if (!pending) return
    const target = document.elementFromPoint(lastPointerX, lastPointerY)
    const confirmed = resolveImageAt(target, lastPointerX, lastPointerY, false)
    if (!confirmed || !isHoverableRect(confirmed.anchorRect)) return
    if (confirmed.payload.imageUrl !== pending.imageUrl && confirmed.payload.mediaType !== 'video') return
    showAction(lastPointerX, lastPointerY, confirmed.payload, confirmed.anchorRect, confirmed.anchorElement)
  }, HOVER_INTENT_DELAY_MS)
}

function cancelHoverIntent() {
  if (hoverIntentTimer) clearTimeout(hoverIntentTimer)
  hoverIntentTimer = null
  hoverIntent = null
}

function resolveVideoAt(pointElements, x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  const hit = video => {
    if (!(video instanceof HTMLVideoElement) || video.closest('header,nav,aside,[hidden],[aria-hidden="true"]')) return
    const rect = video.getBoundingClientRect()
    if (!isHoverableRect(rect) || !rectContainsPoint(rect, x, y)) return
    const style = getComputedStyle(video)
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity || 1) <= 0.05) return
    if (video.checkVisibility && !video.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return
    const payload = videoPayload(video)
    if (payload) return { payload, anchorElement: video, anchorRect: snapshotRect(rect) }
  }
  for (const el of pointElements) {
    const result = hit(el)
    if (result) return result
  }
  // xgplayer controls and the cover can be the only hit-testable elements.
  for (const video of document.getElementsByTagName('video')) {
    const result = hit(video)
    if (result) return result
  }
  return null
}

function resolveImageAt(node, clientX, clientY, allowBackground = true) {
  if (!(node instanceof Element)) return null

  const pointElements = Number.isFinite(clientX) && Number.isFinite(clientY)
    ? document.elementsFromPoint(clientX, clientY)
    : []
  const video = resolveVideoAt(pointElements, clientX, clientY)
  if (video) return video
  if (IS_XHS) {
    const slide = resolveNoteSlide(pointElements, clientX, clientY)
    if (slide) return slide
  }
  const candidates = allowBackground
    ? uniqueElements([...pointElements, node])
    : uniqueElements(pointElements.filter((element) => element instanceof HTMLImageElement))
  let image = null

  for (const candidate of candidates) {
    image = imageFromElement(candidate, clientX, clientY)
    if (image && isUsableImage(image)) break
    image = null
  }

  // Overlay-heavy sites can omit the underlying image from elementsFromPoint.
  // Fall back to the visible document image whose rectangle contains the click.
  if (!image && allowBackground && Number.isFinite(clientX) && Number.isFinite(clientY)) {
    image = [...document.images]
      .filter((candidate) => isUsableImage(candidate) && rectContainsPoint(candidate.getBoundingClientRect(), clientX, clientY))
      .sort((left, right) => rectArea(left.getBoundingClientRect()) - rectArea(right.getBoundingClientRect()))[0] || null
  }

  if (image) {
    const imageUrl = preferredCompatibleUrl(
      image.currentSrc,
      largestSrcsetUrl(image.srcset || image.getAttribute('data-srcset'), image),
      largestPictureSourceUrl(image),
      image.src,
      image.getAttribute('data-original'),
      image.getAttribute('data-src')
    )
    if (imageUrl) {
      return {
        payload: buildPayload(imageUrl, image.alt, image.naturalWidth, image.naturalHeight),
        anchorRect: snapshotRect(image.getBoundingClientRect()),
        anchorElement: image
      }
    }
  }

  if (allowBackground) {
    for (const candidate of candidates) {
      for (let current = candidate; current && current !== document.documentElement; current = current.parentElement) {
        const imageUrl = backgroundImageUrl(current)
        if (imageUrl) {
          return {
            payload: buildPayload(imageUrl, current.getAttribute('aria-label') || '', current.clientWidth, current.clientHeight),
            anchorRect: snapshotRect(current.getBoundingClientRect()),
            anchorElement: current
          }
        }
      }
    }
  }
  return null
}

function imageFromElement(element, clientX, clientY) {
  if (!(element instanceof Element)) return null
  if (element instanceof HTMLImageElement) return element
  const closestPictureImage = element.closest('picture')?.querySelector('img')
  if (closestPictureImage && pointMatchesImage(closestPictureImage, clientX, clientY)) return closestPictureImage
  const nestedImage = element.querySelector?.('img') || null
  return nestedImage && pointMatchesImage(nestedImage, clientX, clientY) ? nestedImage : null
}

function pointMatchesImage(image, clientX, clientY) {
  if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return true
  return rectContainsPoint(image.getBoundingClientRect(), clientX, clientY)
}

function isUsableImage(image) {
  if (!(image instanceof HTMLImageElement)) return false
  const rect = image.getBoundingClientRect()
  const style = getComputedStyle(image)
  const opacity = Number.parseFloat(style.opacity || '1')
  return image.naturalWidth > 0 && image.naturalHeight > 0 && rect.width > 8 && rect.height > 8 && style.display !== 'none' && style.visibility !== 'hidden' && opacity > 0.05
}

function rectContainsPoint(rect, x, y) {
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
}

function rectArea(rect) {
  return Math.max(0, rect.width) * Math.max(0, rect.height)
}

function uniqueElements(elements) {
  return [...new Set(elements.filter((element) => element instanceof Element))]
}

function snapshotRect(rect) {
  return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height }
}

function isHoverableRect(rect) {
  return Boolean(rect && rect.width >= 80 && rect.height >= 80 && rect.width * rect.height >= 12000)
}

function buildPayload(imageUrl, altText, imageWidth, imageHeight) {
  return {
    imageUrl,
    pageUrl: location.href,
    pageTitle: document.title || undefined,
    siteName: document.querySelector('meta[property="og:site_name"]')?.getAttribute('content') || undefined,
    domain: location.hostname,
    altText: altText || undefined,
    imageWidth: positiveInteger(imageWidth),
    imageHeight: positiveInteger(imageHeight),
    collectedAt: new Date().toISOString(),
    extensionVersion: chrome.runtime.getManifest().version
  }
}

function showAction(x, y, payload, anchorRect, anchorElement) {
  removeAction()
  actionAnchor = anchorElement || null
  const position = actionPosition(x, y, anchorRect)
  const button = document.createElement('button')
  const mark = document.createElement('span')
  const label = document.createElement('span')
  button.id = ACTION_ID
  const isVideo = payload.mediaType === 'video'
  button.dataset.mediaType = isVideo ? 'video' : 'image'
  button.dataset.imageUrl = payload.imageUrl
  button.type = 'button'
  mark.setAttribute('aria-hidden', 'true')
  if (isVideo) {
    const ns = 'http://www.w3.org/2000/svg'
    const svg = document.createElementNS(ns, 'svg')
    svg.setAttribute('width', '18')
    svg.setAttribute('height', '18')
    svg.setAttribute('viewBox', '0 0 24 24')
    const play = document.createElementNS(ns, 'path')
    play.setAttribute('fill', '#fff')
    play.setAttribute('d', 'M6 5.8a2 2 0 0 1 3-1.73l11 6.2a2 2 0 0 1 0 3.46l-11 6.2A2 2 0 0 1 6 18.2Z')
    svg.appendChild(play)
    mark.appendChild(svg)
  } else mark.textContent = '✦'
  label.textContent = isVideo ? '存视频' : 'Muse'
  button.title = isVideo ? '保存视频到 Muse' : '保存图片到 Muse'
  button.setAttribute('aria-label', button.title)
  const border = isVideo ? 'rgba(255,145,98,.55)' : 'rgba(169,183,255,.34)'
  const glow = isVideo ? 'rgba(255,102,69,.4)' : 'rgba(89,111,224,.22)'
  const shadow = '0 12px 34px rgba(0,0,0,.38), inset 0 1px 0 rgba(255,255,255,.12), 0 0 0 1px ' +
    (isVideo ? 'rgba(255,115,74,.2)' : 'rgba(76,110,219,.08)')
  Object.assign(button.style, {
    all: 'initial',
    position: 'fixed',
    left: `${position.left}px`,
    top: `${position.top}px`,
    zIndex: '2147483647',
    boxSizing: 'border-box',
    width: `${ACTION_WIDTH}px`,
    height: `${ACTION_HEIGHT}px`,
    padding: '0 13px 0 8px',
    border: '1px solid ' + border,
    borderRadius: '14px',
    background: isVideo ? 'linear-gradient(135deg, #321f24, #632e32)' : 'linear-gradient(135deg, rgba(22,25,38,.96), rgba(48,61,105,.96))',
    backdropFilter: 'blur(18px) saturate(145%)',
    WebkitBackdropFilter: 'blur(18px) saturate(145%)',
    color: '#fff',
    boxShadow: shadow,
    font: '600 13px system-ui, "Microsoft YaHei", sans-serif',
    textAlign: 'center',
    cursor: 'pointer',
    display: 'flex',
    alignItems: 'center',
    gap: '9px',
    letterSpacing: '.1px',
    userSelect: 'none',
    transition: 'transform 160ms ease, box-shadow 160ms ease, border-color 160ms ease'
  })
  Object.assign(mark.style, {
    all: 'initial',
    width: '27px',
    height: '27px',
    flex: '0 0 27px',
    display: 'grid',
    placeItems: 'center',
    borderRadius: '9px',
    color: '#fff',
    background: isVideo ? 'linear-gradient(145deg, #ff7a45, #d94862)' : 'linear-gradient(145deg, #7187ff, #8d63df)',
    boxShadow: isVideo ? '0 4px 12px rgba(237,92,65,.55)' : '0 4px 12px rgba(92,111,221,.46), inset 0 1px 0 rgba(255,255,255,.28)',
    font: '700 14px system-ui'
  })
  Object.assign(label.style, {
    all: 'initial',
    color: '#f7f8ff',
    font: '600 13px system-ui, "Microsoft YaHei", sans-serif',
    whiteSpace: 'nowrap'
  })
  button.append(mark, label)
  button.addEventListener('mouseenter', () => {
    cancelHoverIntent()
    cancelHideAction()
    button.style.transform = 'translateY(-2px) scale(1.015)'
    button.style.borderColor = isVideo ? '#ffad83' : 'rgba(190,200,255,.62)'
    button.style.boxShadow = '0 15px 38px rgba(0,0,0,.44), 0 0 22px ' + glow + ', inset 0 1px 0 rgba(255,255,255,.16)'
  })
  button.addEventListener('mouseleave', () => {
    button.style.transform = 'none'
    button.style.borderColor = border
    button.style.boxShadow = shadow
  })
  button.addEventListener('contextmenu', (event) => event.preventDefault())
  button.addEventListener('click', async (event) => {
    event.preventDefault()
    event.stopPropagation()
    button.disabled = true
    mark.textContent = '·'
    label.textContent = isVideo ? '提交视频…' : '正在保存…'
    button.style.cursor = 'default'
    try {
      const currentVideo = isVideo && anchorElement instanceof HTMLVideoElement && anchorElement.isConnected &&
        payload.pageUrl === location.href && videoPayload(anchorElement)
      const result = isVideo
        ? await chrome.runtime.sendMessage({ type: 'submit_group', payload: groupPayload([currentVideo || payload], false, anchorElement) })
        : await chrome.runtime.sendMessage({ type: 'collect_page_image', payload })
      if (result?.legacy) result.message = '请更新 Muse 以采集视频'
      const accepted = result?.ok || result?.accepted
      mark.textContent = accepted ? '✓' : '!'
      label.textContent = isVideo && accepted ? '已提交 1 个视频' : compactResultMessage(result?.ok ? result.message : (result?.message || '保存失败'))
    } catch {
      mark.textContent = '!'
      label.textContent = '保存失败，请重试'
    }
    if (isVideo) {
      label.style.whiteSpace = 'normal'
      label.style.lineHeight = '16px'
      fitVideoMessage(button)
    }
    setTimeout(() => {
      if (document.getElementById(ACTION_ID) === button) removeAction()
    }, 2400)
  }, { capture: true })
  document.documentElement.appendChild(button)
  const revealGroup = () => {
    if (!anchorElement?.isConnected || document.getElementById(ACTION_ID) !== button) return false
    const carousel = findCarousel(anchorElement)
    if (!carousel) return false
    showGroupAction(button, carousel, payload, position)
    return true
  }
  if (!revealGroup()) {
    // Sites can mount their arrow controls after the image/hover action.
    // Recheck only while this action is visible, without requiring mouse movement.
    const deadline = Date.now() + 5000
    groupActionTimer = setInterval(() => {
      if (revealGroup() || Date.now() >= deadline) {
        clearInterval(groupActionTimer)
        groupActionTimer = null
      }
    }, 300)
  }
}

function showGroupAction(singleButton, carousel, sourcePayload, position) {
  const button = document.createElement('button')
  button.id = GROUP_ACTION_ID
  button.type = 'button'
  button.title = '保存整组图片和视频到 Muse'
  button.setAttribute('aria-label', button.title)
  button.textContent = '✦ 采集整组'
  Object.assign(button.style, {
    all: 'initial', position: 'fixed', left: `${position.left}px`,
    top: `${position.top + (position.top + ACTION_HEIGHT + 48 < window.innerHeight ? ACTION_HEIGHT + 6 : -48)}px`,
    zIndex: '2147483647', boxSizing: 'border-box', width: `${ACTION_WIDTH}px`, height: '42px',
    border: '1px solid rgba(169,183,255,.34)', borderRadius: '14px',
    background: 'linear-gradient(135deg, rgba(22,25,38,.96), rgba(48,61,105,.96))',
    color: '#fff', boxShadow: '0 12px 34px rgba(0,0,0,.38)',
    font: '600 13px system-ui, "Microsoft YaHei", sans-serif',
    textAlign: 'center', cursor: 'pointer', userSelect: 'none'
  })
  button.addEventListener('mouseenter', () => { cancelHoverIntent(); cancelHideAction() })
  button.addEventListener('contextmenu', (event) => event.preventDefault())
  button.addEventListener('click', async (event) => {
    event.preventDefault()
    event.stopPropagation()
    button.disabled = true
    singleButton.disabled = true
    groupCollecting = true
    button.style.cursor = 'default'
    button.textContent = '正在读取整组…'
    try {
      const { payloads, incomplete } = await readCarousel(carousel, sourcePayload, (count) => {
        button.textContent = `已识别 ${count} 项…`
      })
      if (!payloads.length) throw new Error('未找到可采集的媒体')
      if (location.href !== sourcePayload.pageUrl) throw new Error('页面已变化，请重新采集')
      const videos = payloads.filter(p => p.mediaType === 'video').length
      const videoCount = videos ? ' · ' + videos + ' 个视频' : ''
      if (videos) fitVideoMessage(button)
      button.textContent = '提交 ' + payloads.length + ' 项' + videoCount
      const receipt = await chrome.runtime.sendMessage({
        type: 'submit_group', payload: groupPayload(payloads, incomplete, carousel.root, carousel.count)
      })
      if (receipt?.accepted) {
        button.textContent = '已提交 ' + receipt.itemCount + ' 项' + videoCount + (incomplete ? ' · 部分' : '')
        groupCollecting = false
        setTimeout(() => { if (document.getElementById(GROUP_ACTION_ID) === button) removeAction() }, 3000)
        return
      }
      // Older content bridges acknowledge unknown messages as a legacy save.
      if (!receipt?.legacy && receipt?.status !== 'saved') throw new Error(receipt?.message || '未收到组图回执')
      let saved = 0, existing = 0, failed = 0
      for (const [index, payload] of payloads.entries()) {
        if (IS_XHS && location.href !== sourcePayload.pageUrl) {
          failed += payloads.length - index
          break
        }
        if (payload.mediaType === 'video') { failed++; continue }
        button.textContent = `保存中 ${index + 1}/${payloads.length}`
        const result = await chrome.runtime.sendMessage({ type: 'collect_group_image', payload })
          .catch(() => ({ ok: false }))
        if (result?.status === 'saved') saved++
        else if (result?.ok) existing++
        else failed++
      }
      const summary = videos ? `整组：保存 ${saved} 张，已存在 ${existing} 张，失败 ${failed} 项（含 ${videos} 个视频，需升级 Muse）` : `整组：保存 ${saved} 张，已存在 ${existing} 张，失败 ${failed} 张${incomplete ? '；部分图片未读取' : ''}`
      button.textContent = failed || incomplete ? '部分完成' : '整组已保存'
      await chrome.runtime.sendMessage({ type: 'collect_group_complete', summary, failed: failed + Number(incomplete) })
        .catch(() => undefined)
    } catch (error) {
      button.textContent = error instanceof Error ? error.message : '整组采集失败'
      fitVideoMessage(button)
    }
    groupCollecting = false
    setTimeout(() => { if (document.getElementById(GROUP_ACTION_ID) === button) removeAction() }, 4000)
  }, { capture: true })
  document.documentElement.appendChild(button)
}

function fitVideoMessage(button) {
  const max = Math.min(260, window.innerWidth - 24)
  Object.assign(button.style, {
    width: 'auto', maxWidth: max + 'px', height: 'auto', minHeight: ACTION_HEIGHT + 'px',
    left: clamp(parseFloat(button.style.left), 12, window.innerWidth - max - 12) + 'px'
  })
}

function actionPosition(x, y, anchorRect) {
  const width = ACTION_WIDTH
  const height = ACTION_HEIGHT
  const margin = 12
  if (anchorRect && anchorRect.width > width && anchorRect.height > height) {
    return {
      left: clamp(anchorRect.right - width - margin, margin, window.innerWidth - width - margin),
      top: clamp(anchorRect.top + margin, margin, window.innerHeight - height - margin)
    }
  }
  return {
    left: clamp(x >= width + margin * 2 ? x - width - margin : x + margin, margin, window.innerWidth - width - margin),
    top: clamp(y - height - margin, margin, window.innerHeight - height - margin)
  }
}

function compactResultMessage(message) {
  if (/已更新来源/.test(message || '')) return '新来源已保存'
  if (/已经收藏过/.test(message || '')) return '已经收藏'
  if (/已保存/.test(message || '')) return '已保存'
  return message || '操作完成'
}

function clamp(value, minimum, maximum) {
  return Math.max(minimum, Math.min(value, maximum))
}

function removeAction() {
  cancelHideAction()
  if (groupActionTimer) clearInterval(groupActionTimer)
  groupActionTimer = null
  actionAnchor = null
  document.getElementById(ACTION_ID)?.remove()
  document.getElementById(GROUP_ACTION_ID)?.remove()
}

function scheduleHideAction() {
  if (hideActionTimer) return
  hideActionTimer = setTimeout(() => {
    hideActionTimer = null
    removeAction()
  }, 180)
}

function cancelHideAction() {
  if (!hideActionTimer) return
  clearTimeout(hideActionTimer)
  hideActionTimer = null
}

function largestSrcsetUrl(srcset, image) {
  if (!srcset) return undefined
  const baseWidth = Math.max(image?.naturalWidth || 0, image?.clientWidth || 0, 1)
  return srcset.split(',')
    .map((entry) => entry.trim().split(/\s+/))
    .map(([url, descriptor]) => ({
      url: absoluteWebUrl(url),
      weight: descriptor?.endsWith('w')
        ? Number.parseInt(descriptor, 10)
        : descriptor?.endsWith('x') ? Number.parseFloat(descriptor) * baseWidth : 0
    }))
    .filter((item) => item.url)
    .sort((a, b) => b.weight - a.weight)[0]?.url
}

function backgroundImageUrl(element) {
  const value = getComputedStyle(element).backgroundImage
  if (!value || value === 'none') return undefined
  const match = value.match(/url\((?:"|')?(.*?)(?:"|')?\)/i)
  return match ? absoluteWebUrl(match[1]) : undefined
}

function firstWebUrl(...values) {
  for (const value of values) {
    const resolved = absoluteWebUrl(value)
    if (resolved) return resolved
  }
  return undefined
}

function preferredCompatibleUrl(...values) {
  const urls = values.map(absoluteWebUrl).filter(Boolean)
  return urls.find((value) => !/webp/i.test(value)) || urls[0]
}

function largestPictureSourceUrl(image) {
  const sources = [...(image.closest('picture')?.querySelectorAll('source') || [])]
  const candidates = sources.flatMap((source) => {
    const srcset = source.srcset || source.getAttribute('data-srcset') || ''
    const resolved = largestSrcsetUrl(srcset, image)
    return resolved ? [{ url: resolved, compatible: !/webp/i.test(source.type || '') && !/webp/i.test(resolved) }] : []
  })
  return candidates.find((candidate) => candidate.compatible)?.url || candidates[0]?.url
}

function absoluteWebUrl(value) {
  try {
    if (!value) return undefined
    const url = new URL(value, document.baseURI)
    return !url.username && !url.password && /^https?:$/.test(url.protocol) ? url.href : undefined
  } catch {
    return undefined
  }
}

function positiveInteger(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : undefined
}

const videoIds = new WeakMap()
let nextVideoId = 0

function timingVideoUrl() {
  // In the isolated world only trust an unambiguous public media resource.
  const entries = performance.getEntriesByType?.('resource') || []
  let found
  for (const entry of entries.slice(-250).reverse()) {
    if (entry.encodedBodySize > 0 && entry.encodedBodySize < 50000) continue
    const href = absoluteWebUrl(entry.name)
    if (!href || /mime[_-]?type=audio|\/(?:audio|init|segment|chunk|frag)\b|\.(?:m4s|m4a|mp3|aac|ts|m3u8|mpd|jpg|png|webp)(?:[?#]|$)/i.test(href)) continue
    const { hostname, pathname } = new URL(href)
    const file = /\.(mp4|webm|mov)$/i.test(pathname)
    const xhs = /(^|\.)xhscdn\.com$/i.test(hostname) && (file || /video/i.test(hostname + pathname))
    const douyin = /(^|\.)douyinvod\.com$/i.test(hostname) || /\/video\/tos|mime_type=video_mp4/i.test(href)
    if (!(IS_XHS ? xhs : /(^|\.)douyin\.com$/i.test(location.hostname) ? douyin : file)) continue
    if (found && found !== href) return
    found = href
  }
  return found
}

function videoPayload(video) {
  const sources = [video.currentSrc, video.getAttribute('src'), ...Array.from(video.querySelectorAll('source[src]'), s => s.getAttribute('src'))]
  if (!sources.some(Boolean) && !video.readyState && !video.videoWidth) return null
  const direct = firstWebUrl(...sources.filter(s => !/\.(m3u8|mpd|m4s|ts)(?:[?#]|$)/i.test(s || '')))
  if (!videoIds.has(video)) videoIds.set(video, 'blob-video:' + location.href + ':' + ++nextVideoId)
  const marker = sources.find(value => /^blob:/i.test(value)) || videoIds.get(video)
  const hint = !direct && document.getElementsByTagName('video').length === 1 && timingVideoUrl()
  const url = direct || hint
  return {
    ...buildPayload(url || marker, '', video.videoWidth, video.videoHeight),
    mediaType: 'video', posterUrl: absoluteWebUrl(video.poster),
    needsVideoUrlResolve: !url, videoSource: hint ? marker : undefined
  }
}

function readPostMedia(root) {
  const items = new Map()
  for (const el of root.querySelectorAll('video,img')) {
    if (el.closest('header,nav,aside,[class*="avatar"],[class*="comment"],.swiper-slide-duplicate')) continue
    const video = el instanceof HTMLVideoElement
    if (!video && (el.naturalWidth && el.naturalWidth < 120 || el.closest('li,.swiper-slide,.xgplayer,.player-container,[data-e2e="video-player"]')?.querySelector('video'))) continue
    const payload = video ? videoPayload(el) : buildPayload(firstWebUrl(el.dataset.original, el.dataset.src, el.currentSrc, el.src), el.alt, el.naturalWidth, el.naturalHeight)
    if (payload?.imageUrl && !items.has(payload.imageUrl)) items.set(payload.imageUrl, payload)
  }
  return [...items.values()]
}

function groupPayload(payloads, incomplete, element, expected) {
  const provider = IS_XHS ? 'xiaohongshu' : /(^|\.)douyin\.com$/i.test(location.hostname) ? 'douyin'
    : /(^|\.)instagram\.com$/i.test(location.hostname) ? 'instagram' : 'web'
  const post = element?.closest('article,.note-container,[data-e2e="video-detail"]') || element
  const pageUrl = payloads[0].pageUrl
  const url = new URL(pageUrl)
  const postKey = url.pathname.match(/\/(?:explore|discovery\/item|video|note|p|reels?)\/([\w-]+)/)?.[1] || url.searchParams.get('modal_id') || pageUrl
  return {
    provider, postKey, pageUrl, title: (payloads[0].pageTitle || '').slice(0, 500),
    author: post?.querySelector('header a,.author .name,[data-e2e="user-name"]')?.textContent?.trim().slice(0, 200),
    note: post?.querySelector('#detail-desc,[data-e2e="video-desc"],h1')?.textContent?.trim().slice(0, 5000),
    coverage: incomplete ? 'partial' : 'complete', expectedCount: expected || (incomplete ? undefined : payloads.length),
    items: payloads.map((p, position) => ({ position, mediaUrl: p.imageUrl, mediaType: p.mediaType || 'image',
      ...(p.videoSource ? { videoSource: p.videoSource } : {}),
      posterUrl: p.posterUrl, width: p.imageWidth, height: p.imageHeight }))
  }
}

function noteSlideMedia(slide) {
  const image = slide.querySelector('img.note-slider-img, img.swiper-lazy, img[data-src], img[data-original]') ||
    slide.querySelector('img')
  const imageUrl = image && firstWebUrl(
    image.getAttribute('data-original'), image.getAttribute('data-src'),
    largestSrcsetUrl(image.srcset || image.getAttribute('data-srcset'), image),
    image.currentSrc, image.getAttribute('src')
  )
  if (imageUrl) return { element: image, imageUrl }
  for (const element of [slide, ...slide.querySelectorAll('.note-slider-img, [data-background], [style*="background"]')]) {
    const url = firstWebUrl(element.getAttribute('data-background'), backgroundImageUrl(element))
    if (url) return { element, imageUrl: url }
  }
  return null
}

function resolveNoteSlide(elements, x, y) {
  for (const element of elements) {
    const slide = element.closest('.swiper-slide') ||
      element.closest(XHS_SLIDER)?.querySelector('.swiper-slide-active')
    if (!slide) continue
    const rect = slide.getBoundingClientRect()
    if (!rectContainsPoint(rect, x, y) || !isHoverableRect(rect)) continue
    const media = noteSlideMedia(slide)
    if (!media) continue
    const { element: image, imageUrl } = media
    return {
      payload: buildPayload(imageUrl, image.alt, image.naturalWidth, image.naturalHeight),
      anchorRect: snapshotRect(rect), anchorElement: slide
    }
  }
  return null
}

function noteSlideIndex(slide) {
  const value = slide.getAttribute('data-swiper-slide-index')
  return /^\d+$/.test(value) ? Number(value) : null
}

function noteSlides(track) {
  return [...track.children].filter((child) =>
    child.matches('.swiper-slide:not(.swiper-slide-duplicate)'))
}

function noteCounter(root) {
  return root.querySelector('.fraction, .swiper-pagination-fraction, .pagination, .page-number, .slide-count')
    ?.textContent.match(/(\d+)\s*\/\s*(\d+)/)
}

function findNoteCarousel(anchor) {
  const slide = anchor.closest('.swiper-slide')
  const track = slide?.parentElement
  if (!track) return null
  const root = track.closest('.note-slider, .slider-container, .media-container') ||
    track.closest('.swiper-container, .swiper') || track.parentElement
  if (!root || root === document.body) return null
  const slides = noteSlides(track)
  const bullets = root.querySelectorAll('.swiper-pagination-bullet')
  const total = Number(noteCounter(root)?.[2]) || 0
  const count = Math.max(slides.length, bullets.length, total, ...slides.map((item) => (noteSlideIndex(item) ?? -1) + 1))
  if (count < 2) return null
  return { root, track, count, stage: snapshotRect(anchor.getBoundingClientRect()) }
}

function findCarousel(anchor) {
  if (IS_XHS && anchor instanceof Element) {
    const note = findNoteCarousel(anchor)
    if (note) return note
    if (anchor.matches('.swiper-slide')) anchor = anchor.querySelector('img')
  }
  if (!(anchor instanceof HTMLVideoElement) && (!(anchor instanceof HTMLImageElement) || !isUsableImage(anchor))) return null
  const stage = snapshotRect(anchor.getBoundingClientRect())
  let current = anchor.parentElement
  for (; current && current !== document.body && current !== document.documentElement; current = current.parentElement) {
    const carousel = { root: current, stage }
    if (carouselControlCandidates(carousel, 'next').length || carouselControlCandidates(carousel, 'previous').length) return carousel
    if (current.matches('.swiper-wrapper,[data-e2e="video-detail"],[data-e2e="feed-active-video"],[class*="picture-list"],[role="list"],.gallery') && readPostMedia(current).length > 1) {
      return { ...carousel, staticGroup: true }
    }
    // Do not mistake a neighbouring post's arrows for this image's carousel.
    if (current.matches('article, [role="dialog"], .note-container') ||
        (IS_XHS && current.matches('.note-item, .note-slider, .media-container'))) break
  }
  return null
}

function carouselControlCandidates(carousel, direction) {
  const selector = direction === 'next' ? NEXT_CONTROLS : PREVIOUS_CONTROLS
  const controls = [...carousel.root.querySelectorAll(selector)]
  if (IS_XHS) {
    controls.push(...carousel.root.querySelectorAll(direction === 'next'
      ? '.arrow-controller.right, .arrow-controller .right, .arrow-controller .next, .arrow-right, .right-arrow'
      : '.arrow-controller.left, .arrow-controller .left, .arrow-controller .prev, .arrow-left, .left-arrow'))
  }
  if (location.hostname === 'instagram.com' || location.hostname.endsWith('.instagram.com')) {
    // Instagram also renders arrows as empty buttons with CSS sprite icons,
    // without aria-label or SVG. Keep these alternatives inside this post.
    const instagramSelector = direction === 'next'
      ? 'button._afxw._al47, button:has(._9zm2), [role="button"]:has(._9zm2)'
      : 'button._afxw._al48, button:has(._9zm0), [role="button"]:has(._9zm0)'
    controls.push(...carousel.root.querySelectorAll(instagramSelector))
    // CSS class names can change. Unlabelled icon buttons at the middle of
    // the image's left/right edge provide a scoped fallback for those arrows.
    const stage = carousel.stage
    for (const control of carousel.root.querySelectorAll('button, [role="button"]')) {
      if (control.getAttribute('aria-label') || control.getAttribute('title') || control.textContent.trim() ||
          control.querySelector('img, video, input, a')) continue
      const rect = control.getBoundingClientRect()
      const centerX = rect.left + rect.width / 2, centerY = rect.top + rect.height / 2
      const edgeX = direction === 'next' ? stage.right : stage.left
      if (rect.width >= 12 && rect.width <= 64 && rect.height >= 12 && rect.height <= 64 &&
          rectContainsPoint(stage, centerX, centerY) && Math.abs(centerX - edgeX) <= stage.width * 0.22 &&
          Math.abs(centerY - (stage.top + stage.height / 2)) <= stage.height * 0.2) controls.push(control)
    }
  }
  return uniqueElements(controls)
}

function carouselControl(carousel, direction) {
  if (!carousel.root.isConnected) return null
  return carouselControlCandidates(carousel, direction).find((control) => {
    const style = getComputedStyle(control)
    return !control.disabled && control.getAttribute('aria-disabled') !== 'true' &&
      !control.classList.contains('swiper-button-disabled') &&
      style.display !== 'none' && style.visibility !== 'hidden' && style.pointerEvents !== 'none'
  }) || null
}

function carouselImage(carousel) {
  if (!carousel.root.isConnected) return null
  const centerX = carousel.stage.left + carousel.stage.width / 2
  const centerY = carousel.stage.top + carousel.stage.height / 2
  return [...carousel.root.querySelectorAll('img')]
    .filter((image) => isUsableImage(image) &&
      rectContainsPoint(image.getBoundingClientRect(), centerX, centerY) &&
      image.getBoundingClientRect().width >= 80 && image.getBoundingClientRect().height >= 80)
    .sort((left, right) => rectArea(right.getBoundingClientRect()) - rectArea(left.getBoundingClientRect()))[0] || null
}

function carouselPayload(carousel, sourcePayload) {
  const { left, top, width, height } = carousel.stage
  const video = [...carousel.root.querySelectorAll('video')].find(el => rectContainsPoint(el.getBoundingClientRect(), left + width / 2, top + height / 2))
  if (video) return videoPayload(video)
  const image = carouselImage(carousel)
  if (!image) return null
  const imageUrl = preferredCompatibleUrl(
    image.currentSrc,
    largestSrcsetUrl(image.srcset || image.getAttribute('data-srcset'), image),
    largestPictureSourceUrl(image), image.src,
    image.getAttribute('data-original'), image.getAttribute('data-src')
  )
  if (!imageUrl) return null
  return buildPayload(imageUrl, image.alt || sourcePayload.altText, image.naturalWidth, image.naturalHeight)
}

async function advanceCarousel(carousel, direction) {
  const control = carouselControl(carousel, direction)
  if (!control) return false
  const before = carouselPayload(carousel, {})?.imageUrl
  control.click()
  for (let elapsed = 0; elapsed < 2500; elapsed += 100) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    const after = carouselPayload(carousel, {})?.imageUrl
    if (after && after !== before) return true
  }
  return false
}

function activeNoteIndex({ root, track }) {
  const active = track.querySelector(':scope > .swiper-slide-active')
  const index = active && noteSlideIndex(active)
  if (index != null) return index
  const bullets = [...root.querySelectorAll('.swiper-pagination-bullet')]
  const selected = bullets.findIndex((item) => item.classList.contains('swiper-pagination-bullet-active'))
  if (selected >= 0) return selected
  const current = Number(noteCounter(root)?.[1])
  return current > 0 ? current - 1 : noteSlides(track).indexOf(active)
}

async function readNoteCarousel(carousel, sourcePayload, onProgress) {
  const { root, track, count } = carousel
  const initial = activeNoteIndex(carousel)
  const limit = Math.min(count, MAX_GROUP_IMAGES)
  const collected = new Map()
  const sameNote = () => track.isConnected && root.contains(track) && location.href === sourcePayload.pageUrl
  // Read the complete track before clicking anything. Looping Swipers may
  // reorder slides, and offscreen images need not have a natural size yet.
  const scan = () => {
    if (!sameNote()) return
    const slides = noteSlides(track)
    for (const [position, slide] of slides.entries()) {
      let index = noteSlideIndex(slide)
      if (index == null && slides.length === count) index = position
      if (index == null && slide.matches('.swiper-slide-active')) index = activeNoteIndex(carousel)
      if (index == null) continue
      if (index < 0 || index >= limit || collected.has(index)) continue
      const video = slide.querySelector('video')
      if (video) {
        const videoItem = videoPayload(video)
        if (videoItem) { collected.set(index, videoItem); onProgress(collected.size) }
        continue
      }
      const media = noteSlideMedia(slide)
      if (!media) continue
      const { element: image, imageUrl } = media
      collected.set(index, buildPayload(imageUrl, image.alt, image.naturalWidth, image.naturalHeight))
      onProgress(collected.size)
    }
  }
  const moveTo = async (target) => {
    for (let step = 0; step < MAX_GROUP_IMAGES && sameNote(); step++) {
      const current = activeNoteIndex(carousel)
      if (current === target) return true
      if (current < 0) return false
      const control = carouselControl(carousel, current < target ? 'next' : 'previous') ||
        root.querySelectorAll('.swiper-pagination-bullet')[target]
      if (!control) return false
      control.click()
      for (let i = 0; i < 20 && sameNote() && activeNoteIndex(carousel) === current; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      if (!sameNote() || activeNoteIndex(carousel) === current) return false
      // Let the transition finish before sending another click.
      await new Promise((resolve) => setTimeout(resolve, 350))
      scan()
    }
    return sameNote() && activeNoteIndex(carousel) === target
  }
  scan()
  let restored = true
  if (collected.size < limit && initial >= 0) {
    try {
      for (let i = 0; i < limit && sameNote(); i++) {
        if (collected.has(i)) continue
        if (!await moveTo(i)) break
        for (let retry = 0; retry < 10 && sameNote() && !collected.has(i); retry++) {
          await new Promise((resolve) => setTimeout(resolve, 100))
          scan()
        }
      }
    } finally {
      restored = await moveTo(initial)
    }
  }
  if (!sameNote()) throw new Error('笔记已切换，请重试')
  const payloads = new Map()
  for (const [, payload] of [...collected].sort(([a], [b]) => a - b)) {
    if (!payloads.has(payload.imageUrl)) payloads.set(payload.imageUrl, payload)
  }
  return { payloads: [...payloads.values()], incomplete: collected.size < count || !restored }
}

async function readCarousel(carousel, sourcePayload, onProgress = () => undefined) {
  if (carousel.staticGroup) {
    const items = readPostMedia(carousel.root)
    return { payloads: items.slice(0, MAX_GROUP_IMAGES), incomplete: items.length > MAX_GROUP_IMAGES }
  }
  if (carousel.track) return readNoteCarousel(carousel, sourcePayload, onProgress)
  const initial = carouselPayload(carousel, sourcePayload)
  if (!initial) return { payloads: [], incomplete: true }
  let stepsBack = 0, stepsForward = 0, incomplete = false
  const payloads = new Map()
  const addCurrent = () => {
    const payload = carouselPayload(carousel, sourcePayload)
    if (payload && !payloads.has(payload.imageUrl)) {
      payloads.set(payload.imageUrl, payload)
      onProgress(payloads.size)
    }
  }
  try {
    while (stepsBack < MAX_GROUP_IMAGES - 1 && carouselControl(carousel, 'previous')) {
      if (!await advanceCarousel(carousel, 'previous')) { incomplete = true; break }
      stepsBack++
    }
    if (stepsBack >= MAX_GROUP_IMAGES - 1 && carouselControl(carousel, 'previous')) incomplete = true
    addCurrent()
    while (stepsForward < MAX_GROUP_IMAGES - 1 && carouselControl(carousel, 'next')) {
      if (!await advanceCarousel(carousel, 'next')) { incomplete = true; break }
      stepsForward++
      addCurrent()
    }
    if (stepsForward >= MAX_GROUP_IMAGES - 1 && carouselControl(carousel, 'next')) incomplete = true
  } finally {
    // Return the reader to the image that was visible before the user clicked.
    for (let remaining = Math.max(0, stepsForward - stepsBack); remaining > 0; remaining--) {
      if (!await advanceCarousel(carousel, 'previous')) { incomplete = true; break }
    }
  }
  return { payloads: [...payloads.values()], incomplete }
}
