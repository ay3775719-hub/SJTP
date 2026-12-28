import { accessSync, constants, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path'
import { compareSemVer, parseSemVer } from '../codex/codexRuntimeResolver'

const packages = {
  doubao: { name: '@bytedance/doubao-cli', entry: 'scripts/run.cjs' },
  codebuddy: { name: '@tencent-ai/codebuddy-code', entry: 'bin/codebuddy' },
  opencli: { name: '@jackwener/opencli', entry: 'dist/src/main.js' }
}
export type Cli = keyof typeof packages
type Location = { node: string; entry: string; version?: string }
type Options = { home?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform }

function versionOf(value: unknown) {
  if (typeof value !== 'string') return
  try {
    parseSemVer(value)
    return value
  } catch {
    return undefined
  }
}

function readText(path: string, limit = 64 * 1024) {
  try {
    const file = statSync(path, { throwIfNoEntry: false })
    if (file?.isFile() && file.size <= limit) return readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
  } catch { /* Optional or inaccessible installation. */ }
  return ''
}

function metadata(path: string) {
  try {
    return JSON.parse(readText(path, 1024 * 1024)) as { name?: unknown; version?: unknown }
  } catch {
    return undefined
  }
}

function subdirs(root: string, pattern: RegExp) {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter(d => d.isDirectory() && pattern.test(d.name))
      .map(d => d.name)
  } catch {
    return []
  }
}

function packageFile(root: string, file: string) {
  const path = realpathSync.native(join(root, file))
  const local = relative(root, path)
  if (isAbsolute(local) || local === '..' || local.startsWith('..' + sep) || !statSync(path).isFile()) return
  return path
}

// Recognize only a literal official entry or its node_modules/.bin shim. Never
// interpret batch commands, shell substitutions, or arbitrary environment keys.
function shimRoots(shim: string, cli: Cli, vars: Record<string, string | undefined>) {
  const roots: string[] = []
  const pkg = packages[cli]
  const suffixes = ['/' + pkg.name + '/' + pkg.entry, '/.bin/' + cli, '/.bin/' + cli + '.cmd']
  function accept(literal: string) {
    const path = literal.replace(/\\/g, '/')
    if (!isAbsolute(path) || path.startsWith('//') || /[%$|\x00]/.test(path)) return
    // npm's .bin/../<scope> and bin/../lib/node_modules stay within a known prefix.
    const clean = path.replace(/\/{2,}/g, '/').replace(/\/node_modules\/\.bin\/\.\.\//g, '/node_modules/')
      .replace(/\/bin\/\.\.\/lib\/node_modules\//g, '/lib/node_modules/')
    if (clean.split('/').includes('..')) return
    for (const suffix of suffixes) {
      if (clean.endsWith('/node_modules' + suffix)) roots.push(normalize(clean.slice(0, -suffix.length)))
    }
  }
  try {
    const file = lstatSync(shim, { throwIfNoEntry: false })
    if (!file) return roots
    const target = file.isSymbolicLink() ? realpathSync.native(shim) : shim
    if (file.isSymbolicLink()) accept(target)
    if (roots.length) return roots
    const dir = dirname(target)
    for (const match of readText(target).matchAll(/"([^"\r\n]*)"|'([^'\r\n]*)'|[^\s"']+/g)) {
      const token = match[1] ?? match[2] ?? match[0]
      const literal = token.replace(/%~dp0|%dp0%|\$basedir\b|%(USERPROFILE|LOCALAPPDATA|APPDATA)%/gi,
        (raw, key?: string) => key ? vars[key.toUpperCase()] ?? raw : dir + sep)
      accept(literal)
    }
  } catch { /* Ignore broken links. */ }
  return roots
}

export function doubaoDataDir(home = homedir(), env = process.env, platform = process.platform) {
  const data = platform === 'win32' ? env.LOCALAPPDATA || join(home, 'AppData/Local')
    : platform === 'darwin' ? join(home, 'Library/Application Support')
    : env.XDG_DATA_HOME || join(home, '.local/share')
  if (isAbsolute(data)) return join(data, 'doubao_cli')
}

function nativeDoubaoVersion(home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  const data = doubaoDataDir(home, env, platform)
  if (data) return versionOf(metadata(join(data, 'app/current/manifest.json'))?.version)
}

function searchLocations(cli: Cli, home: string, env: NodeJS.ProcessEnv, windows: boolean) {
  const workNode = join(home, '.workbuddy/binaries/node')
  const path = (env.PATH ?? '').split(delimiter).map(p => p.trim().replace(/^"|"$/g, '')).filter(isAbsolute)
  const roots = new Set<string>()
  const nodeDirs = new Set(path)
  const prefix = (dir?: string) => {
    if (!dir || !isAbsolute(dir)) return
    roots.add(join(dir, 'node_modules'))
    roots.add(join(dir, 'lib/node_modules'))
    nodeDirs.add(dir)
    nodeDirs.add(join(dir, 'bin'))
  }
  if (cli === 'doubao') prefix(join(home, '.local/doubao-cli'))
  if (cli === 'codebuddy') prefix(join(workNode, 'workspace'))
  const vars = {
    USERPROFILE: env.USERPROFILE || home,
    LOCALAPPDATA: env.LOCALAPPDATA || join(home, 'AppData/Local'),
    APPDATA: env.APPDATA || join(home, 'AppData/Roaming')
  }
  for (const dir of new Set([...path, join(home, '.local/bin')])) {
    prefix(dir)
    roots.add(join(dir, '../lib/node_modules'))
    if (/^(bin|\.bin|shims)$/i.test(basename(dir))) prefix(dirname(dir))
    for (const file of [cli + '.cmd', cli]) {
      for (const root of shimRoots(join(dir, file), cli, vars)) roots.add(root)
    }
  }
  if (windows) prefix(join(vars.APPDATA, 'npm'))
  prefix(join(home, '.agent-reach/tools/npm-global'))
  prefix(env.npm_config_prefix || env.NPM_CONFIG_PREFIX)
  if (env.PNPM_HOME && isAbsolute(env.PNPM_HOME)) {
    const global = join(env.PNPM_HOME, 'global')
    prefix(global)
    for (const version of subdirs(global, /^\d+$/)) prefix(join(global, version))
  }
  if (env.NVM_BIN && isAbsolute(env.NVM_BIN)) {
    prefix(env.NVM_BIN)
    prefix(dirname(env.NVM_BIN))
  }
  if (env.NVM_DIR && isAbsolute(env.NVM_DIR)) {
    for (const base of [env.NVM_DIR, join(env.NVM_DIR, 'versions/node')]) {
      prefix(base)
      for (const version of subdirs(base, /^v?\d/)) prefix(join(base, version))
    }
  }
  if (env.FNM_DIR && isAbsolute(env.FNM_DIR)) {
    prefix(env.FNM_DIR)
    const base = join(env.FNM_DIR, 'node-versions')
    for (const version of subdirs(base, /^v?\d/)) prefix(join(base, version, 'installation'))
  }

  return { roots, nodeDirs, workNode }
}

function installations(cli: Cli, roots: Set<string>, windows: boolean) {
  const pkg = packages[cli]
  const candidates = new Map<string, { entry: string; version?: string; root: string; prefix: string }>()
  for (const modules of roots) {
    try {
      const dir = join(modules, pkg.name)
      if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue
      const root = realpathSync.native(dir)
      const file = packageFile(root, 'package.json')
      const data = file && metadata(file)
      if (!data || data.name !== pkg.name) continue
      const entry = packageFile(root, pkg.entry)
      if (!entry || /\.(cmd|bat)$/i.test(entry)) continue
      const key = windows ? entry.toLowerCase() : entry
      if (!candidates.has(key)) candidates.set(key, { entry, version: versionOf(data.version), root, prefix: dirname(modules) })
    } catch { /* Reject incomplete installations and links escaping the package. */ }
  }
  // A non-SemVer package remains usable only when no versioned candidate works.
  return [...candidates.values()].sort((a, b) => a.version && b.version
    ? compareSemVer(b.version, a.version) : Number(!!b.version) - Number(!!a.version))
}

function findNode(dirs: Iterable<string>, windows: boolean) {
  for (const dir of dirs) {
    try {
      const file = join(dir, windows ? 'node.exe' : 'node')
      if (!statSync(file, { throwIfNoEntry: false })?.isFile()) continue
      const node = realpathSync.native(file)
      if (windows ? !/\.exe$/i.test(node) : /\.(cmd|bat)$/i.test(node)) continue
      accessSync(node, constants.X_OK)
      return node
    } catch { /* Continue with the next executable. */ }
  }
}

export function locate(
  cli: Cli,
  { home = homedir(), env = process.env, platform = process.platform }: Options = {}
): Location | undefined {
  const windows = platform === 'win32'
  const { roots, nodeDirs, workNode } = searchLocations(cli, home, env, windows)
  const ranked = installations(cli, roots, windows)
  if (!ranked.length) return

  const versions = join(workNode, 'versions')
  const current = versionOf(readText(join(versions, 'current'), 256).trim())
  if (current) nodeDirs.add(join(versions, current))
  const installed = subdirs(versions, /^\d/).filter(versionOf).sort((a, b) => compareSemVer(b, a))
  for (const version of installed) nodeDirs.add(join(versions, version))
  if (windows) nodeDirs.add(join(env.ProgramFiles || 'C:\\Program Files', 'nodejs'))
  else for (const dir of ['/usr/local/bin', '/opt/homebrew/bin', '/usr/bin']) nodeDirs.add(dir)

  const node = findNode(nodeDirs, windows)
  for (const { entry, root, prefix, version } of ranked) {
    const executable = node ?? findNode([dirname(entry), root, prefix, join(prefix, 'bin'), join(prefix, '../bin')], windows)
    if (executable) return {
      node: executable, entry,
      version: cli === 'doubao' ? nativeDoubaoVersion(home, env, platform) ?? version : version
    }
  }
}
