// Built-in node:sqlite (DatabaseSync) avoids native-module compilation on Windows.
import { DatabaseSync } from 'node:sqlite';

export type DB = DatabaseSync;

/** `largeCache` trades memory for speed (32 MB of pages, temp tables in memory). It is per process, so
 *  only the web server asks for it: supervisors, MCP servers and the CLI keep SQLite's defaults. */
export function openDb(path: string, opts: { largeCache?: boolean | undefined } = {}): DB {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA synchronous = NORMAL');
    if (opts.largeCache) {
      db.exec('PRAGMA cache_size = -32000');
      db.exec('PRAGMA temp_store = MEMORY');
    }
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}
