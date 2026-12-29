// One source refresh, on its own thread with its own database connection (started by jobs.js).
// A refresh parses big lists and writes hundreds of thousands of rows; on the main thread every
// wait on a slow disk froze streams too, as the main thread is the one passing their data on.
import { parentPort, workerData } from 'node:worker_threads';
import { openDb } from './db.js';
import { refreshSource } from './ingest.js';

const { dbFile, dataDir, hdhrApi, id, forceVod } = workerData;
const db = openDb(dbFile);
// 64 MB of its own cache while it runs (SQLite's default is 2): far fewer reads of the same pages.
db.exec('PRAGMA cache_size = -65536');
try {
  await refreshSource({
    db,
    dataDir,
    hdhrApi,
    log: (msg) => parentPort.postMessage({ log: msg }),
    bump: () => parentPort.postMessage({ bump: true }),
  }, id, { forceVod });
} finally {
  db.close();
  parentPort.postMessage({ done: true });
}
