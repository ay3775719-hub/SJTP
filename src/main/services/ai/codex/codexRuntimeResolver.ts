// Also loaded directly by scripts/prepare-codex-runtime.mjs using Node's TypeScript support.
// Keep this module independent of Electron, project aliases and non-erasable TS syntax.
import { execFile } from 'node:child_process'
import { copyFile, lstat, mkdir, mkdtemp, readdir, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
export const runtimeFiles = [
  'codex.exe', 'codex-code-mode-host.exe', 'codex-command-runner.exe', 'codex-windows-sandbox-setup.exe'
] as const

// Keep numeric identifiers as strings. SemVer places no size limit on them.
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
export function parseSemVer(version: string) {
  const match = semver.exec(version)
  if (!match) throw Error('Invalid SemVer: ' + version)
  const prerelease = match[4]?.split('.') ?? []
  if (prerelease.some(part => /^0\d+$/.test(part))) throw Error('Invalid SemVer: ' + version)
  return { core: match.slice(1, 4), prerelease }
}

function compareIdentifier(a: string, b: string) {
  const numericA = /^\d+$/.test(a), numericB = /^\d+$/.test(b)
  if (numericA !== numericB) return numericA ? -1 : 1
  if (numericA && a.length !== b.length) return a.length - b.length
  return a === b ? 0 : a < b ? -1 : 1
}

export function compareSemVer(left: string, right: string) {
  const a = parseSemVer(left), b = parseSemVer(right)
  for (let i = 0; i < 3; i++) {
    const order = compareIdentifier(a.core[i]!, b.core[i]!)
    if (order) return order
  }
  if (!a.prerelease.length || !b.prerelease.length) return b.prerelease.length - a.prerelease.length
  for (let i = 0; i < Math.min(a.prerelease.length, b.prerelease.length); i++) {
    const order = compareIdentifier(a.prerelease[i]!, b.prerelease[i]!)
    if (order) return order
  }
  return a.prerelease.length - b.prerelease.length
}

async function probeVersion(binary: string) {
  const { stdout } = await execute(binary, ['--version'], { timeout: 4000, windowsHide: true })
  return stdout.trim().replace(/^(?:codex(?:-cli|_cli_rs)?\s+)?v?/i, '')
}

// Paths are data, never PowerShell source. Use the system binary and built-in modules only.
async function verifySignatures(paths: string[]): Promise<boolean[]> {
  const system = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0')
  const command = String.raw`
    $ErrorActionPreference = 'Stop'
    $pool = [RunspaceFactory]::CreateRunspacePool(1, 4)
    $pool.Open()
    $checks = foreach ($file in (ConvertFrom-Json -InputObject $env:MUSE_SIGNATURE_PATHS)) {
      $ps = [PowerShell]::Create()
      $ps.RunspacePool = $pool
      [void]$ps.AddCommand('Get-AuthenticodeSignature').AddParameter('LiteralPath', $file)
      @{ ps = $ps; handle = $ps.BeginInvoke() }
    }
    foreach ($check in $checks) {
      try {
        $sig = $check.ps.EndInvoke($check.handle)[0]
        $publisher = $sig.SignerCertificate.GetNameInfo('SimpleName', $false)
        if ($sig.Status -eq 'Valid' -and $publisher -match '^OpenAI\b') { '1' } else { '0' }
      } catch { '0' } finally { $check.ps.Dispose() }
    }
    $pool.Dispose()`
  const { stdout } = await execute(join(system, 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', command], {
    windowsHide: true, timeout: 45_000,
    env: { ...process.env, PSModulePath: join(system, 'Modules'), MUSE_SIGNATURE_PATHS: JSON.stringify(paths) }
  })
  const results = stdout.trim().split(/\r?\n/)
  if (results.length !== paths.length) throw Error('Incomplete Authenticode response')
  return results.map(result => result === '1')
}

type Location = { binary: string; source: 'external' | 'resources' | 'vendor' | 'windowsApps' | 'path' }
export type CodexRuntime = Location & { version: string; fingerprint: string }
type RuntimePaths = { userDataPath: string; resourcesPath: string; projectRoot?: string }
type Checks = {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  warn?: (message: string, error?: unknown) => void
  verify?: typeof verifySignatures
  probe?: typeof probeVersion
}

async function directoryChain(path: string, allowMissing = false) {
  for (let current = path; current !== dirname(current); current = dirname(current)) {
    const entry = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (allowMissing && error.code === 'ENOENT') return null
      throw error
    })
    if (entry && !entry.isDirectory()) throw Error('Expected a directory without junctions or symlinks: ' + current)
  }
}

async function snapshot(binary: string, windows: boolean) {
  if (windows) {
    if (!binary.toLowerCase().endsWith('.exe')) throw Error('Expected a Windows executable')
    await directoryChain(dirname(binary))
  }
  const files = windows ? runtimeFiles.map(name => join(dirname(binary), name)) : [binary]
  // A renamed explicit CLI or .qa-codex.exe must itself be checked in addition to the four siblings.
  if (windows && basename(binary) !== 'codex.exe') files.push(binary)
  const entries = await Promise.all(files.map(async path => {
    const file = await (windows ? lstat(path) : stat(path))
    if (!file.isFile()) throw Error('Not a regular file: ' + path)
    return { path, key: JSON.stringify([path, file.size, file.mtimeMs, file.ctimeMs, file.ino]) }
  }))
  return { entries, fingerprint: JSON.stringify(entries.map(e => e.key)) }
}

export class CodexRuntimeResolver {
  private readonly signatures = new Map<string, boolean>()
  private readonly versions = new Map<string, string>()
  private readonly platform: NodeJS.Platform
  private readonly windows: boolean
  private readonly checks: Checks
  private readonly env: NodeJS.ProcessEnv
  private readonly warn: NonNullable<Checks['warn']>

  constructor(checks: Checks = {}) {
    this.checks = checks
    this.platform = checks.platform ?? process.platform
    this.windows = this.platform === 'win32'
    this.env = checks.env ?? process.env
    this.warn = checks.warn ?? console.warn
  }

  private async directories(root: string) {
    try {
      await directoryChain(root)
      const entries = await readdir(root, { withFileTypes: true })
      return entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
    } catch (error) {
      this.warn('Cannot enumerate Codex runtimes in ' + root, error)
      return []
    }
  }

  private async localWindows(): Promise<Location[]> {
    const locations: Location[] = []
    if (this.env.LOCALAPPDATA) {
      const root = join(this.env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin')
      for (const name of await this.directories(root)) {
        locations.push({ binary: join(root, name, 'codex.exe'), source: 'external' })
      }
    }
    if (this.env.USERPROFILE) {
      locations.push({ binary: join(this.env.USERPROFILE, '.codex', 'plugins', '.plugin-appserver', 'codex.exe'), source: 'external' })
    }
    return locations
  }

  async assertUnchanged(runtime: CodexRuntime) {
    if (runtime.source === 'path') return
    const current = await snapshot(runtime.binary, this.windows)
    if (current.fingerprint !== runtime.fingerprint) throw Error('Codex runtime changed after validation')
  }

  private async rank(locations: Location[], preparing = false): Promise<CodexRuntime[]> {
    const distinct = new Map<string, Location>()
    for (const location of locations) {
      const binary = resolve(location.binary)
      const key = this.windows ? binary.toLowerCase() : binary
      if (!distinct.has(key)) distinct.set(key, { ...location, binary })
    }
    const inspected = await Promise.all([...distinct.values()].map(async location => {
      try {
        const files = await snapshot(location.binary, this.windows)
        const signed = this.windows && (preparing || location.source === 'external' || location.source === 'windowsApps')
        return { ...location, ...files, signed }
      } catch (error) {
        this.warn('Skipping incomplete Codex runtime ' + location.binary, error)
        return null
      }
    }))
    const complete = inspected.filter(item => item !== null)
    const unchecked = complete.flatMap(c => c.signed ? c.entries.filter(e => !this.signatures.has(e.key)) : [])
    if (unchecked.length) {
      try {
        const valid = await (this.checks.verify ?? verifySignatures)(unchecked.map(e => e.path))
        unchecked.forEach((entry, i) => this.signatures.set(entry.key, valid[i] === true))
      } catch (error) {
        this.warn('Codex Authenticode verification failed', error)
      }
    }

    const results: CodexRuntime[] = []
    let next = 0
    const worker = async () => {
      while (next < complete.length) {
        const { binary, source, fingerprint, signed, entries } = complete[next++]!
        if (signed && !entries.every(entry => this.signatures.get(entry.key))) {
          this.warn('Skipping untrusted Codex runtime ' + binary)
          continue
        }
        try {
          const runtime = { binary, source, fingerprint, version: '' }
          await this.assertUnchanged(runtime)
          let version = this.versions.get(fingerprint)
          if (!version) {
            version = await (this.checks.probe ?? probeVersion)(binary)
            parseSemVer(version)
            await this.assertUnchanged(runtime)
            this.versions.set(fingerprint, version)
          }
          results.push({ ...runtime, version })
        } catch (error) {
          if (preparing && source === 'vendor') throw Error('Cannot rule out a vendor downgrade', { cause: error })
          this.warn('Skipping unusable Codex runtime ' + binary, error)
        }
      }
    }
    await Promise.all([worker(), worker()])
    const priority = (r: Location) => r.source === 'resources' ? 0 : r.source === 'vendor' ? 1 : 2
    return results.sort((a, b) => compareSemVer(b.version, a.version) || priority(a) - priority(b) ||
      a.binary.localeCompare(b.binary))
  }

  async resolve(options: RuntimePaths): Promise<CodexRuntime[]> {
    const exe = this.windows ? 'codex.exe' : 'codex'
    const locations: Location[] = [{ binary: join(options.resourcesPath, 'codex', exe), source: 'resources' }]
    if (options.projectRoot) {
      locations.push({ binary: join(options.projectRoot, 'vendor', 'codex', this.platform + '-' + process.arch, exe), source: 'vendor' })
      locations.push({ binary: join(options.projectRoot, '.qa-codex.exe'), source: 'external' })
    }
    const explicit = this.env.MUSE_CODEX_BINARY?.trim()
    if (explicit) locations.push({ binary: explicit, source: 'external' })
    if (!this.windows) {
      const candidates = await this.rank(locations)
      if (candidates.length) return candidates
      // Preserve the existing non-Windows CLI fallback.
      const version = await (this.checks.probe ?? probeVersion)('codex')
      parseSemVer(version)
      return [{ binary: 'codex', source: 'path', fingerprint: 'codex:' + version, version }]
    }

    locations.push(...await this.localWindows())
    const root = join(this.env.ProgramFiles || 'C:\\Program Files', 'WindowsApps')
    for (const name of await this.directories(root)) {
      if (/^OpenAI\.Codex_[\w.-]+$/i.test(name)) {
        locations.push({ binary: join(root, name, 'app', 'resources', exe), source: 'windowsApps' })
      }
    }
    const ranked = await this.rank(locations)
    const candidates = ranked.filter(c => c.source !== 'windowsApps')
    for (const pkg of ranked.filter(c => c.source === 'windowsApps')) {
      if (candidates[0] && compareSemVer(pkg.version, candidates[0].version) <= 0) break
      const name = basename(resolve(dirname(pkg.binary), '..', '..'))
      const target = join(options.userDataPath, 'codex-runtime', name)
      try {
        const location = { binary: join(target, exe), source: 'external' } as const
        let [copy] = await this.rank([location])
        if (copy?.version !== pkg.version) {
          await this.install(pkg, target)
          const installed = await this.rank([location])
          copy = installed[0]
        }
        if (!copy || copy.version !== pkg.version) throw Error('Invalid WindowsApps runtime copy')
        candidates.unshift(copy)
        break
      } catch (error) {
        this.warn('Skipping inaccessible WindowsApps runtime ' + pkg.binary, error)
      }
    }
    return candidates
  }

  async prepare(destination: string): Promise<CodexRuntime> {
    if (!this.windows) throw Error('Preparing a Windows Codex runtime requires Authenticode on Windows')
    const vendor = { binary: join(destination, 'codex.exe'), source: 'vendor' } as const
    const locations: Location[] = [vendor, ...await this.localWindows()]
    const explicit = this.env.MUSE_CODEX_RUNTIME_DIR?.trim()
    if (explicit) locations.push({ binary: join(explicit, 'codex.exe'), source: 'external' })
    const [best] = await this.rank(locations, true)
    if (!best) throw Error('No complete, OpenAI-signed Codex runtime. Update Codex Desktop or set MUSE_CODEX_RUNTIME_DIR.')
    if (best.source === 'vendor') await this.assertUnchanged(best)
    else await this.install(best, destination)
    return best
  }

  private async install(source: CodexRuntime, destination: string) {
    const target = resolve(destination)
    await this.assertUnchanged(source)
    await directoryChain(target, true)
    await mkdir(dirname(target), { recursive: true })
    const staging = await mkdtemp(join(dirname(target), '.codex-stage-'))
    const next = join(staging, 'next'), previous = join(staging, 'previous')
    let keepBackup = false
    try {
      await mkdir(next)
      for (const file of runtimeFiles) await copyFile(join(dirname(source.binary), file), join(next, file))
      const [copy] = await this.rank([{ binary: join(next, 'codex.exe'), source: 'external' }])
      if (!copy || copy.version !== source.version) throw Error('Staged Codex runtime failed validation')
      await this.assertUnchanged(source)
      await directoryChain(target, true)
      const [existing] = await this.rank([{ binary: join(target, 'codex.exe'), source: 'vendor' }], true)
      if (existing && compareSemVer(existing.version, copy.version) > 0) throw Error('Refusing to downgrade Codex runtime')
      await this.assertUnchanged(copy)
      try {
        await rename(target, previous)
        keepBackup = true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      try {
        await rename(next, target)
        keepBackup = false
      } catch (error) {
        if (keepBackup) {
          await rename(previous, target)
          keepBackup = false
        }
        throw error
      }
    } finally {
      // A failed rollback must leave the last known directory intact for recovery.
      if (!keepBackup) await rm(staging, { recursive: true, force: true, maxRetries: 3 })
    }
  }
}
