import { spawn } from 'node:child_process'
import { existsSync, readFileSync, mkdirSync, lstatSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir, homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import sharp from 'sharp'
import { EngineError, engineFailure, type Turn } from './StructuredEngine'

export type Cli = 'doubao' | 'codebuddy' | 'opencli'
const packages = { opencli: '@jackwener/opencli', doubao: '@bytedance/doubao-cli', codebuddy: '@tencent-ai/codebuddy-code' }
const entries = { opencli: 'dist/src/main.js', doubao: 'scripts/run.cjs', codebuddy: 'bin/codebuddy' }
export function locate(name: Cli) {
  const paths = [
    ...(process.env.PATH ?? '').split(delimiter),
    join(homedir(), 'AppData/Roaming/npm'),
    join(homedir(), '.agent-reach/tools/npm-global')
  ]
    .map((p) => p.replace(/^"|"$/g, ''))
    .filter((p) => isAbsolute(p))
  const node = paths.map((p) => join(p, process.platform === 'win32' ? 'node.exe' : 'node')).find((p) => existsSync(p))
  if (!node) return
  for (const root of paths) {
    const dir = join(root, 'node_modules', packages[name])
    const entry = join(dir, entries[name])
    if (!existsSync(entry)) continue
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      if (pkg.name === packages[name]) return { node, entry, version: String(pkg.version).match(/^[\d.]+/)?.[0] }
    } catch {
      /* not an installed official package */
    }
  }
}
export async function isolated<T>(cb: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), 'muse-ai-'))
  try {
    return await cb(dir)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 4 })
  }
}
export async function jpegBatch(input: Turn) {
  if ((input.images?.length ?? 0) > 8) throw new EngineError('engine_invalid')
  return Promise.all(
    (input.images ?? []).map((i) =>
      sharp(i.path).rotate().resize(1280, 1280, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 86 }).toBuffer()
    )
  )
}
export interface CliSession {
  start(): void
  receive(row: Record<string, unknown>): string | void
  cancel(): void
}
interface Options {
  cwd: string
  failure?: (stdout: string, stderr: string) => Error
  beforeStart?: () => void
  signal?: AbortSignal
  timeoutMs?: number
  input?: string
  session?: (send: (msg: object) => void) => CliSession
}
async function killTree(pid: number) {
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {}
    return
  }
  await new Promise<void>((resolve) => {
    const killer = spawn(
      join(process.env.SystemRoot || 'C:/Windows', 'System32/taskkill.exe'),
      ['/PID', String(pid), '/T', '/F'],
      { windowsHide: true, shell: false, stdio: 'ignore' }
    )
    killer.on('close', () => resolve()).on('error', () => resolve())
  })
}
// The Windows Doubao launcher can retain a handle to its inherited cwd after
// it exits. Keep that cwd empty and stable. ACP's -C and session/new still point
// exclusively at the unique per-turn directory containing the re-encoded files.
function launcherDirectory(name: Cli, batch: string) {
  if (name !== 'doubao' || process.platform !== 'win32') return batch
  const dir = join(tmpdir(), 'muse-doubao-host')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!lstatSync(dir).isDirectory()) throw new EngineError('engine_permission')
  return dir
}
export class CliProcessRunner {
  run(name: Cli, args: string[], options: Options): Promise<string> {
    return new Promise((resolve, reject) => {
      const { cwd, signal } = options
      signal?.throwIfAborted()
      const command = locate(name)
      if (!command) throw new EngineError('engine_missing')
      const host = launcherDirectory(name, cwd)
      options.beforeStart?.()
      // Never use a batch shim: schema, paths and model IDs are independent argv entries.
      const child = spawn(command.node, [command.entry, ...args], {
        cwd: host,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: 'pipe'
      })
      let pending = '',
        err = '',
        closed = false,
        stopping = false,
        finished = false
      const decoder = new StringDecoder('utf8')
      const session = options.session?.((message) => {
        if (child.stdin.writable) child.stdin.write(JSON.stringify(message) + '\n')
      })
      let close!: () => void
      const exited = new Promise<void>((r) => (close = r))
      const abort = () => void stop(signal?.reason ?? new EngineError('engine_timeout'))
      const timeout = setTimeout(() => void stop(new EngineError('engine_timeout')), options.timeoutMs ?? 150000)
      function finish(error?: unknown, value?: string) {
        if (finished) return
        finished = true
        clearTimeout(timeout)
        signal?.removeEventListener('abort', abort)
        if (error) reject(error)
        else resolve(value ?? pending)
      }
      async function stop(error?: unknown, value?: string) {
        if (stopping || finished) return
        stopping = true
        if (error) session?.cancel()
        // Allow a completed ACP session to close its own streams before using the tree kill fallback.
        if (!error && session && !closed) {
          child.stdin.end()
          await Promise.race([exited, new Promise<void>((done) => setTimeout(done, 750).unref())])
        }
        if (!closed && child.pid) {
          await killTree(child.pid)
          if (!closed) child.kill()
          await exited
        }
        finish(error, value)
      }
      child.once('error', (error) => {
        if (!stopping) finish(engineFailure(error))
      })
      child.stdin.on('error', () => {})
      child.stderr.on('data', (d) => {
        err = (err + d.toString()).slice(-4096)
      })
      child.stdout.on('data', (d: Buffer) => {
        if (stopping || finished) return
        pending += decoder.write(d)
        if (pending.length > 8 * 1024 * 1024) return void stop(new EngineError('engine_invalid'))
        if (!session) return
        try {
          let end: number
          while ((end = pending.indexOf('\n')) >= 0) {
            const line = pending.slice(0, end).trim()
            pending = pending.slice(end + 1)
            if (!line) continue
            const value = session.receive(JSON.parse(line))
            if (value !== undefined) return void stop(undefined, value)
          }
        } catch (error) {
          // Preserve budget and cancellation errors raised by beforeTurn.
          void stop(
            error instanceof EngineError || (error instanceof Error && 'reason' in error)
              ? error
              : new EngineError('engine_invalid')
          )
        }
      })
      child.once('close', (code) => {
        closed = true
        close()
        if (stopping) return
        pending += decoder.end()
        if (code !== 0 || session) finish(options.failure?.(pending, err) ?? engineFailure(err + ' ' + pending))
        else finish()
      })
      signal?.addEventListener('abort', abort, { once: true })
      if (session) session.start()
      else child.stdin.end(options.input)
    })
  }
}
