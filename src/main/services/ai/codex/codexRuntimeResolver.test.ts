import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CodexRuntimeResolver, compareSemVer, parseSemVer, runtimeFiles } from './codexRuntimeResolver'

const latest = '0.180.0-alpha.5.1'
const previous = '0.166.0-alpha.5.1'

it('orders numeric SemVer identifiers, release versions and ASCII identifiers without precision loss', () => {
  const order = ['0.180.0', '0.180.0-alpha.10.2', '0.180.0-alpha.5.11', latest, previous, '0.163.0-alpha.10.2']
  expect([...order].reverse().sort((a, b) => compareSemVer(b, a))).toEqual(order)
  const sequence = ['alpha', 'alpha.1', 'alpha.beta', 'beta', 'beta.2', 'beta.11', 'rc.1']
  expect(sequence.map(v => '1.0.0-' + v).reverse().sort(compareSemVer)).toEqual(sequence.map(v => '1.0.0-' + v))
  expect(compareSemVer('1.0.0-9007199254740993', '1.0.0-9007199254740992')).toBeGreaterThan(0)
  expect(compareSemVer('9007199254740993.0.0', '9007199254740992.0.0')).toBeGreaterThan(0)
  expect(compareSemVer('1.0.0-A', '1.0.0-a')).toBeLessThan(0)
  expect(compareSemVer('1.0.0-01a+build.01', '1.0.0-01a+other')).toBe(0)
  expect(compareSemVer('1.0.0+02', '1.0.0')).toBe(0)
  for (const invalid of ['v1.0.0', '1.0', '1.0.0.1', '01.1.0', '1.00.0', '1.0.00', '1.0.0-a.01',
    '1.0.0-', '1.0.0-a..b', '1.0.0-a_b', '1.0.0+', '1.0.0+x..y', '1.0.0+中文', '1.0.0 ']) {
    expect(() => parseSemVer(invalid)).toThrow()
  }
})

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'muse-runtime-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true, maxRetries: 3 }) })

async function runtime(dir: string, version: string) {
  await mkdir(dir, { recursive: true })
  for (const file of runtimeFiles) await writeFile(join(dir, file), version)
  return join(dir, 'codex.exe')
}

function fixture() {
  const env: NodeJS.ProcessEnv = { LOCALAPPDATA: root, USERPROFILE: root, ProgramFiles: root }
  const options = { resourcesPath: join(root, 'resources'), userDataPath: join(root, 'data') }
  const builtin = join(options.resourcesPath, 'codex')
  const bin = join(root, 'OpenAI', 'Codex', 'bin')
  const plugin = join(root, '.codex', 'plugins', '.plugin-appserver')
  const vendor = join(root, 'vendor', 'codex', 'win32-' + process.arch)
  const verify = vi.fn(async (paths: string[]) => paths.map(path => !path.includes('unsigned')))
  const probe = vi.fn((path: string) => readFile(path, 'utf8'))
  const warn = vi.fn()
  const resolver = new CodexRuntimeResolver({ platform: 'win32', env, verify, probe, warn })
  return { env, options, builtin, bin, plugin, vendor, verify, probe, resolver, warn }
}

it('requires all four files, ignores PATH and nested bins, and never probes a rejected helper or CLI', async () => {
  const f = fixture()
  const bundled = await runtime(f.builtin, latest)
  await mkdir(join(f.bin, 'rg'), { recursive: true })
  await writeFile(join(f.bin, 'rg', 'rg.exe'), '')
  await runtime(join(f.bin, 'rg', 'nested'), '5.0.0')
  const incomplete = await runtime(join(f.bin, 'partial'), latest)
  await rm(join(dirname(incomplete), runtimeFiles[2]))
  await mkdir(join(dirname(incomplete), runtimeFiles[2]))
  f.env.PATH = dirname(await runtime(join(root, 'path'), '7.0.0'))
  f.env.MUSE_CODEX_BINARY = await runtime(join(root, 'unsigned'), '4.0.0')
  await runtime(f.plugin, '3.0.0')
  f.verify.mockImplementation(async paths => paths.map(path => !path.includes('unsigned') && !path.endsWith(runtimeFiles[3])))
  expect((await f.resolver.resolve(f.options)).map(r => r.binary)).toEqual([bundled])
  expect(f.verify).toHaveBeenCalledTimes(1)
  expect(f.verify.mock.calls[0]![0]).toHaveLength(8)
  expect(f.probe.mock.calls).toEqual([[bundled]])
  expect(f.warn).toHaveBeenCalledWith(expect.stringContaining('untrusted'))
})

it('rejects directory junctions and checks renamed development binaries as well as their siblings', async () => {
  const f = fixture()
  const real = dirname(await runtime(join(root, 'real'), latest))
  await symlink(real, join(root, 'junction'), 'junction')
  f.env.MUSE_CODEX_BINARY = join(root, 'junction', 'codex.exe')
  const vendor = await runtime(f.vendor, previous)
  await runtime(root, '2.0.0')
  await writeFile(join(root, '.qa-codex.exe'), '2.0.0')
  f.verify.mockImplementation(async paths => paths.map(path => !path.endsWith('.qa-codex.exe')))
  expect((await f.resolver.resolve({ ...f.options, projectRoot: root })).map(c => c.binary)).toEqual([vendor])
  expect(f.probe.mock.calls).toEqual([[vendor]])
  expect(f.verify.mock.calls[0]![0]).toHaveLength(5)
})

it('prefers resources on ties, promotes newer signed files, limits probes to two and invalidates caches on changes', async () => {
  const f = fixture()
  const bundled = await runtime(f.builtin, latest)
  const local = await runtime(join(f.bin, 'abc'), latest)
  const plugin = await runtime(f.plugin, previous)
  f.env.MUSE_CODEX_BINARY = local
  let active = 0, peak = 0
  f.probe.mockImplementation(async file => {
    peak = Math.max(peak, ++active)
    await new Promise(resolve => setTimeout(resolve, 15))
    active--
    return readFile(file, 'utf8')
  })
  const first = await f.resolver.resolve(f.options)
  expect(first.map(r => r.binary)).toEqual([bundled, local, plugin])
  expect(peak).toBeLessThanOrEqual(2)
  await f.resolver.resolve(f.options)
  expect(f.verify).toHaveBeenCalledTimes(1)
  expect(f.probe).toHaveBeenCalledTimes(3)
  await writeFile(local, '0.180.0')
  await expect(f.resolver.assertUnchanged(first[1]!)).rejects.toThrow('changed')
  expect((await f.resolver.resolve(f.options))[0]).toMatchObject({ binary: local, version: '0.180.0' })
  expect(f.verify).toHaveBeenLastCalledWith([local])
  expect(f.probe).toHaveBeenCalledTimes(4)
  await writeFile(join(dirname(local), runtimeFiles[1]), 'changed')
  f.verify.mockResolvedValue([false])
  expect((await f.resolver.resolve(f.options)).map(c => c.binary)).toEqual([bundled, plugin])
  expect(f.probe).toHaveBeenCalledTimes(4)
})

it('keeps the bundled runtime usable if PowerShell fails or external files change during verification', async () => {
  const f = fixture()
  await runtime(f.builtin, latest)
  const file = await runtime(f.plugin, '1.0.0')
  f.verify.mockRejectedValueOnce(Error('Access denied')).mockImplementationOnce(async paths => {
    await writeFile(file, 'tampered')
    return paths.map(() => true)
  })
  for (let i = 0; i < 2; i++) {
    expect((await f.resolver.resolve(f.options)).map(c => c.source)).toEqual(['resources'])
  }
  expect(f.probe).toHaveBeenCalledTimes(1)
})

it('only copies a strictly newer WindowsApps package and revalidates the copy', async () => {
  const f = fixture()
  const name = 'OpenAI.Codex_123.0.0.0_x64__2p2nqsd0c76g0'
  const file = await runtime(join(root, 'WindowsApps', name, 'app', 'resources'), latest)
  const destination = join(f.options.userDataPath, 'codex-runtime', name)
  await runtime(f.builtin, latest)
  expect((await f.resolver.resolve(f.options)).map(c => c.source)).toEqual(['resources'])
  await expect(readdir(destination)).rejects.toMatchObject({ code: 'ENOENT' })
  await writeFile(file, '0.180.0')
  const results = await f.resolver.resolve(f.options)
  expect(results[0]).toMatchObject({ binary: join(destination, 'codex.exe'), version: '0.180.0' })
  expect(results[1]?.source).toBe('resources')
  expect(f.verify).toHaveBeenLastCalledWith(runtimeFiles.map(file => join(destination, file)))
})

it('stages only the highest signed build, does not downgrade and leaves the old directory intact on staging failure', async () => {
  const f = fixture()
  const vendor = await runtime(f.vendor, '0.163.0-alpha.10.2')
  await runtime(f.plugin, previous)
  const local = await runtime(join(f.bin, 'abc'), latest)
  f.env.MUSE_CODEX_RUNTIME_DIR = dirname(await runtime(join(root, 'pinned'), '0.164.0'))
  const best = await f.resolver.prepare(f.vendor)
  expect(best.binary).toBe(local)
  expect(f.verify.mock.calls[0]![0]).toContain(vendor)
  for (const file of runtimeFiles) expect(await readFile(join(f.vendor, file), 'utf8')).toBe(latest)
  await rm(dirname(local), { recursive: true })
  expect((await f.resolver.prepare(f.vendor)).binary).toBe(vendor)
  await runtime(f.env.MUSE_CODEX_RUNTIME_DIR, '0.180.0')
  f.verify.mockImplementation(async paths => paths.map(path => !path.includes('.codex-stage-')))
  await expect(f.resolver.prepare(f.vendor)).rejects.toThrow('Staged')
  for (const file of runtimeFiles) expect(await readFile(join(f.vendor, file), 'utf8')).toBe(latest)
  expect(await readdir(dirname(f.vendor))).toEqual(['win32-' + process.arch])
})

it.runIf(process.platform === 'win32')('rejects unsigned files with the real Windows signature verifier before probing', async () => {
  const f = fixture()
  await runtime(f.plugin, latest)
  const resolver = new CodexRuntimeResolver({ env: f.env, probe: f.probe, warn: f.warn })
  expect(await resolver.resolve(f.options)).toEqual([])
  expect(f.warn).toHaveBeenCalledWith(expect.stringContaining('untrusted'))
  expect(f.warn).not.toHaveBeenCalledWith(expect.stringContaining('verification failed'), expect.anything())
  expect(f.probe).not.toHaveBeenCalled()
}, 60_000)
