import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CliProcessRunner, locate, type Cli } from './CliProcessRunner'
import * as locator from './cliLocator'

let home: string
let env: NodeJS.ProcessEnv
beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'muse cli-')))
  env = { USERPROFILE: home, LOCALAPPDATA: join(home, 'local'), APPDATA: join(home, 'roaming'), ProgramFiles: join(home, 'programs') }
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(home, { recursive: true, force: true, maxRetries: 3 })
})

const packages = {
  doubao: ['@bytedance/doubao-cli', 'scripts/run.cjs'],
  codebuddy: ['@tencent-ai/codebuddy-code', 'bin/codebuddy'],
  opencli: ['@jackwener/opencli', 'dist/src/main.js']
} as const
function write(path: string, text = '') {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, { mode: 0o755 })
  return path
}
function install(cli: Cli, prefix: string, version = '1.0.0', name: string = packages[cli][0]) {
  const dir = join(home, prefix, 'node_modules', packages[cli][0])
  write(join(dir, 'package.json'), JSON.stringify({ name, version }))
  return write(join(dir, packages[cli][1]))
}
const find = (cli: Cli, platform: NodeJS.Platform = 'win32') => locate(cli, { home, env, platform })

it('uses dedicated prefixes without PATH and reads the current WorkBuddy Node version as text', () => {
  const versions = join(home, '.workbuddy/binaries/node/versions')
  const node = write(join(versions, '22.22.2-6/node.exe'))
  const newest = write(join(versions, '22.22.2-10/node.exe'))
  write(join(versions, '22.22.2-9/node.exe'))
  write(join(versions, 'current'), ' 22.22.2-6\r\n')
  const doubao = install('doubao', '.local/doubao-cli', '2.39.2')
  const codebuddy = install('codebuddy', '.workbuddy/binaries/node/workspace', '2.168.2')
  expect(find('doubao')).toEqual({ node, entry: doubao, version: '2.39.2' })
  expect(find('codebuddy')).toEqual({ node, entry: codebuddy, version: '2.168.2' })
  write(join(versions, 'current'), '../outside')
  write(join(versions, '../outside/node.exe'))
  expect(find('codebuddy')?.node).toBe(newest)
  env.PATH = join(home, 'path')
  const fromPath = write(join(env.PATH, 'node.exe'))
  expect(find('codebuddy')?.node).toBe(fromPath)
})

it.each([
  ['doubao', '%USERPROFILE%\\custom path\\node_modules\\.bin\\doubao.cmd', 'custom path'],
  ['codebuddy', '%LOCALAPPDATA%\\wb\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy', 'local/wb'],
  ['opencli', '%APPDATA%\\custom\\node_modules\\.bin\\opencli.cmd', 'roaming/custom'],
  ['opencli', '%~dp0cli\\node_modules\\@jackwener\\opencli\\dist\\src\\main.js', '.local/bin/cli']
] as const)('reads %s shim target %s without executing commands', (cli, target, prefix) => {
  const marker = join(home, 'executed')
  write(join(home, '.local/bin', cli + '.cmd'), '@echo off\r\necho called > "' + marker + '"\r\ncall "' + target + '" %*')
  const entry = install(cli, prefix)
  const node = write(join(home, prefix, 'node.exe'))
  expect(find(cli)).toMatchObject({ node, entry })
  expect(existsSync(marker)).toBe(false)
})

it('accepts Unix shims and symlinks to the official entry', () => {
  const bin = join(home, 'active/bin')
  env.PATH = bin
  const node = write(join(bin, 'node'))
  const entry = install('opencli', 'custom/lib')
  write(join(bin, 'opencli'), '#!/bin/sh\nexec node "' + entry + '" "$@"')
  expect(find('opencli', 'linux')).toMatchObject({ node, entry })
  const target = install('doubao', 'other/lib')
  if (process.platform === 'win32') {
    // File symlinks require Developer Mode. Exercise realpath through an npm junction instead.
    symlinkSync(join(home, 'other/lib'), join(home, 'active/lib'), 'junction')
  } else {
    symlinkSync(target, join(bin, 'doubao'), 'file')
  }
  expect(find('doubao', 'darwin')).toMatchObject({ node, entry: target })
})

it('rejects traversal in wrappers, mismatched packages, directory entries and links leaving the package', () => {
  env.PATH = join(home, 'path')
  write(join(env.PATH, 'node.exe'))
  install('doubao', 'hidden')
  write(join(env.PATH, 'doubao.cmd'), 'node "%USERPROFILE%\\hidden\\node_modules\\@bytedance\\doubao-cli\\..\\outside.js"\n' +
    'node "%USERPROFILE%\\bad\\..\\hidden\\node_modules\\@bytedance\\doubao-cli\\scripts\\run.cjs"')
  install('doubao', 'path', '99.0.0', 'unofficial')
  const dir = join(home, '.local/doubao-cli/node_modules/@bytedance/doubao-cli')
  write(join(dir, 'package.json'), JSON.stringify({ name: packages.doubao[0], version: '100.0.0' }))
  mkdirSync(join(dir, 'scripts/run.cjs'), { recursive: true })
  const linked = join(home, 'roaming/npm/node_modules/@bytedance/doubao-cli')
  write(join(linked, 'package.json'), JSON.stringify({ name: packages.doubao[0] }))
  write(join(home, 'outside/run.cjs'))
  symlinkSync(join(home, 'outside'), join(linked, 'scripts'), 'junction')
  expect(find('doubao')).toBeUndefined()
})

it('ranks across PATH, npm and pnpm, preserving prerelease/build identifiers and demoting invalid SemVer', () => {
  env.PATH = ['relative', '"' + join(home, 'older') + '"', join(home, 'broken')].join(delimiter)
  const node = write(join(home, 'older/node.exe'))
  const unknown = install('opencli', 'broken', '999.9.0-01')
  expect(find('opencli')).toEqual({ node, entry: unknown, version: undefined })
  install('opencli', 'older', '2.0.9')
  install('opencli', 'roaming/npm', '2.1.0-alpha.9')
  env.npm_config_prefix = join(home, 'npm')
  install('opencli', 'npm', '2.1.0-alpha.10')
  expect(find('opencli')?.version).toBe('2.1.0-alpha.10')
  env.PNPM_HOME = join(home, 'pnpm')
  install('opencli', 'pnpm/global', '2.1.0-beta')
  install('opencli', 'pnpm/global/invalid', '10.0.0')
  install('opencli', 'pnpm/global/5/extra', '11.0.0')
  const entry = install('opencli', 'pnpm/global/5', '2.1.0-rc.1+build.7')
  expect(find('opencli')).toEqual({ node, entry, version: '2.1.0-rc.1+build.7' })
  install('opencli', '.agent-reach/tools/npm-global', '2.1.0')
  expect(find('opencli')?.version).toBe('2.1.0')
})

it.each([
  ['PATH', 'node/bin', 'node/lib'],
  ['NVM_BIN', 'node/bin', 'node/lib'],
  ['NVM_DIR', 'nvm', 'nvm/versions/node/v22.1.1/lib'],
  ['NVM_DIR', 'nvm', 'nvm/v22.1.1'],
  ['FNM_DIR', 'fnm', 'fnm/node-versions/v22.1.1/installation/lib']
])('finds CLI packages from %s at %s in %s', (key, dir, prefix) => {
  env[key] = join(home, dir)
  const node = write(join(home, 'programs/nodejs/node.exe'))
  const entry = install('opencli', prefix)
  expect(find('opencli')).toEqual({ node, entry, version: '1.0.0' })
})

it.each([
  ['win32', 'local'], ['darwin', 'Library/Application Support'], ['linux', '.local/share'], ['linux', 'xdg']
] as const)('uses the Doubao native manifest on %s under %s only for valid SemVer', (platform, root) => {
  env.PATH = join(home, 'path')
  write(join(env.PATH, platform === 'win32' ? 'node.exe' : 'node'))
  if (root === 'xdg') env.XDG_DATA_HOME = join(home, root)
  install('doubao', '.local/doubao-cli', '1.0.0-alpha.1')
  const manifest = join(home, root, 'doubao_cli/app/current/manifest.json')
  write(manifest, '{"version":"2.39.2"}')
  expect(find('doubao', platform)?.version).toBe('2.39.2')
  write(manifest, '{"version":"2.39.3-01"}')
  expect(find('doubao', platform)?.version).toBe('1.0.0-alpha.1')
})

it('keeps stderr separate except on successful metadata probes and passes environment overrides to the child only', async () => {
  const entry = write(join(home, 'fake.cjs'), [
    'process.stderr.write("head-" + "x".repeat(5000) + "-tail")',
    'if (process.env.MUSE_TEST_HELP) process.stdout.write(process.env.MUSE_TEST_HELP)',
    'if (process.env.MUSE_TEST_FAIL) process.exitCode = 2'
  ].join('\n'))
  vi.spyOn(locator, 'locate').mockReturnValue({ node: process.execPath, entry })
  const runner = new CliProcessRunner()
  const options = { cwd: home, env: { MUSE_TEST_HELP: 'stdout' } }
  expect(await runner.run('codebuddy', ['--help'], options)).toBe('stdout')
  expect(await runner.run('codebuddy', ['--help'], { cwd: home, mergeStderrOnSuccess: true })).toMatch(/^head-x{5000}-tail$/)
  expect(await runner.run('codebuddy', ['--help'], { ...options, mergeStderrOnSuccess: true })).toMatch(/^stdout\nhead-/)
  await expect(runner.run('codebuddy', ['--help'], {
    cwd: home, env: { MUSE_TEST_FAIL: '1' }, mergeStderrOnSuccess: true
  })).rejects.toMatchObject({ code: 'engine_unavailable' })
})
