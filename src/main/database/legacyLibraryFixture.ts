import { DatabaseSync } from 'node:sqlite'
import { migrations } from './migrations'
import { runTransaction } from './transaction'

// Prepare an on-disk fixture with the same transaction boundaries as DatabaseService.
export function legacyLibraryFixture(path: string, version: number): DatabaseSync {
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON')
    for (const migration of migrations) {
      if (migration.version > version) break
      const disable = 'foreignKeysOff' in migration && migration.foreignKeysOff
      if (disable) db.exec('PRAGMA foreign_keys=OFF')
      runTransaction(db, () => {
        db.exec(migration.sql)
        db.prepare('INSERT INTO schema_migrations(version,name) VALUES (?,?)').run(migration.version, migration.name)
      })
      if (disable) db.exec('PRAGMA foreign_keys=ON')
    }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
