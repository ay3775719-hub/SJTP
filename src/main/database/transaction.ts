import type { DatabaseSync } from 'node:sqlite'

export function runTransaction<T>(db: DatabaseSync, operation: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = operation()
    db.exec('COMMIT')
    return result
  } catch (error) {
    // SQLite can already have rolled back on I/O errors. Preserve the original error.
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}
