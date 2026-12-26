import { existsSync, mkdirSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'

export function isWithin(root: string, candidate: string): boolean {
  const path = relative(root, candidate)
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)
}

export interface LibraryDirectories {
  root: string
  originals: string
  thumbnails: string
  cache: string
  backups: string
  database: string
}

export function ensureLibrary(root: string): LibraryDirectories {
  const directories: LibraryDirectories = {
    root,
    originals: join(root, 'originals'),
    thumbnails: join(root, 'thumbnails'),
    cache: join(root, 'cache'),
    backups: join(root, 'backups'),
    database: existsSync(join(root, 'muse.sqlite3')) ? join(root, 'muse.sqlite3') : join(root, 'muse.db')
  }
  mkdirSync(directories.originals, { recursive: true })
  mkdirSync(directories.thumbnails, { recursive: true })
  mkdirSync(directories.cache, { recursive: true })
  mkdirSync(directories.backups, { recursive: true })
  return directories
}

/** Stored paths may come from either Windows or POSIX. Never follow an exported absolute path. */
export function managedName(path: string): string {
  const name = path.split(/[\\/]/).pop()
  if (!name || name === '.' || name === '..' || name.includes(':')) throw new Error('无效的受管文件名')
  return name
}

export function thumbnailPrefix(id: string): string {
  const prefix = id.slice(0, 2)
  if (!/^[a-zA-Z0-9_-]+$/.test(prefix)) throw new Error('无效的缩略图目录')
  return prefix
}
