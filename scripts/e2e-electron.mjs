import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import electronPath from 'electron'
import { _electron, errors } from 'playwright-core'
import sharp from 'sharp'

const mainEntry = fileURLToPath(new URL('../out/main/index.js', import.meta.url))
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

    const env = { ...process.env, MUSE_LIBRARY_PATH: library, MUSE_USER_DATA_PATH: userData, MUSE_E2E_MODE: '1' }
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
      assert.deepEqual(await sidebarCount('未分类').allTextContents(), ['3'])
    })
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

  it('通过关闭按钮以退出码 0 结束且全程无渲染错误', async () => {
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
