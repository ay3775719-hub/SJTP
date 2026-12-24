import { createServer } from 'node:http'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import electronPath from 'electron'
import { _electron, errors } from 'playwright-core'
import sharp from 'sharp'

const mainEntry = fileURLToPath(new URL('../out/main/index.js', import.meta.url))
const videoFixture = fileURLToPath(new URL('./fixtures/sample-96x64.webm', import.meta.url))
const fixtures = [
  { name: 'red-sample.png', width: 640, height: 480, background: '#d93829' },
  { name: 'blue-sample.png', width: 480, height: 640, background: '#2563eb' },
  { name: 'green-sample.png', width: 600, height: 600, background: '#22a559' }
]

async function eventually(check) {
  const deadline = performance.now() + 5_000
  for (;;) {
    try {
      await check()
      return
    } catch (error) {
      if (!(error instanceof assert.AssertionError) || performance.now() >= deadline) throw error
    }
    await delay(50)
  }
}

async function waitForExit(child, timeout) {
  if (child.exitCode !== null || child.signalCode !== null) return [child.exitCode, child.signalCode]
  try {
    return await once(child, 'exit', { signal: AbortSignal.timeout(timeout) })
  } catch (error) {
    if (error.name !== 'AbortError') throw error
    throw new Error(`Electron did not exit within ${timeout} ms`, { cause: error })
  }
}

async function closeApp(electronApp, child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return

  await Promise.race([
    electronApp.close().catch(() => undefined),
    delay(5_000, undefined, { ref: false })
  ])
  if (child.exitCode !== null || child.signalCode !== null) return

  // Playwright starts Electron through a shell on Windows. Kill the owned tree.
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true, stdio: 'ignore', timeout: 3_000
    })
    if (result.status !== 0) child.kill('SIGKILL')
  } else {
    child.kill('SIGKILL')
  }
  await waitForExit(child, 5_000)
}

async function dragAssetToFolder(page, source, folder) {
  // Only fall back if Chromium did not deliver Muse's asset drop to the row.
  const observeDrop = await folder.evaluateHandle((row) => {
    let delivered = false
    const onDrop = (event) => {
      if (event.dataTransfer?.types.includes('application/x-muse-asset-id')) delivered = true
    }
    row.addEventListener('drop', onDrop, true)
    return () => {
      row.removeEventListener('drop', onDrop, true)
      return delivered
    }
  })
  let delivered
  try {
    await source.dragTo(folder, { timeout: 3_000 })
  } catch (error) {
    if (!(error instanceof errors.TimeoutError)) throw error
  } finally {
    delivered = await observeDrop.evaluate((stop) => stop())
    await observeDrop.dispose()
  }
  if (delivered) return

  const dataTransfer = await page.evaluateHandle(() => new DataTransfer())
  try {
    await source.dispatchEvent('dragstart', { dataTransfer })
    for (const event of ['dragenter', 'dragover', 'drop']) {
      await folder.dispatchEvent(event, { dataTransfer })
    }
    await source.dispatchEvent('dragend', { dataTransfer })
  } finally {
    await dataTransfer.dispose()
  }
}

describe('Muse Electron E2E', { concurrency: false, timeout: 120_000 }, () => {
  let tempRoot
  let electronApp
  let childProcess
  let page
  let cards
  let fixturePaths
  let huntServer
  let huntOrigin
  const pageErrors = []
  const consoleErrors = []
  const recordPageError = (error) => pageErrors.push(error.stack ?? error.message)
  const recordConsoleError = (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text())
  }
  const assertNoRendererErrors = () => {
    assert.deepEqual({ pageErrors, consoleErrors }, { pageErrors: [], consoleErrors: [] })
  }
  const sidebarCount = (name) => page.locator('.sidebar .sidebar-item')
    .filter({ has: page.getByText(name, { exact: true }) })
    .locator('.sidebar-count')
  const capture = async (name) => {
    if (!process.env.MUSE_HUNT_SCREENSHOTS) return
    await page.screenshot({ path: join(process.env.MUSE_HUNT_SCREENSHOTS, name + '.png'), animations: 'disabled' })
  }
  const isMaximized = () => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isMaximized())

  before(async () => {
    assert.ok(existsSync(mainEntry), 'Missing out/main/index.js. Run npm run build before npm run test:e2e.')
    assert.ok(typeof electronPath === 'string' && existsSync(electronPath), 'The installed Electron executable is required.')

    tempRoot = await mkdtemp(resolve(tmpdir(), 'muse-e2e-'))
    const userData = join(tempRoot, 'userData')
    const library = join(tempRoot, 'library')
    const fixtureDir = join(tempRoot, 'fixtures')
    await Promise.all([userData, library, fixtureDir].map((directory) => mkdir(directory)))
    fixturePaths = await Promise.all(fixtures.map(async ({ name, width, height, background }) => {
      const path = join(fixtureDir, name)
      await sharp({ create: { width, height, channels: 3, background } }).png().toFile(path)
      return path
    }))

    // Keep the hunt fixtures distinct from the gallery fixtures even after moving them to Trash.
    const [image, video] = await Promise.all([
      sharp({create:{width:480,height:320,channels:3,background:'#3980a9'}}).png().toBuffer(),
      readFile(videoFixture).then(bytes => Buffer.concat([bytes, Buffer.from([0xec, 0x81, 0])])) // EBML Void
    ])
    huntServer = createServer((request, response) => {
      if (request.url === '/frame.png') response.writeHead(200, { 'Content-Type': 'image/png' }).end(image)
      else if (request.url === '/clip.webm') response.writeHead(200, { 'Content-Type': 'video/webm' }).end(video)
      else response.writeHead(404).end()
    })
    await new Promise(resolve => huntServer.listen(0, '127.0.0.1', resolve))
    huntOrigin = 'http://127.0.0.1:' + huntServer.address().port
    const env = { ...process.env, MUSE_E2E_HUNT_ORIGIN: huntOrigin, MUSE_E2E_HUNT_THROTTLE: '1', MUSE_LIBRARY_PATH: library, MUSE_USER_DATA_PATH: userData, MUSE_E2E_MODE: '1' }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.ELECTRON_RENDERER_URL
    delete env.MUSE_CAPTURE_PATH
    delete env.MUSE_SEMANTIC_MODEL_ROOT
    delete env.MUSE_VISUAL_MODEL_ROOT
    electronApp = await _electron.launch({ executablePath: electronPath, args: [mainEntry], env, timeout: 25_000 })
    childProcess = electronApp.process()
    page = await electronApp.firstWindow({ timeout: 15_000 })
    page.on('pageerror', recordPageError)
    page.on('console', recordConsoleError)
    page.setDefaultTimeout(5_000)
    await page.waitForLoadState('domcontentloaded')
    await Promise.all(['.sidebar', '.asset-workspace', '.inspector'].map((selector) => page.locator(selector).waitFor()))
    // Include errors emitted during startup before the page listeners attached.
    const startupPageErrors = await page.pageErrors()
    const startupConsole = await page.consoleMessages()
    startupPageErrors.forEach(recordPageError)
    startupConsole.forEach(recordConsoleError)
    cards = page.locator('.asset-workspace .asset-card')
  })

  after(async () => {
    try {
      if (electronApp) await closeApp(electronApp, childProcess)
    } finally {
      huntServer?.close()
      if (tempRoot) {
        try {
          await rm(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
        } catch (error) {
          if (process.platform !== 'win32' || !['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error.code)) throw error
        }
      }
    }
  })

  it('启动 Muse 并暴露真实 preload 桥接和三栏界面', async () => {
    assert.equal(await page.title(), 'Muse')
    assert.equal(await page.evaluate(() => Boolean(window.muse && window.muse.window && window.muse.assets)), true)
    for (const selector of ['.sidebar', '.asset-workspace', '.inspector']) {
      assert.ok(await page.locator(selector).isVisible(), `${selector} should be visible`)
    }
    assert.deepEqual(pageErrors, [])
  })

  it('切换窗口最大化、处理标题栏双击并恢复最小化窗口', async () => {
    const toggleMaximize = page.getByRole('button', { name: '最大化或还原', exact: true })
    await toggleMaximize.click()
    await eventually(async () => assert.equal(await isMaximized(), true, '窗口控制按钮应最大化窗口'))
    await toggleMaximize.click()
    await eventually(async () => assert.equal(await isMaximized(), false, '再次点击应还原窗口'))

    await page.locator('#asset-search').dblclick()
    await delay(300) // Give an unexpected asynchronous maximize IPC time to arrive.
    assert.equal(await isMaximized(), false, '双击搜索输入框应保持窗口未最大化')

    // Electron's native drag region can swallow mouse clicks. Dispatch directly
    // on the blank header to exercise its React handler and the preload bridge.
    await page.locator('.gallery-toolbar').dispatchEvent('dblclick', { button: 0, detail: 2 })
    await eventually(async () => assert.equal(await isMaximized(), true, '双击画廊标题栏空白处应最大化窗口'))
    await toggleMaximize.click()
    await eventually(async () => assert.equal(await isMaximized(), false, '窗口应恢复未最大化'))

    const isMinimized = () => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isMinimized())
    await page.getByRole('button', { name: '最小化', exact: true }).click()
    try {
      await eventually(async () => assert.equal(await isMinimized(), true, '窗口应最小化'))
    } finally {
      await electronApp.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows()[0]
        win.restore()
        win.show()
        win.focus()
      })
    }
    await eventually(async () => assert.equal(await isMinimized(), false, '窗口应恢复可操作状态'))
    assertNoRendererErrors()
  })

  it('经 IPC 导入三张 PNG 并实时更新全部素材和未分类计数', async () => {
    const { imported } = await page.evaluate((paths) => window.muse.assets.importPaths(paths), fixturePaths)
    assert.equal(imported.length, 3)
    await eventually(async () => {
      assert.equal(await cards.count(), 3, '画廊应渲染三张素材卡片')
      assert.deepEqual(await sidebarCount('全部素材').allTextContents(), ['3'])
      assert.deepEqual(await sidebarCount('视频').allTextContents(), ['0'])
      assert.deepEqual(await sidebarCount('未分类').allTextContents(), ['3'])
    })
  })

  it('AI 找图支持通道和模型快照、连续审核、视频播放、分组、图库跳转、撤回与键盘隔离', async () => {
    const total = () => page.evaluate(async () => (await window.muse.assets.list({})).total)
    const beforeCount = await total()
    assert.equal(beforeCount, 3)
    await cards.first().click()
    await page.locator('.asset-card.selected').first().waitFor()
    await page.locator('.sidebar-item').filter({ hasText: 'AI 找图' }).click()
    const root = page.locator('main[data-hunt-root]')
    await root.waitFor({ timeout: 10000 })
    try {
      await capture('empty')
      const collector=root.getByRole('button',{name:'选择采集通道'})
      await collector.waitFor()
      assert.ok(await collector.evaluate(el => el.classList.contains('no-drag') && getComputedStyle(el).webkitAppRegion==='no-drag'))
      assert.match(await collector.textContent(),/ego-browser/)
      await collector.click()
      const channels=page.locator('[data-collector-picker]')
      await channels.getByRole('button',{name:'刷新采集通道'}).click()
      await eventually(async()=>assert.equal(await channels.getByRole('button',{name:'使用 OpenCLI'}).isEnabled(),true))
      await capture('collector-picker')
      await channels.getByRole('button',{name:'使用 OpenCLI'}).click()
      await eventually(async()=>assert.match(await collector.textContent(), /OpenCLI/))
      const picker=root.getByRole('button',{name:'选择 AI 引擎与模型'})
      await picker.waitFor()
      assert.ok(await picker.evaluate(el => el.classList.contains('no-drag') && getComputedStyle(el).webkitAppRegion === 'no-drag'))
      await picker.click()
      const pop=page.locator('[data-engine-picker]')
      await pop.getByRole('tab',{name:'豆包'}).click()
      await pop.getByRole('button',{name:'Doubao 2.1 Pro'}).click()
      await pop.getByRole('button',{name:'中',exact:true}).click()
      assert.equal(await pop.getByRole('button', { name: 'Doubao 2.1 Pro' }).getAttribute('aria-pressed'), 'true')
      await capture('engine-picker')
      await pop.getByRole('button',{name:'应用设置'}).click()
      await eventually(async () => assert.match(await picker.textContent(), /豆包 · Doubao 2.1 Pro · 中/))
      await capture('dual-selectors')
      await root.getByRole('button', { name:'新建找图任务' }).click()
      const dialog = page.getByRole('dialog')
      await dialog.waitFor()
      for (const [label, value] of [['每批数量','8'],['并发数','2'],['目标组数','10'],['轮次上限','40'],['保存策略','keep_group']])
        assert.equal(await dialog.getByLabel(label, {exact:true}).inputValue(),value)
      for (const platform of ['小红书','抖音','Instagram']) {
        assert.equal(await dialog.getByRole('button',{name:platform,exact:true}).getAttribute('aria-pressed'),String(platform==='小红书'))
      }
      await dialog.getByText('沿用当前设置 · OpenCLI',{exact:true}).waitFor()
      await capture('create')
      await dialog.getByRole('button',{name:'更改采集通道'}).click()
      await channels.getByRole('button',{name:'使用 ego-browser'}).click()
      await dialog.getByText('仅本次 · ego-browser',{exact:true}).waitFor()
      await dialog.getByRole('button',{name:'更改',exact:true}).click()
      await pop.getByRole('tab',{name:'WorkBuddy'}).click()
      await pop.getByRole('button',{name:'GLM-5.3'}).click()
      await pop.getByRole('button', { name: '高', exact: true }).click()
      await pop.getByRole('button',{name:'仅本次使用'}).click()
      await pop.waitFor({ state: 'hidden' })
      await dialog.getByText('仅本次 · WorkBuddy · GLM-5.3 · 高', { exact: true }).waitFor()
      await capture('task-override')
      await page.keyboard.press('Shift+Tab')
      assert.ok(await dialog.evaluate(el => el.contains(document.activeElement)))
      await page.keyboard.press('Tab')
      assert.ok(await dialog.evaluate(el => el.contains(document.activeElement)))
      await dialog.getByRole('tab',{name:'AI 智能找图'}).focus()
      await page.keyboard.press('ArrowRight')
      await dialog.getByRole('textbox',{name:'作品链接'}).fill('https://www.instagram.com/p/sample/\nhttps://www.douyin.com/video/123')
      await dialog.getByRole('button', {name:'先生成方案草案'}).click()
      await dialog.getByRole('heading', {name:'确认找图方案'}).waitFor()
      const [draft] = await page.evaluate(() => window.muse.hunt.listTasks())
      assert.equal(draft.state, 'draft')
      assert.equal(draft.config.collector,'ego-browser')
      assert.equal(await page.evaluate(async()=>(await window.muse.hunt.getCapabilities()).collector),'opencli')
      assert.deepEqual(draft.config.brain, { engineId: 'workbuddy-cli', modelId: 'glm-5.3', effort: 'high' })
      assert.equal((await page.evaluate(()=>window.muse.hunt.getBrainConfig())).engineId,'doubao-cli')
      assert.deepEqual(draft.platforms, ['instagram','douyin'])
      assert.equal(draft.turnsUsed, 0)
      await page.keyboard.press('Escape')
      await dialog.waitFor({state:'hidden'})
      await root.getByText('WorkBuddy · GLM-5.3 · 高', { exact: true }).first().waitFor()
      await root.locator('section').getByText('ego-browser',{exact:true}).first().waitFor()
      // Both fixtures fail the local size filter. Offline review must use zero AI turns.
      const id = await page.evaluate(async origin => {
        const task = await window.muse.hunt.createAndStart({mode:'current_page',title:'山海影像',savePolicy:'stage_all',minLongEdge:2000})
        const receipt = await window.muse.hunt.submitExtensionGroup(crypto.randomUUID(),{
          taskId:task.id,provider:'instagram',postKey:'test-mixed',title:'海岸与旷野',pageUrl:'https://www.instagram.com/p/test-mixed/',
          coverage:'complete',expectedCount:2,items:[
            {position:0,mediaType:'image',mediaUrl:origin+'/frame.png'},
            {position:1,mediaType:'video',mediaUrl:origin+'/clip.webm'}
          ]
        })
        return receipt.taskId
      },huntOrigin)
      await eventually(async () => {
        const detail = await page.evaluate(taskId => window.muse.hunt.getTaskDetail(taskId), id)
        assert.equal(detail.state, 'completed', detail.errorMessage ?? detail.pauseReason ?? detail.state)
      })
      const result=await page.evaluate(taskId=>window.muse.hunt.getTaskDetail(taskId),id)
      assert.equal(result.turnsUsed,0)
      assert.equal(result.config.collector,'opencli')
      assert.deepEqual(result.config.brain,{engineId:'doubao-cli',modelId:'5',effort:'medium'})
      assert.equal(result.stats.review,2,JSON.stringify({stats:result.stats,policy:result.savePolicy,items:result.items.map(({state,reason,errorMessage,durationMs})=>({state,reason,errorMessage,durationMs}))}))
      assert.ok(result.items[1].durationMs>0)
      await root.getByRole('tab',{name:/待审核\s*1/}).click()
      await root.getByText('混合媒体',{exact:true}).waitFor()
      assert.equal(await root.locator('section').getByText('OpenCLI',{exact:true}).count(),0)
      for (const scope of ['nav', 'section']) {
        await root.locator(scope).getByText('豆包 · Doubao 2.1 Pro · 中', { exact: true }).first().waitFor()
      }
      const group=root.getByRole('button',{name:'展开第 01 组'})
      await group.click()
      const items=root.locator('[data-hunt-item]')
      await items.nth(1).waitFor()
      await page.waitForFunction(()=>Array.from(document.querySelectorAll('[data-hunt-item] img')).filter(img=>img.naturalWidth>0).length===2)
      assert.match(await items.nth(1).textContent(),/\d+:\d\d/)
      await capture('mixed')
      await items.nth(1).click()
      await dialog.getByRole('button',{name:'立即入库'}).waitFor()
      await capture('review')
      await page.keyboard.press('Delete')
      await page.keyboard.press('Escape')
      await dialog.waitFor({state:'hidden'})
      const taskDetail = () => page.evaluate(taskId => window.muse.hunt.getTaskDetail(taskId), id)
      await root.getByRole('button', { name: '一键审核', exact: true }).click()
      await dialog.getByText('1 / 2', { exact: true }).waitFor()
      await page.keyboard.press('ArrowRight')
      await dialog.getByText('2 / 2', { exact: true }).waitFor()
      const player = dialog.locator('video[controls]')
      assert.equal(await player.getAttribute('src'), 'muse://local/hunt-media/' + result.items[1].id)
      await eventually(async () => assert.ok(await player.evaluate(el => el.readyState >= 1 && el.duration > 0)))
      await player.evaluate(async el => {
        el.muted = true
        await el.play()
      })
      await eventually(async () => assert.ok(await player.evaluate(el => el.currentTime > 0)))
      await player.evaluate(el => el.pause())
      await capture('review-video')
      await page.keyboard.press('ArrowLeft')
      await dialog.getByText('1 / 2', { exact: true }).waitFor()
      await page.keyboard.press('Enter')
      await dialog.getByText('2 / 2', { exact: true }).waitFor()
      assert.equal((await taskDetail()).activeAssetIds.length, 1)
      await page.keyboard.press('Escape')
      await dialog.waitFor({state:'hidden'})

      await root.getByRole('button', { name: '新建文件夹', exact: true }).click()
      await dialog.getByLabel('新文件夹名称').fill('找图精选')
      await dialog.getByRole('button', { name: '创建并选中' }).click()
      await dialog.waitFor({state:'hidden'})
      const destination = root.getByLabel('任务目标文件夹')
      await eventually(async () => assert.ok(await destination.inputValue()))
      const folderId = await destination.inputValue()
      await destination.selectOption('')
      await eventually(async () => assert.equal((await taskDetail()).folderId, null))
      await destination.selectOption(folderId)
      await root.getByRole('button', { name: '已入库归入此分组' }).click()
      const folderCount = () => page.evaluate(async folderId => (await window.muse.assets.list({folderId})).total, folderId)
      const targetRow = page.locator('.folder-sidebar-row').filter({hasText:'找图精选'})
      await eventually(async () => {
        assert.equal(await folderCount(), 1)
        assert.deepEqual(await targetRow.locator('.sidebar-count').allTextContents(), ['1'])
      })
      await page.locator('.notice-dismiss').evaluateAll(buttons => buttons.forEach(button => button.click()))
      await capture('summary')
      await root.getByRole('button', { name: '一键全部待审核入库（1）' }).click()
      await eventually(async () => assert.equal(await folderCount(), 2))
      const importedTask = await taskDetail()
      assert.equal(importedTask.turnsUsed, 0)
      assert.equal(importedTask.stats.review, 0)
      await root.getByRole('button', { name: '在图库中查看（2）' }).click()
      await eventually(async () => {
        assert.equal(await page.locator('.gallery-title strong').textContent(), 'AI 找图结果：山海影像')
        assert.equal(await cards.count(), 2)
      })
      await capture('gallery-result')
      await page.locator('button[title="退出找图结果，返回全部素材"]').click()
      await eventually(async () => assert.equal(await cards.count(), beforeCount + 2))
      await page.locator('.sidebar-item').filter({hasText:'AI 找图'}).click()
      await root.getByRole('button', { name: '撤回已入库到回收站' }).click()
      assert.match(await dialog.textContent(), /2 项素材移入回收站/)
      await capture('withdraw')
      await dialog.getByRole('button', { name: '确认移入回收站' }).click()
      await dialog.waitFor({state:'hidden'})
      await eventually(async () => {
        assert.equal((await taskDetail()).activeAssetIds.length, 0)
        const trashed = await page.evaluate(async () => (await window.muse.assets.list({deleted:true})).items.map(i=>i.id))
        assert.ok(importedTask.activeAssetIds.every(assetId => trashed.includes(assetId)))
        assert.equal(await total(), beforeCount)
      })
      await page.locator('.notice-dismiss').evaluateAll(buttons => buttons.forEach(button => button.click()))
      await page.keyboard.press('Delete')
      await page.keyboard.press('Backspace')
      await page.keyboard.press('Control+a')
      await page.keyboard.press('Control+z')
      await page.keyboard.press('5')
      await delay(240)
      assert.equal(await total(),beforeCount)
      assert.equal(await page.evaluate(async()=> (await window.muse.assets.list({})).items.some(i=>i.rating===5)),false)
      assertNoRendererErrors()
    } finally {
      await page.keyboard.press('Escape')
      await page.locator('.sidebar-item').filter({ hasText: '全部素材' }).click()
      await cards.first().waitFor()
    }
    await eventually(async () => assert.equal(await cards.count(),beforeCount))
  })

  it('短时限流后原地换引擎并继续，保留暂存文件和全局默认设置', async () => {
    const before = await page.evaluate(() => window.muse.hunt.getBrainConfig())
    const id = await page.evaluate(async origin => {
      const task = await window.muse.hunt.createAndStart({
        mode: 'current_page', title: '暮色山海 · 限流续跑', savePolicy: 'stage_all', dedupeAcrossTasks: false,
        brain: {engineId:'codex-chatgpt',modelId:'gpt-offline',effort:'high'}
      })
      await window.muse.hunt.submitExtensionGroup(crypto.randomUUID(), {
        taskId: task.id, provider: 'xiaohongshu', postKey: 'offline-test', pageUrl: 'https://www.xiaohongshu.com/explore/offline-test',
        title: '暮色山海', coverage:'complete', expectedCount:1,
        items:[{position:0,mediaType:'image',mediaUrl:origin+'/frame.png'}]
      })
      return task.id
    }, huntOrigin)
    const read = () => page.evaluate(taskId => window.muse.hunt.getTaskDetail(taskId), id)
    await eventually(async () => assert.equal((await read()).pauseReason, 'engine_rate_limit'))
    const paused = await read()
    assert.ok(paused.items[0].cacheKey)
    await page.locator('.sidebar-item').filter({hasText:'AI 找图'}).click()
    const root = page.locator('main[data-hunt-root]')
    try {
      await root.getByRole('tab', {name:/进行中/}).click()
      await root.locator('nav').getByText(paused.title, {exact:true}).click()
      const notice = root.locator('[data-hunt-pause="engine_rate_limit"]')
      await notice.waitFor({timeout:5000})
      assert.match(await notice.textContent(),/触发短时并发限流/)
      assert.doesNotMatch(await notice.textContent(),/额度已用完/)
      // Clear the document selection left by the previous Ctrl+A shortcut isolation check.
      await page.evaluate(() => window.getSelection()?.removeAllRanges())
      await capture('rate-limit')
      await notice.getByRole('button',{name:'切换引擎'}).click()
      const panel = page.locator('[data-engine-picker]')
      await panel.getByRole('tab',{name:'WorkBuddy'}).click()
      await panel.getByRole('button',{name:'GLM-5.3'}).click()
      await panel.getByRole('button',{name:'低',exact:true}).click()
      await capture('switch-task-engine')
      await panel.getByRole('button',{name:'应用到本任务'}).click()
      await panel.waitFor({state:'hidden'})
      const changed = await read()
      assert.equal(changed.state,'paused')
      assert.deepEqual(changed.config.brain,{engineId:'workbuddy-cli',modelId:'glm-5.3',effort:'low'})
      assert.equal(changed.checkpoint.modelId,'glm-5.3')
      await root.locator('section').getByText('WorkBuddy · GLM-5.3 · 低',{exact:true}).first().waitFor()
      await root.locator('[data-hunt-pause="engine_changed"]').waitFor()
      await capture('engine-changed')
      await root.getByRole('button',{name:'继续任务'}).click()
      await eventually(async () => assert.equal((await read()).state,'completed'))
      const done = await read()
      assert.equal(done.items[0].id,paused.items[0].id)
      assert.equal(done.items[0].cacheKey,paused.items[0].cacheKey)
      assert.equal(done.items[0].attempts,paused.items[0].attempts)
      assert.equal(done.items[0].state,'review')
      assert.equal(done.turnsUsed,0)
      const after = await page.evaluate(() => window.muse.hunt.getBrainConfig())
      assert.equal(after.engineId,before.engineId)
      assert.deepEqual(after.selections,before.selections)
      assertNoRendererErrors()
    } finally {
      await page.keyboard.press('Escape')
      await page.locator('.sidebar-item').filter({hasText:'全部素材'}).click()
      await cards.first().waitFor()
    }
  })

  it('创建文件夹并将第一张素材拖入文件夹', async () => {
    const folderName = '测试分组'
    await page.getByRole('button', { name: '新建文件夹', exact: true }).click()
    const dialog = page.locator('.input-dialog')
    await dialog.locator('input').fill(folderName)
    await dialog.getByRole('button', { name: '创建', exact: true }).click()
    const folder = page.locator('.folder-sidebar-row').filter({ has: page.getByText(folderName, { exact: true }) })
    await folder.waitFor()
    await dragAssetToFolder(page, cards.first(), folder)

    await page.locator('.notice-toast.success').filter({ hasText: '已添加 1 项素材到“测试分组”' }).waitFor()
    await eventually(async () => {
      assert.deepEqual(await folder.locator('.sidebar-count').allTextContents(), ['1'])
      assert.deepEqual(await sidebarCount('未分类').allTextContents(), ['2'])
    })
    assert.equal(await page.locator('.notice-toast.error').count(), 0)
    assertNoRendererErrors()
  })

  it('设置五星评分、按最低评分筛选并清除活跃筛选', async () => {
    const first = cards.first()
    const filename = await first.getAttribute('aria-label')
    await first.click()
    const fiveStars = page.locator('.inspector').getByRole('button', { name: '评分 5 星', exact: true })
    await fiveStars.click()
    await eventually(async () => assert.equal(await fiveStars.getAttribute('aria-pressed'), 'true'))

    await page.keyboard.press('Escape')
    await page.locator('button[title^="筛选"]').click()
    const popover = page.locator('.filter-popover')
    await popover.waitFor()
    await popover.getByRole('group', { name: '最低评分' }).getByRole('button', { name: '4★+', exact: true }).click()

    const activeFilters = page.locator('.active-filter-bar')
    await activeFilters.getByText('4★+', { exact: true }).waitFor()
    await eventually(async () => {
      assert.match(await page.locator('.gallery-title').textContent(), /1 项素材/)
      assert.equal(await cards.count(), 1)
      assert.equal(await cards.first().getAttribute('aria-label'), filename)
    })

    await activeFilters.getByRole('button', { name: '清除全部', exact: true }).click()
    await activeFilters.waitFor({ state: 'detached' })
    await eventually(async () => assert.equal(await cards.count(), 3))
  })

  it('使用空格打开和关闭 PNG 大图预览', async () => {
    await cards.first().click()
    await page.keyboard.press('Space')
    const preview = page.locator('.preview-overlay')
    await preview.waitFor()
    assert.match(await preview.locator('.preview-top > span:first-child').textContent(), /\.png/)
    await page.keyboard.press('Space')
    await preview.waitFor({ state: 'detached' })
  })

  it('多选两张素材并使用快捷键控制并排对比', async () => {
    await cards.first().click()
    await cards.nth(1).click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] })
    await page.locator('.selection-action-bar').getByText('已选择 2 项', { exact: true }).waitFor()

    await page.keyboard.press('c')
    const compare = page.locator('.compare-overlay')
    await compare.waitFor()
    assert.match(await compare.locator('#compare-title').textContent(), /并排对比 · 2 张/)
    assert.equal(await compare.locator('.compare-pane').count(), 2)
    const sync = compare.locator('button.compare-sync')
    assert.equal(await sync.getAttribute('aria-pressed'), 'true')
    await page.keyboard.press('s')
    await eventually(async () => assert.equal(await sync.getAttribute('aria-pressed'), 'false'))
    await page.keyboard.press('Escape')
    await compare.waitFor({ state: 'detached' })
  })

  it('按构图方向筛为一张竖图并清除筛选恢复全部素材', async () => {
    await page.keyboard.press('Escape')
    await page.locator('button[title^="筛选"]').click()
    await page.locator('.filter-popover').getByRole('group', { name: '构图方向' }).getByRole('button', { name: '竖图', exact: true }).click()
    const activeFilters = page.getByRole('group', { name: '活跃筛选' })
    await activeFilters.getByText('竖图', { exact: true }).waitFor()
    await eventually(async () => {
      assert.equal(await cards.count(), 1)
      assert.equal(await cards.first().getAttribute('aria-label'), 'blue-sample.png')
    })
    await activeFilters.getByRole('button', { name: '清除全部', exact: true }).click()
    await eventually(async () => assert.equal(await cards.count(), 3))
  })

  it('失焦保存单图备注，并按备注关键词搜索命中原图', async () => {
    const red = cards.and(page.getByRole('button', { name: 'red-sample.png', exact: true }))
    await red.click()
    const note = page.getByRole('textbox', { name: '备注', exact: true })
    await note.fill('法式冷感棚拍提示词')
    await page.locator('.asset-notes h3').click()
    await page.locator('.asset-notes [role="status"]').filter({ hasText: /^已保存$/ }).waitFor()

    const search = page.locator('#asset-search')
    await search.fill('棚拍提示词')
    await search.press('Enter')
    await eventually(async () => {
      assert.equal(await cards.count(), 1)
      assert.equal(await red.count(), 1)
    })
    await page.getByRole('button', { name: '清空搜索', exact: true }).click()
    await eventually(async () => assert.equal(await cards.count(), 3))
    await red.click()
    assert.equal(await note.inputValue(), '法式冷感棚拍提示词')
  })

  it('按主色调过滤同色系，清除后恢复全部素材', async () => {
    const red = cards.and(page.getByRole('button', { name: 'red-sample.png', exact: true }))
    await red.click()
    await page.getByRole('button', { name: '按主色调找同色系', exact: true }).click()
    const activeFilters = page.locator('.active-filter-bar')
    await activeFilters.getByText(/^同色系 #[0-9A-F]{6}$/).waitFor()
    await eventually(async () => {
      assert.equal(await cards.count(), 1)
      assert.equal(await red.count(), 1)
    })
    await activeFilters.getByRole('button', { name: '清除全部', exact: true }).click()
    await activeFilters.waitFor({ state: 'detached' })
    await eventually(async () => assert.equal(await cards.count(), 3))
  })

  it('叠加标签交集，通过侧边栏重命名并合并标签', async () => {
    const tagRow = (name) => page.locator('.tag-sidebar-row').filter({ has: page.getByText(name, { exact: true }) })
    const title = page.locator('.gallery-title strong')
    for (const name of ['冷调', '棚拍']) {
      await page.getByRole('button', { name: '新建标签', exact: true }).click()
      const form = page.locator('.input-dialog')
      await form.locator('input').fill(name)
      await form.getByRole('button', { name: '创建', exact: true }).click()
      await tagRow(name).waitFor()
    }
    await page.evaluate(async () => {
      const { items } = await window.muse.assets.list()
      const tags = await window.muse.tags.list()
      const id = (filename) => items.find((item) => item.filename === filename).id
      const tagId = (name) => tags.find((tag) => tag.name === name).id
      await window.muse.tags.attach([id('red-sample.png'), id('blue-sample.png')], tagId('冷调'))
      await window.muse.tags.attach([id('blue-sample.png'), id('green-sample.png')], tagId('棚拍'))
    })
    await eventually(async () => {
      assert.deepEqual(await sidebarCount('冷调').allTextContents(), ['2'])
      assert.deepEqual(await sidebarCount('棚拍').allTextContents(), ['2'])
    })

    await tagRow('冷调').locator('.sidebar-item').click()
    await eventually(async () => assert.equal(await cards.count(), 2))
    await tagRow('棚拍').locator('.sidebar-item').click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] })
    await eventually(async () => {
      assert.equal(await title.textContent(), '冷调 + 棚拍')
      assert.deepEqual(await cards.evaluateAll((items) => items.map((card) => card.getAttribute('aria-label'))), ['blue-sample.png'])
    })
    await page.getByRole('button', { name: '移除筛选：# 棚拍', exact: true }).click()
    await eventually(async () => assert.equal(await cards.count(), 2))

    await page.locator('button[title^="筛选"]').click()
    const tagFilters = page.locator('.filter-popover').getByRole('group', { name: '标签筛选', exact: true })
    await tagFilters.getByRole('button', { name: '棚拍', exact: true }).click()
    await eventually(async () => assert.equal(await cards.count(), 1))
    await page.keyboard.press('Escape')

    await tagRow('冷调').hover()
    await tagRow('冷调').getByRole('button', { name: '冷调的更多操作', exact: true }).click()
    await tagRow('冷调').getByRole('menuitem', { name: '重命名', exact: true }).click()
    const rename = page.getByRole('dialog', { name: '重命名标签', exact: true })
    await rename.getByRole('textbox', { name: '标签名称' }).fill('冷色调')
    await rename.getByRole('button', { name: '保存', exact: true }).click()
    await eventually(async () => {
      assert.equal(await title.textContent(), '冷色调 + 棚拍')
      assert.deepEqual(await sidebarCount('冷色调').allTextContents(), ['2'])
      assert.equal(await cards.count(), 1)
    })

    await tagRow('冷色调').locator('.sidebar-item').click({ button: 'right' })
    await tagRow('冷色调').getByRole('menuitem', { name: '合并到其他标签…', exact: true }).click()
    const merge = page.getByRole('dialog', { name: '合并标签', exact: true })
    await merge.getByRole('combobox', { name: '目标标签' }).selectOption({ label: '棚拍' })
    await merge.getByText('将“冷色调”下的素材合并到“棚拍”，并删除“冷色调”。', { exact: true }).waitFor()
    await merge.getByRole('button', { name: '合并', exact: true }).click()
    await eventually(async () => {
      assert.equal(await tagRow('冷色调').count(), 0)
      assert.equal(await title.textContent(), '棚拍')
      assert.deepEqual(await sidebarCount('棚拍').allTextContents(), ['3'])
      assert.equal(await cards.count(), 3)
    })

    await tagRow('棚拍').getByRole('button', { name: '棚拍的更多操作', exact: true }).click()
    await tagRow('棚拍').getByRole('menuitem', { name: '删除标签…', exact: true }).click()
    const remove = page.getByRole('dialog', { name: '删除“棚拍”？', exact: true })
    await remove.getByText('只会删除这个标签，不会删除其中的素材。', { exact: true }).waitFor()
    await remove.getByRole('button', { name: '删除标签', exact: true }).click()
    await eventually(async () => {
      assert.equal(await tagRow('棚拍').count(), 0)
      assert.equal(await title.textContent(), '全部素材')
      assert.equal(await cards.count(), 3)
    })
    assertNoRendererErrors()
  })

  it('悬停收藏与取消收藏不改变多选，并显示评分微标', async () => {
    const red = cards.and(page.getByRole('button', { name: 'red-sample.png', exact: true }))
    const blue = cards.and(page.getByRole('button', { name: 'blue-sample.png', exact: true }))
    const green = cards.and(page.getByRole('button', { name: 'green-sample.png', exact: true }))
    await red.click()
    await page.keyboard.press('4')
    const ratingBadge = red.locator('.asset-rating-badge[aria-label="评分 4 星"]')
    await ratingBadge.waitFor()
    assert.equal(await ratingBadge.textContent(), '4')
    await blue.click()
    await green.click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] })
    await page.locator('.selection-action-bar').getByRole('button', { name: '找相似', exact: true }).waitFor()

    await red.hover()
    const quickFavorite = red.locator('.asset-quick-favorite')
    await eventually(async () => assert.equal(await quickFavorite.evaluate((button) => getComputedStyle(button).opacity), '1'))
    await quickFavorite.click()
    const favorite = red.locator('.asset-favorite')
    await favorite.waitFor()
    assert.equal(await favorite.getAttribute('aria-pressed'), 'true')
    await favorite.click()
    await quickFavorite.waitFor()
    assert.equal(await quickFavorite.getAttribute('aria-pressed'), 'false')
    assert.deepEqual((await cards.and(page.locator('.selected')).evaluateAll((items) => items.map((card) => card.getAttribute('aria-label')))).sort(),
      ['blue-sample.png', 'green-sample.png'])
    assert.equal(await page.locator('.preview-overlay').count(), 0)
    await page.keyboard.press('Escape')
    assertNoRendererErrors()
  })

  it('用数字键打星，从输入框呼出快速操作并回车归类或跳转', async () => {
    await page.getByRole('button', { name: '测试分组的更多操作' }).dispatchEvent('click')
    await page.getByRole('menuitem', { name: '新建子文件夹' }).click()
    const childDialog = page.locator('.input-dialog')
    await childDialog.getByText('在“测试分组”下新建子文件夹', { exact: true }).waitFor()
    await childDialog.locator('input').fill('快捷归类')
    await childDialog.getByRole('button', { name: '创建', exact: true }).click()
    await page.locator('.folder-sidebar-row[title="测试分组 / 快捷归类"]').waitFor()

    const blue = cards.and(page.getByRole('button', { name: 'blue-sample.png', exact: true }))
    await blue.click()
    const rating = page.getByRole('group', { name: '星级评分' })
    for (const stars of [1, 2, 3, 4, 5]) {
      await page.keyboard.press(String(stars))
      await eventually(async () => assert.equal(await rating.getByRole('button', { name: `评分 ${stars} 星`, exact: true }).getAttribute('aria-pressed'), 'true'))
    }
    await page.keyboard.press('0')
    await eventually(async () => assert.equal(await rating.locator('[aria-pressed="true"]').count(), 0))
    await page.keyboard.press('f')
    await eventually(async () => assert.equal(await blue.locator('.asset-favorite').count(), 1))
    await page.keyboard.press('Shift+F')
    await eventually(async () => assert.equal(await blue.locator('.asset-favorite').count(), 0))

    const command = page.getByRole('dialog', { name: '快速操作' })
    await page.locator('#asset-search').focus()
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
    await command.getByRole('combobox').fill('快捷归类')
    await page.keyboard.press('Enter')
    await command.waitFor({ state: 'detached' })
    await page.locator('.notice-toast.success').filter({ hasText: '已将 1 项素材归类到“测试分组 / 快捷归类”' }).getByRole('button', { name: '撤销' }).waitFor()

    await blue.click()
    await page.keyboard.press('Escape')
    // The command palette restores search focus. While its delayed blur popover
    // is visible, Muse intentionally suppresses single-letter gallery shortcuts.
    await page.locator('.search-history-popover').waitFor({ state: 'detached' })
    await page.locator('.asset-card.selected').waitFor({ state: 'detached' })
    await page.keyboard.press('g')
    await command.getByRole('combobox').fill('快捷归类')
    await page.keyboard.press('Enter')
    await command.waitFor({ state: 'detached' })
    await eventually(async () => {
      assert.equal(await cards.count(), 1)
      assert.equal(await blue.count(), 1)
      assert.match(await page.locator('.gallery-title').textContent(), /快捷归类/)
    })
  })

  it('在设置中检查素材库并显示缺失原图为零', async () => {
    await page.locator('.sidebar-settings').click()
    const settings = page.getByRole('dialog', { name: 'Muse 设置' })
    const health = settings.getByRole('region', { name: '素材库健康' })
    await health.getByRole('button', { name: '检查素材库健康' }).click()
    const metrics = health.locator('.library-health-metrics')
    await metrics.waitFor()
    assert.deepEqual(await metrics.locator('dt').allTextContents(), ['缺失原图', '孤儿缩略图', '数据库体积', '未完成 AI 分析'])
    assert.equal(await metrics.locator('dd').first().textContent(), '0')
    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    await settings.waitFor({ state: 'detached' })
    assertNoRendererErrors()
  })

  it('图库云端设置复用豆包和 WorkBuddy 的离线模型，隐藏服务地址和 API Key', async () => {
    await page.locator('.sidebar-settings').click()
    const settings = page.getByRole('dialog', { name: 'Muse 设置' })
    const engine = settings.getByRole('combobox', { name: 'AI 引擎' })
    const model = settings.getByRole('combobox', { name: '图片识别模型' })
    for (const [id, name, modelId, screenshot] of [
      ['doubao-cli', '豆包 CLI', '5', 'settings-doubao'],
      ['workbuddy-cli', 'WorkBuddy CLI', 'glm-5.3', 'settings-workbuddy']
    ]) {
      assert.ok((await engine.locator('option').allTextContents()).some((value) => value.includes(name)))
      await engine.selectOption(id)
      await settings.getByRole('button', { name: '测试连接' }).click()
      await settings.getByText(name + ' 已连接', { exact: false }).waitFor()
      assert.equal(await settings.locator('input[type=password]').count(), 0)
      assert.equal(await settings.getByText('服务地址', { exact: true }).count(), 0)
      assert.equal(await model.inputValue(), 'auto')
      await model.selectOption(modelId)
      await page.waitForFunction(({ id, modelId }) => window.muse.ai.getSettings().then((s) =>
        s.providerId === id && s.configured && !s.secretConfigured && s.providerConfigs[id].modelId === modelId
      ), { id, modelId })
      await engine.evaluate((el) => el.closest('.ai-settings-content').scrollTop +=
        el.getBoundingClientRect().top - el.closest('.ai-settings-content').getBoundingClientRect().top - 76)
      await capture(screenshot)
    }
    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    await settings.waitFor({ state: 'detached' })
    assertNoRendererErrors()
  })

  it('导入 WEBM 后视频分类实时计数与筛选，支持悬停静音播放和保存 PNG 帧', async () => {
    await page.locator('.sidebar .sidebar-item').filter({ has: page.getByText('全部素材', { exact: true }) }).click()
    const bytes = Array.from(await readFile(videoFixture))
    assert.deepEqual(bytes.slice(0, 4), [0x1a, 0x45, 0xdf, 0xa3])
    const path = join(tempRoot, 'fixtures', 'video-sample.webm')
    await copyFile(videoFixture, path)
    const { imported, failures } = await page.evaluate((file) => window.muse.assets.importPaths([file]), path)
    assert.deepEqual(failures, [])
    assert.equal(imported.length, 1)
    const asset = imported[0]
    assert.deepEqual([asset.mediaType, asset.mimeType, asset.width, asset.height], ['video', 'video/webm', 96, 64])
    assert.ok(asset.colors.length, 'Chromium 应抽取有效封面')
    const videos = page.locator('.sidebar-item').filter({ has: page.getByText('视频', { exact: true }) })
    await eventually(async () => assert.deepEqual(await sidebarCount('视频').allTextContents(), ['1']))
    await videos.click()
    await eventually(async () => {
      assert.equal(await page.locator('.gallery-title strong').textContent(), '视频')
      assert.deepEqual(await page.locator('.primary-nav .sidebar-item.active .sidebar-item-label').allTextContents(), ['视频'])
      assert.equal(await cards.count(), 1)
      assert.equal(await cards.first().getAttribute('aria-label'), 'video-sample.webm')
    })
    await cards.first().locator('img').evaluate(img => img.decode())
    if (process.env.MUSE_HUNT_SCREENSHOTS) {
      await page.locator('.notice-dismiss').evaluateAll(buttons => buttons.forEach(button => button.click()))
    }
    await capture('sidebar-video')
    await page.locator('.sidebar-item').filter({ has: page.getByText('全部素材', { exact: true }) }).click()
    await eventually(async () => assert.ok(await cards.count() > 1))

    const range = await page.evaluate(async (url) => {
      const response = await fetch(url, { headers: { Range: 'bytes=0-3' } })
      return { status: response.status, range: response.headers.get('Content-Range'), bytes: Array.from(new Uint8Array(await response.arrayBuffer())) }
    }, asset.previewUrl)
    assert.deepEqual(range, { status: 206, range: `bytes 0-3/${bytes.length}`, bytes: bytes.slice(0, 4) })

    const card = cards.and(page.getByRole('button', { name: 'video-sample.webm', exact: true }))
    await card.waitFor()
    assert.match(await card.locator('.asset-card-metadata').textContent(), /WEBM.*▶/)
    await card.hover()
    const hoverVideo = card.locator('.asset-hover-video')
    await hoverVideo.waitFor()
    assert.equal(await hoverVideo.evaluate((video) => video.muted && video.loop), true)
    await page.locator('#asset-search').hover()
    await hoverVideo.waitFor({ state: 'detached' })

    await card.dblclick()
    const preview = page.locator('.preview-overlay')
    await preview.locator('video.preview-video[controls]').waitFor()
    await page.waitForFunction(() => {
      const video = document.querySelector('video.preview-video')
      return video && video.readyState >= 2 && !video.paused && video.currentTime > 0
    }, undefined, { timeout: 8_000 })
    const before = await page.evaluate(() => window.muse.assets.list({ formats: ['png'] }).then(({ total }) => total))
    await preview.getByRole('button', { name: '截取当前帧存为图片', exact: true }).click()
    await page.getByText('已截取视频帧并保存到素材库', { exact: true }).waitFor()
    await preview.locator('video').focus()
    await page.keyboard.press('Space')
    await preview.waitFor({ state: 'detached' })
    const pngs = await page.evaluate(() => window.muse.assets.list({ formats: ['png'] }))
    assert.equal(pngs.total, before + 1)
    const frame = pngs.items.find(({ filename }) => /^video-sample_frame_\d+m\d+s\.png$/.test(filename))
    assert.ok(frame, '截取的视频帧应出现在 PNG 素材列表中')
    assert.deepEqual([frame.mediaType, frame.mimeType, frame.width, frame.height], ['image', 'image/png', 96, 64])
    assert.match(frame.notes, /^截取自 video-sample\.webm @ /)
    await cards.and(page.getByRole('button', { name: frame.filename, exact: true })).waitFor()
    assertNoRendererErrors()
  })

  it('复用同一素材的参考小窗，关闭主窗口后以退出码 0 结束', async () => {
    await cards.first().click()
    const pin = page.locator('.inspector').getByRole('button', { name: '置顶参考小窗', exact: true })
    const [pinPage] = await Promise.all([electronApp.waitForEvent('window'), pin.click()])
    await pinPage.locator('.pin-window img').waitFor()
    await eventually(async () => {
      assert.ok(await pinPage.locator('.pin-window img').evaluate((image) => image.complete && image.naturalWidth > 0))
    })
    const assetId = new URL(pinPage.url()).searchParams.get('pinAssetId')
    assert.ok(assetId)
    await page.evaluate((id) => window.muse.desktop.pinAsset(id), assetId)
    assert.equal(electronApp.windows().length, 2, '重复置顶同一素材应复用小窗')

    const child = childProcess
    const close = page.locator('button[aria-label="关闭"]')
    await close.waitFor()
    const [[code, signal]] = await Promise.all([
      waitForExit(child, 10_000),
      close.click().catch((error) => {
        // The final click can close the renderer before Playwright gets its reply.
        if (!page.isClosed() || !error.message.includes('Target page, context or browser has been closed')) throw error
      })
    ])
    assert.equal(signal, null)
    assert.equal(code, 0)
    assertNoRendererErrors()
  })
})
