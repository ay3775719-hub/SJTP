import { expect, it, vi, type TestContext } from 'vitest'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { CliProcessRunner } from '../../ai/engines/CliProcessRunner'
import { delimiter } from 'node:path'
import { mkdir, readFile, writeFile, readdir, symlink, truncate } from 'node:fs/promises'
import sharp from 'sharp'
import { HuntRepository } from '../../../database/repositories/HuntRepository'
import { HuntStagingService } from '../HuntStagingService'
import { huntFixture } from '../huntFixture'
import { HuntService } from '../HuntService'
import { OpenCliHuntProvider, openCliArgs } from './OpenCliHuntProvider'

const ok = (data: unknown) => JSON.stringify({ ok: true, data })
const healthy = {
  cliVersion: '2.1.0',
  daemonRunning: true,
  extensionConnected: true,
  connectivity: { ok: true },
  issues: []
}
const ctx = { signal: new AbortController().signal, taskId: 'test', limit: 3 }
const xhs = 'https://www.xiaohongshu.com/explore/abc123?xsec_token=token&xsec_source=pc_search'
const dy = 'https://www.douyin.com/video/1234'
const ins = 'https://www.instagram.com/reel/Test/'
async function setup(t: TestContext, respond: (args: string[], signal?: AbortSignal) => Promise<string>) {
  const f = await huntFixture(t)
  const run = vi.fn(async (args: string[], signal?: AbortSignal) =>
    args[0] === 'doctor' ? ok(healthy) : respond(args, signal)
  )
  const validate = vi.fn(async (url: URL) => {
    if (url.hostname === '127.0.0.1') throw Error('私有地址')
  })
  const staging = new HuntStagingService(new HuntRepository(f.db), f.library, f.extractVideo)
  const provider = new OpenCliHuntProvider(staging, { run, validate })
  return { f, provider, run, validate, staging, root: join(staging.root, '_opencli') }
}
it('accepts only read-only argv shapes and keeps keywords in a single positional slot', () => {
  for (const command of [
    'browser eval',
    'instagram post',
    'xiaohongshu publish',
    'douyin delete',
    'doctor --verbose',
    'toString'
  ])
    expect(() => openCliArgs({ command } as never)).toThrow()
  expect(() => openCliArgs({ command: 'douyin search', keyword: '--profile', limit: 1 })).toThrow()
  expect(openCliArgs({ command: 'douyin search', keyword: '湖 & echo foo', limit: 1 })).toContain('湖 & echo foo')
})
it('coalesces doctor checks for 60s and refreshes offline status on demand', async (t) => {
  const { provider, run } = await setup(t, async () => ok(null))
  await Promise.all([provider.checkHealth(), provider.checkHealth()])
  expect(await provider.checkHealth()).toMatchObject({ available: true, connected: true, version: '2.1.0' })
  expect(run).toHaveBeenCalledTimes(1)
  run.mockResolvedValueOnce(ok({ ...healthy, extensionConnected: false, issues: ['not connected'] }))
  expect(await provider.checkHealth(true)).toMatchObject({
    connected: false,
    message: expect.stringContaining('请在浏览器中确认 OpenCLI 扩展已连接')
  })
  expect(run).toHaveBeenCalledTimes(2)
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60001)
  try {
    expect(await provider.checkHealth()).toMatchObject({ connected: true })
    expect(run).toHaveBeenCalledTimes(3)
  } finally {
    clock.mockRestore()
  }
})
it('matches v2 search fields and preserves signed note URLs, validates detail, cover and gallery URLs', async (t) => {
  const { provider, validate } = await setup(t, async ([site, cmd]) =>
    ok([
      cmd === 'search'
        ? site === 'douyin'
          ? { rank: 1, desc: '海', author: '甲', url: dy }
          : { rank: 1, title: '山', author: '乙', url: xhs }
        : {
            aweme_id: '1234',
            desc: '日出',
            author: '甲',
            play_url: 'https://cdn.example.com/vid.mp4',
            cover: 'https://cdn.example.com/p.jpg',
            images: []
          }
    ])
  )
  for (const [platform, title, pageUrl] of [
    ['douyin', '海', dy],
    ['xiaohongshu', '山', xhs]
  ] as const) {
    expect(await provider.discoverByKeyword({ ...ctx, provider: platform, keyword: '海' })).toMatchObject([
      { pageUrl, title }
    ])
  }
  const input = { ...ctx, provider: 'douyin' as const, pageUrl: dy }
  expect(await provider.fetchGroupByUrl(input)).toMatchObject({
    items: [{ mediaType: 'video', posterUrl: 'https://cdn.example.com/p.jpg' }]
  })
  expect(validate.mock.calls.map(([u]) => u.href)).toContain('https://cdn.example.com/vid.mp4')
  const gallery = await setup(t, async () =>
    ok([
      {
        aweme_id: '1234',
        images: ['https://cdn.example.com/1.jpg', 'https://cdn.example.com/2.jpg'],
        play_url: 'https://cdn.example.com/cover.mp4'
      }
    ])
  )
  expect(await gallery.provider.fetchGroupByUrl(input)).toMatchObject({
    items: [{ mediaType: 'image' }, { mediaType: 'image' }]
  })
  const unsafe = await setup(t, async () => ok([{ aweme_id: '1234', images: ['http://127.0.0.1/test'] }]))
  await expect(unsafe.provider.fetchGroupByUrl(input)).rejects.toThrow(/私有/)
})
it('pauses Douyin search at the platform page when OpenCLI asks to verify login/security state', async (t) => {
  const { provider } = await setup(t, async () => JSON.stringify({
    ok: false,
    error: {
      code: 'COMMAND_EXEC',
      message: 'Douyin search did not render result cards within the timeout. Open the same search in Chrome and verify login/security state before retrying.',
      exitCode: 1
    }
  }))
  await expect(provider.discoverByKeyword({ ...ctx, provider: 'douyin', keyword: '山' })).resolves.toEqual({
    paused: true, reason: 'auth_or_captcha', spaceName: 'opencli', pageUrl: 'https://www.douyin.com/'
  })
})
it.for(['AUTH_REQUIRED', 'SECURITY_BLOCK', 'RATE_LIMITED', '请完成滑块验证', 'verify login', 'login/security', 'security state'])('pauses on %s', async (code, t) => {
  const { provider } = await setup(t, async () => JSON.stringify({ ok: false, error: { code, message: code } }))
  expect(await provider.discoverByKeyword({ ...ctx, provider: 'douyin', keyword: '山' })).toMatchObject({
    paused: true,
    reason: 'auth_or_captcha'
  })
})
it.for(['instagram', 'xiaohongshu'] as const)(
  'stages %s files in carousel order and cleans up before evaluation',
  async (platform, t) => {
    const { provider, f, root } = await setup(t, async (args) => {
      if (args[1] === 'note')
        return ok([
          { field: 'title', value: '雪山' },
          { field: 'content', value: '晨光' },
          { field: 'author', value: '甲' }
        ])
      const prefix = platform === 'instagram' ? 'Test' : 'abc123'
      const dir = join(args[args.indexOf(platform === 'instagram' ? '--path' : '--output') + 1]!, prefix)
      await mkdir(dir)
      await writeFile(join(dir, prefix + '_02.mp4'), await readFile('scripts/fixtures/sample-96x64.mp4'))
      await sharp({ create: { width: 27, height: 27, channels: 3, background: 'red' } })
        .jpeg()
        .toFile(join(dir, prefix + '_01.jpg'))
      return ok(
        platform === 'instagram'
          ? null
          : [
              { index: 1, type: 'image', status: 'success' },
              { index: 2, type: 'video', status: 'success' }
            ]
      )
    })
    const service = new HuntService({ ...f, providers: { opencli: provider, 'ego-browser': f.provider } })
    t.onTestFinished(() => service.dispose())
    const task = await service.createAndStart({ links: [platform === 'instagram' ? ins : xhs], collector: 'opencli' })
    await service.idle(task.id)
    const detail = service.getTaskDetail(task.id)
    expect(detail.items).toMatchObject([
      { mediaType: 'image', state: 'imported', hash: expect.any(String) },
      { mediaType: 'video', durationMs: 3210, state: 'imported' }
    ])
    if (platform === 'xiaohongshu') expect(detail.groups[0]).toMatchObject({ title: '雪山', note: '晨光', author: '甲' })
    expect(JSON.stringify(detail)).not.toContain('_opencli')
    expect(await readdir(root)).toEqual([])
    expect(f.requests).toHaveLength(0)
  }
)
it.for(['symlink', 'oversize', 'bad-header', 'extension', 'cancel'])(
  'rejects unsafe %s and cleans the isolated directory',
  async (mode, t) => {
    const controller = new AbortController()
    const { provider, root, f } = await setup(t, async (args) => {
      const dir = join(args[args.indexOf('--path') + 1]!, 'Test')
      if (mode === 'symlink') await symlink(f.library.originals, dir, 'junction')
      else {
        await mkdir(dir)
        const file = join(dir, mode === 'extension' ? 'Test_01.exe' : 'Test_01.jpg')
        await writeFile(file, 'fake')
        if (mode === 'oversize') await truncate(file, 36 * 1024 * 1024)
        if (mode === 'cancel') controller.abort()
      }
      return ok(null)
    })
    await expect(
      provider.fetchGroupByUrl({ ...ctx, signal: controller.signal, pageUrl: ins, provider: 'instagram' })
    ).rejects.toThrow()
    expect(await readdir(root)).toEqual([])
    expect(await readdir(f.library.originals)).toEqual([])
  }
)

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }))
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: mocks.spawn
}))

it.runIf(process.platform === 'win32')(
  'aborts the specific shell-free OpenCLI tree and waits for taskkill and the process to exit',
  async (t) => {
    const f = await huntFixture(t)
    const host = f.library.cache
    const pkg = join(host, 'node_modules', '@jackwener', 'opencli')
    const entry = join(pkg, 'dist', 'src', 'main.js')
    await mkdir(join(pkg, 'dist', 'src'), { recursive: true })
    await writeFile(entry, '')
    await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: '@jackwener/opencli', version: '2.1.0' }))
    await writeFile(join(host, 'node.exe'), '')
    vi.stubEnv('PATH', host + delimiter + process.env.PATH)
    t.onTestFinished(() => {
      vi.unstubAllEnvs()
      mocks.spawn.mockReset()
    })
    const child = Object.assign(new EventEmitter(), {
      pid: 43210,
      stdout: new PassThrough(),
      stdin: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn()
    })
    const killer = new EventEmitter()
    mocks.spawn.mockReturnValueOnce(child).mockReturnValueOnce(killer)
    const controller = new AbortController()
    const args = openCliArgs({ command: 'douyin search', keyword: '湖 & echo foo', limit: 3 })
    let settled = false
    const job = new CliProcessRunner().run('opencli', args, { cwd: host, signal: controller.signal }).finally(() => {
      settled = true
    })
    const rejection = expect(job).rejects.toThrow('stop')
    expect(mocks.spawn).toHaveBeenCalledWith(
      join(host, 'node.exe'),
      [entry, ...args],
      expect.objectContaining({ shell: false, windowsHide: true })
    )
    controller.abort(Error('stop'))
    expect(mocks.spawn).toHaveBeenLastCalledWith(
      expect.stringMatching(/taskkill\.exe$/i),
      ['/PID', '43210', '/T', '/F'],
      expect.objectContaining({ shell: false })
    )
    child.emit('close', 1)
    await new Promise((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    killer.emit('close', 0)
    await rejection
  }
)
it('pauses a disconnected collector and retries the same uncommitted group after reconnect', async (t) => {
  const { provider, run, f } = await setup(t, async () => JSON.stringify({ ok: false, error: { code: 'SECURITY_BLOCK' } }))
  const service = new HuntService({ ...f, providers: { opencli: provider, 'ego-browser': f.provider } })
  t.onTestFinished(() => service.dispose())
  run.mockResolvedValueOnce(ok({ ...healthy, extensionConnected: false }))
  const task = await service.createAndStart({ links: [dy], collector: 'opencli' })
  await service.idle(task.id)
  expect(service.getTaskDetail(task.id)).toMatchObject({
    state: 'paused',
    pauseReason: 'opencli_disconnected',
    groups: [{ state: 'discovered' }]
  })
  service.resumeTask(task.id)
  await service.idle(task.id)
  expect(service.getTaskDetail(task.id)).toMatchObject({ state: 'paused', pauseReason: 'auth_or_captcha', items: [] })
})

it('only tolerates missing interaction counts, never a login wall, before downloading a signed note', async (t) => {
  const { provider, run } = await setup(t, async (args) =>
    JSON.stringify({ ok: false, error: { code: args[1] === 'note' ? 'COUNTS_NOT_LOADED' : 'AUTH_REQUIRED' } })
  )
  const input = { ...ctx, pageUrl: xhs, provider: 'xiaohongshu' as const }
  expect(await provider.fetchGroupByUrl(input)).toMatchObject({ paused: true })
  expect(run.mock.calls.map(([args]) => args[1])).toEqual([undefined, 'note', 'download'])
  run.mockResolvedValueOnce(JSON.stringify({ ok: false, error: { code: 'AUTH_REQUIRED' } }))
  expect(await provider.fetchGroupByUrl(input)).toMatchObject({ paused: true })
  expect(run.mock.calls.map(([args]) => args[1])).toEqual([undefined, 'note', 'download', 'note'])
})

it('forwards supported XHS filters and parses localized engagement on both platforms', async (t) => {
  const { provider, run } = await setup(t, async (args) =>
    ok([
      {
        url: args[0] === 'xiaohongshu' ? xhs : dy,
        likes: args[0] === 'douyin' ? '800+' : '1.2万',
        published_at: '2026-12-20'
      }
    ])
  )
  const input = {
    ...ctx,
    keyword: '山',
    sort: 'most-liked' as const,
    publishTime: 'half-year' as const,
    mediaFilter: 'video' as const
  }
  expect(await provider.discoverByKeyword({ ...input, provider: 'xiaohongshu' })).toMatchObject([
    { mediaKind: 'video', likes: 12000, publishedAt: '2026-12-20' }
  ])
  expect(run.mock.calls[1]![0].join(' ')).toContain('--sort most-liked --publish-time half-year --note-type video')
  expect(await provider.discoverByKeyword({ ...input, provider: 'douyin' })).toMatchObject([{ mediaKind: 'video', likes: 800 }])
  expect(run.mock.calls[2]![0]).not.toContain('--sort')
})

it('keeps a connected doctor warning visible', async (t) => {
  const { provider, run } = await setup(t, async () => ok(null))
  const warning = 'Stale daemon detected: daemon v1.8.8 != CLI v2.1.0. Run: opencli daemon restart'
  run.mockResolvedValueOnce(ok({ ...healthy, issues: [warning, 'second'] }))
  expect(await provider.checkHealth()).toMatchObject({ connected: true, warning })
})
it.for([undefined, null])('accepts a numeric aweme ID and %s images for video', async (images, t) => {
  const { provider } = await setup(t, async () =>
    ok([{ aweme_id: 1234, images, play_url: 'https://cdn.example.com/clip.mp4' }]))
  expect(await provider.fetchGroupByUrl({ ...ctx, provider: 'douyin', pageUrl: dy }))
    .toMatchObject({ postKey: '1234', items: [{ mediaType: 'video' }] })
})
it.for(['missing', 'corrupt'])('keeps good images on both sides of a %s XHS download', async (mode, t) => {
  const { provider, root } = await setup(t, async (args) => {
    if (args[1] === 'note') return ok([{ field: 'title', value: '雪山' }])
    const dir = join(args[args.indexOf('--output') + 1]!, 'abc123')
    await mkdir(dir)
    for (const i of [1, 3])
      await sharp({ create: { width: 40 + i, height: 40, channels: 3, background: 'red' } })
        .jpeg().toFile(join(dir, 'abc123_0' + i + '.jpg'))
    if (mode === 'corrupt') await writeFile(join(dir, 'abc123_02.jpg'), 'bad')
    return ok([1, 2, 3].map((index) => ({
      index, type: 'image', status: index === 2 && mode === 'missing' ? 'failed' : 'success'
    })))
  })
  const result = await provider.fetchGroupByUrl({ ...ctx, pageUrl: xhs, provider: 'xiaohongshu' })
  expect(result).toMatchObject({ coverage: 'partial', expectedCount: 3, items: [{ position: 0 }, { position: 1 }] })
  expect(await readdir(root)).toEqual([])
})

it('salvages an Instagram slide when the download command fails mid-carousel', async (t) => {
  const { provider, root } = await setup(t, async (args) => {
    const dir = join(args[args.indexOf('--path') + 1]!, 'Test')
    await mkdir(dir)
    await sharp({ create: { width: 40, height: 40, channels: 3, background: 'blue' } })
      .jpeg().toFile(join(dir, 'Test_01.jpg'))
    throw Error('Failed to download Test_02.jpg')
  })
  const result = await provider.fetchGroupByUrl({ ...ctx, pageUrl: ins, provider: 'instagram' })
  expect(result).toMatchObject({ coverage: 'partial', expectedCount: undefined, items: [{ position: 0 }] })
  expect(await readdir(root)).toEqual([])
})

it('never substitutes slide two for a corrupt first slide in first-only mode', async (t) => {
  const { provider, root } = await setup(t, async (args) => {
    const dir = join(args[args.indexOf('--path') + 1]!, 'Test')
    await mkdir(dir)
    await writeFile(join(dir, 'Test_01.jpg'), 'broken')
    await sharp({ create: { width: 20, height: 20, channels: 3, background: 'red' } })
      .jpeg().toFile(join(dir, 'Test_02.jpg'))
    return ok(null)
  })
  await expect(provider.fetchGroupByUrl({ ...ctx, limit: 1, provider: 'instagram', pageUrl: ins })).rejects.toThrow()
  expect(await readdir(root)).toEqual([])
})

it('never invokes the video-only search for images and identifies known post kinds', async (t) => {
  const { provider, run } = await setup(t, async ([site]) =>
    ok([{ url: site === 'douyin' ? dy.replace('/video/', '/note/') : xhs }])
  )
  const input = { ...ctx, keyword: '照片', mediaFilter: 'image' as const }
  expect(await provider.discoverByKeyword({ ...input, provider: 'douyin' })).toEqual([])
  expect(run).not.toHaveBeenCalled()
  expect(await provider.discoverByKeyword({ ...input, provider: 'xiaohongshu' })).toMatchObject([{ mediaKind: 'image' }])
  expect(await provider.discoverByKeyword({ ...input, provider: 'douyin', mediaFilter: 'all' })).toMatchObject([{ mediaKind: 'image' }])
})

it('selects only the requested Douyin media when both types are present', async (t) => {
  const { provider, validate } = await setup(t, async () =>
    ok([{ aweme_id: '1234', play_url: 'https://cdn.example.com/v.mp4', images: ['https://cdn.example.com/img.jpg'] }])
  )
  const detail = { ...ctx, provider: 'douyin' as const, pageUrl: dy }
  expect(await provider.fetchGroupByUrl({ ...detail, mediaFilter: 'video' })).toMatchObject({
    items: [{ mediaType: 'video' }], expectedCount: 1
  })
  expect(validate.mock.calls.map(([url]) => url.pathname)).not.toContain('/img.jpg')
  validate.mockClear()
  expect(await provider.fetchGroupByUrl({ ...detail, mediaFilter: 'image' })).toMatchObject({ items: [{ mediaType: 'image' }] })
  expect(validate.mock.calls.map(([url]) => url.pathname)).not.toContain('/v.mp4')
})

it.for(['image', 'video'] as const)('reports a filtered Douyin link as rejected for %s without fetching media', async (filter, t) => {
  const { provider, f, validate } = await setup(t, async () => ok([{
    aweme_id: '1234', ...(filter === 'image' ? { play_url: 'https://cdn.example.com/v.mp4' } : { images: ['https://cdn.example.com/img.jpg'] })
  }]))
  const service = new HuntService({ ...f, providers: { opencli: provider, 'ego-browser': f.provider } })
  t.onTestFinished(() => service.dispose())
  const task = await service.createAndStart({ collector: 'opencli', links: [dy], mediaFilter: filter })
  await service.idle(task.id)
  expect(service.getTaskDetail(task.id)).toMatchObject({
    state: 'completed', items: [],
    groups: [{ state: 'rejected', errorMessage: filter === 'image' ? '该作品仅含视频，已按仅图片过滤' : '该作品仅含图片，已按仅视频过滤' }]
  })
  expect(validate.mock.calls.map(([url]) => url.href)).toEqual([dy])
  expect(f.requests).toHaveLength(0)
})

it.for(['xiaohongshu', 'instagram'] as const)('skips %s videos before local staging and cleans the batch', async (platform, t) => {
  let videoOnly = false
  const { provider, staging, root } = await setup(t, async (args) => {
    if (args[1] === 'note') return ok([])
    const dir = join(args[args.indexOf(platform === 'instagram' ? '--path' : '--output') + 1]!, 'post')
    await mkdir(dir)
    await writeFile(join(dir, 'post_01.mp4'), await readFile('scripts/fixtures/sample-96x64.mp4'))
    if (videoOnly) return ok([{ index: 1, type: 'video', status: 'success' }])
    await sharp({ create: { width: 64, height: 64, channels: 3, background: 'red' } }).jpeg().toFile(join(dir, 'post_02.jpg'))
    return ok([{ index: 1, type: 'video', status: 'success' }, { index: 2, type: 'image', status: 'success' }])
  })
  const stage = vi.spyOn(staging, 'stageLocalFile')
  const input = { ...ctx, provider: platform, pageUrl: platform === 'instagram' ? ins : xhs, mediaFilter: 'image' as const }
  const result = await provider.fetchGroupByUrl(input)
  expect(result).toMatchObject({
    items: [{ position: 0, mediaType: 'image', mediaUrl: expect.stringContaining('#media-2') }],
    staged: [expect.anything()], expectedCount: 2, coverage: 'partial'
  })
  expect(stage).toHaveBeenCalledTimes(1)
  expect(await readdir(root)).toEqual([])
  expect(await provider.fetchGroupByUrl({ ...input, limit: 1 })).toMatchObject({
    items: [{ mediaType: 'image', mediaUrl: expect.stringContaining('#media-2') }]
  })
  videoOnly = true
  await expect(provider.fetchGroupByUrl(input)).rejects.toThrow('该作品仅含视频，已按仅图片过滤')
  expect(stage).toHaveBeenCalledTimes(2)
  expect(await readdir(root)).toEqual([])
})

it('keeps local media paired by input index and deletes filtered and over-limit files after commit', async (t) => {
  const { f, staging } = await setup(t, async () => ok(null))
  f.provider.fetchGroupByUrl = async ({ taskId, signal }) => staging.withOpenCliDirectory(async (dir) => {
    const items = [
      { position: 2, mediaType: 'image' as const, mediaUrl: 'https://example.com/last.jpg' },
      { position: 0, mediaType: 'video' as const, mediaUrl: 'https://example.com/movie.mp4' },
      { position: 1, mediaType: 'image' as const, mediaUrl: 'https://example.com/pick.jpg' }
    ]
    const staged = []
    for (const item of items) {
      const path = join(dir, new URL(item.mediaUrl).pathname.slice(1))
      if (item.mediaType === 'video') await writeFile(path, await readFile('scripts/fixtures/sample-96x64.mp4'))
      else await sharp({ create: { width: 100 + item.position, height: 80, channels: 3, background: 'blue' } }).jpeg().toFile(path)
      staged.push(await staging.stageLocalFile(taskId, item, path, signal))
    }
    return { provider: 'instagram', postKey: 'Test', pageUrl: ins, title: '', items, staged, coverage: 'complete' }
  })
  const task = await f.service.createAndStart({ links: [ins], mediaFilter: 'image', perGroupLimit: 1, savePolicy: 'stage_all' })
  await f.service.idle(task.id)
  const { items } = f.service.getTaskDetail(task.id)
  expect(items).toMatchObject([{ mediaUrl: 'https://example.com/pick.jpg', width: 101, state: 'review' }])
  expect((await readdir(join(staging.root, task.id))).sort()).toEqual([items[0]!.cacheKey, items[0]!.previewCacheKey].sort())
})
