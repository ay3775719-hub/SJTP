import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { huntGroupSchema, huntUrl } from '@shared/schemas/hunt'
import { assertPublicHttpUrl } from '../../webCollector/WebImageDownloader'
import {
  discoverySchema,
  MediaFiltered,
  type HuntDetailRequest,
  platformForUrl,
  postKeyForUrl,
  type HuntProvider,
  type Challenge,
  type HuntContext
} from './HuntProvider'
import { huntPageScript } from './huntPage'

function executablePath() {
  const roots = [
    join(process.env.USERPROFILE ?? '', '.local', 'share', 'ego', 'active_version_dir'),
    ...(process.env.PATH ?? '').split(delimiter)
  ]
  for (const root of roots) {
    if (!isAbsolute(root)) continue
    const file = join(root, process.platform === 'win32' ? 'ego-browser.exe' : 'ego-browser')
    if (statSync(file, { throwIfNoEntry: false })?.isFile()) return file
  }
  return null
}

const challengeSchema = z.object({ paused: z.literal(true), pageUrl: huntUrl })
type Command = {
  action: 'discover' | 'detail' | 'auth' | 'finish'
  provider?: string
  limit?: number
  mediaFilter?: HuntDetailRequest['mediaFilter']
  url?: string
  name: string
}

// Only the fixed function and driver below are code. All external arguments are
// one base64 JSON value, including URLs containing quotes and line separators.
export function egoScript(command: Command) {
  const data = Buffer.from(JSON.stringify(command), 'utf8').toString('base64')
  return `
const args=JSON.parse(Buffer.from('${data}','base64').toString('utf8'))
const inspect=(${huntPageScript()})
const emit=data=>console.log('MUSE_HUNT:'+JSON.stringify(data))
async function main() {
  const entry=(await listTaskSpaces()).find(s=>s.name===args.name)
  if (args.action==='finish') {
    if (entry && entry.ownership!=='agentDelegatedToUser' && entry.ownership!=='user') {
      const task=await useTaskSpace(args.name)
      await task.finish({keep:[]})
    }
    return {}
  }
  if (entry?.ownership==='agentDelegatedToUser') {
    if (args.action!=='auth') throw Error('请先完成人工验证并点击继续')
    await takeOverTaskSpace(args.name)
  }
  const task=entry ? await useTaskSpace(args.name) : await createTaskSpace(args.name)
  const page=task.page('p1')
  if (args.url) await page.goto(args.url)
  const check=async data=>{
    if (data.paused) await task.handOff()
    return data
  }
  const params={action:args.action,provider:args.provider,limit:args.limit,mediaFilter:args.mediaFilter}
  let result=await page.evaluate(inspect,params)
  if (result.paused || args.action==='auth') return check(result)
  const rows=new Map()
  let stale=0, excluded=false
  for (let step=0;step<args.limit+3;step++) {
    if (result.filtered) excluded=true
    const old=rows.size
    for (const row of result.items ?? result.results) {
      const key=row.mediaUrl ?? row.postKey
      if (!rows.has(key)) rows.set(key,row)
      if (rows.size>=args.limit) break
    }
    if(step===0 && !rows.size && args.action==='discover' && ['douyin','xiaohongshu'].includes(args.provider)){
      await new Promise(resolve=>setTimeout(resolve,1500))
      result=await page.evaluate(inspect,params)
      if(result.paused)return check(result)
      continue
    }
    stale=rows.size===old?stale+1:0
    if (stale>=2 || rows.size>=args.limit || (result.expectedCount && rows.size>=result.expectedCount)) break
    if (args.action==='discover') {
      await page.evaluate(()=>window.scrollBy(0,Math.floor(window.innerHeight*0.8)))
    } else if (result.next) {
      const moved=await page.evaluate(inspect,{...params,advance:true})
      if (moved.paused) return check(moved)
    } else if (rows.size) break
    await new Promise(resolve=>setTimeout(resolve,850))
    result=await page.evaluate(inspect,params)
    if (result.paused) return check(result)
  }
  if (args.action==='discover') return [...rows.values()]
  if (!rows.size && excluded) return {filtered:true}
  const {next,items,filtered,...meta}=result
  const coverage=excluded?'partial':meta.expectedCount ? (rows.size>=meta.expectedCount?'complete':'partial') : next?'partial':'unknown'
  return {...meta,coverage,items:[...rows.values()].map((row,position)=>({...row,position}))}
}
emit(await main())`
}

// ego-browser 2.3.1 on Windows sends the script console to stderr. Keep
// channels separate so diagnostics cannot split or corrupt a JSON frame.
export function parseEgoOutput(code: number | null, stdout: string, stderr: string): unknown {
  const prefix = 'MUSE_HUNT:'
  const frames = [stdout, stderr].flatMap((text) => text.split(/\r?\n/)).filter((line) => line.startsWith(prefix))
  if (code !== 0 || frames.length !== 1) throw Error('ego-browser 未返回可用结果，请检查任务窗口或登录状态')
  try {
    return JSON.parse(frames[0]!.slice(prefix.length))
  } catch {
    throw Error('浏览器结果格式异常')
  }
}

function execute(executable: string, command: Command, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const child = spawn(executable, ['nodejs'], {
      windowsHide: true,
      shell: false,
      signal: AbortSignal.any([signal, AbortSignal.timeout(90000)])
    })
    const output = { stdout: '', stderr: '' }
    child.on('error', reject)
    child.stdin.on('error', reject)
    for (const channel of ['stdout', 'stderr'] as const) {
      child[channel].setEncoding('utf8').on('data', (chunk) => {
        output[channel] += chunk
        if (output.stdout.length + output.stderr.length > 2_000_000) {
          child.kill()
          reject(Error('浏览器返回数据过长'))
        }
      })
    }
    child.on('close', (code) => {
      try {
        resolve(parseEgoOutput(code, output.stdout, output.stderr))
      } catch (error) {
        reject(error)
      }
    })
    child.stdin.end(egoScript(command), 'utf8')
  })
}

export class EgoBrowserHuntProvider implements HuntProvider {
  private readonly executable: string | null
  private readonly spaces = new Map<string, string>()
  constructor(disabled = process.env.MUSE_E2E_MODE === '1') {
    this.executable = disabled ? null : executablePath()
  }
  get capabilities() {
    return { available: Boolean(this.executable) }
  }
  private async run(context: HuntContext, command: Omit<Command, 'name'>) {
    if (!this.executable) throw Error('请安装 ego-browser 或通过扩展提交组图')
    const name = 'Muse-Hunt-' + context.taskId
    if (command.url) await assertPublicHttpUrl(new URL(huntUrl.parse(command.url)))
    if (!process.env.VITEST && this.spaces.has(context.taskId) && command.action !== 'auth')
      await delay(1400 + Math.floor(Math.random() * 1001), undefined, { signal: context.signal })
    this.spaces.set(context.taskId, name)
    const result = await execute(this.executable, { ...command, name }, context.signal)
    context.signal.throwIfAborted()
    const parsed = challengeSchema.safeParse(result)
    const challenge: Challenge | null = parsed.success
      ? { ...parsed.data, reason: 'auth_or_captcha', spaceName: name }
      : null
    return { challenge, result }
  }
  async discoverByKeyword(input: Parameters<HuntProvider['discoverByKeyword']>[0]) {
    const { provider, keyword, limit } = input
    const q = encodeURIComponent(keyword.trim())
    const url =
      provider === 'xiaohongshu'
        ? 'https://www.xiaohongshu.com/search_result?keyword=' + q
        : provider === 'douyin'
          ? 'https://www.douyin.com/search/' + q + (input.mediaFilter === 'video' ? '?type=video' : '?type=general')
          : 'https://www.instagram.com/explore/tags/' + encodeURIComponent(keyword.replace(/[#\s]/g, '')) + '/'
    if (provider === 'web') return []
    const { challenge, result } = await this.run(input, { action: 'discover', url, provider, limit })
    return (
      challenge ??
      z
        .array(discoverySchema)
        .parse(result)
        .filter((row) => platformForUrl(row.pageUrl) === provider)
    )
  }
  async fetchGroupByUrl(input: HuntDetailRequest) {
    const { provider, pageUrl, limit, mediaFilter } = input
    const { challenge, result } = await this.run(input, { action: 'detail', url: pageUrl, provider, limit, mediaFilter })
    if (challenge) return challenge
    if (mediaFilter && mediaFilter !== 'all' && z.strictObject({ filtered: z.literal(true) }).safeParse(result).success)
      throw new MediaFiltered(mediaFilter)
    return huntGroupSchema.parse({ ...(result as object), provider, pageUrl, postKey: postKeyForUrl(pageUrl) })
  }
  async checkAuthStatus(input: HuntContext) {
    const { challenge } = await this.run(input, { action: 'auth' })
    return challenge ?? { paused: false as const }
  }
  async dispose(taskId: string) {
    const name = this.spaces.get(taskId)
    if (name && this.executable) {
      this.spaces.delete(taskId)
      await execute(this.executable, { name, action: 'finish' }, AbortSignal.timeout(15000))
    }
  }
}
