import type { LibraryDirectories } from './LibraryPaths'

const pending = new WeakMap<LibraryDirectories, Promise<void>>()

// Keep thumbnail publication and its database insert together during maintenance.
export async function withLibraryFileLock<T>(library: LibraryDirectories, operation: () => T | Promise<T>): Promise<T> {
  const previous = pending.get(library)
  let release!: () => void
  const current = new Promise<void>((resolve) => { release = resolve })
  pending.set(library, current)
  try {
    await previous
    return await operation()
  } finally {
    release()
    if (pending.get(library) === current) pending.delete(library)
  }
}
