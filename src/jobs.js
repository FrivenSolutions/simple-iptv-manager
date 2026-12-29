import { Worker } from 'node:worker_threads';
import { now } from './db.js';
import { nextDaily, nextRefresh } from './schedule.js';
import { guideCategories, guideMissing } from './ingest.js';

const ERROR_RETRY_S = 30 * 60;
// "Wait while streams are playing": the longest a due refresh waits, so a player left on all
// day doesn't let the guide run out.
const HOLD_MAX_S = 12 * 3600;
const WORKER = new URL('./refreshworker.js', import.meta.url);

/** Serial refresh queue plus the schedule that feeds it; one source at a time keeps memory flat. */
export class Jobs {
  constructor(ctx) {
    this.ctx = ctx;
    this.queue = [];
    this.state = new Map();
    this.running = false;
    this.timer = null;
    this.waiters = [];
    this.forceVod = new Set();
    this.held = new Set();
    this.guideSeen = null; // data version at the last look, and the last one checked
    this.guideChecked = null;
    this.guideTried = new Map(); // source id -> the categories last refreshed for
  }

  /** forceVod: also reload movies and series now (manual refreshes and setting changes). */
  enqueue(id, { forceVod = false } = {}) {
    id = Number(id);
    if (forceVod) this.forceVod.add(id);
    if (this.state.has(id)) return false;
    this.state.set(id, 'queued');
    this.queue.push(id);
    this.pump();
    return true;
  }

  status(id) {
    return this.state.get(Number(id)) || null;
  }

  async pump() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length) {
        const id = this.queue.shift();
        this.state.set(id, 'running');
        try {
          const forceVod = this.forceVod.delete(id);
          await this.runWorker(id, forceVod);
        } finally {
          this.state.delete(id);
        }
        // A refresh can start or clear a problem (failing source, empty guide).
        await this.ctx.alerts?.evaluate();
      }
    } finally {
      this.running = false;
      for (const w of this.waiters.splice(0)) w();
    }
  }

  /** One refresh on its own thread (see refreshworker.js); resolves when it has finished. */
  runWorker(id, forceVod) {
    const { ctx } = this;
    return new Promise((resolve) => {
      const w = new Worker(WORKER, { workerData: { dbFile: ctx.dbFile, dataDir: ctx.dataDir, hdhrApi: ctx.hdhrApi, id, forceVod } });
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      w.on('message', (m) => {
        if (m.log) ctx.log(m.log);
        if (m.bump) ctx.bump();
        if (m.done) finish();
      });
      w.on('error', (e) => ctx.log(`Refresh of source ${id} crashed: ${e.stack || e}`));
      w.on('exit', finish);
    });
  }

  /** Streams playing through this server now, when refreshes are set to wait for them (else 0). */
  watching() {
    if (this.ctx.db.getSetting('refresh_hold') !== '1') return 0;
    return (this.ctx.viewers?.list() || []).filter((v) => v.mode === 'proxy').length;
  }

  /** Resolves once the queue is empty (used by tests and graceful shutdown). */
  idle() {
    if (!this.running && !this.queue.length) return Promise.resolve();
    return new Promise((r) => this.waiters.push(r));
  }

  nextDue(s) {
    const daily = s.refresh_at && { at: s.refresh_at, tz: s.refresh_tz };
    if (!s.enabled || (s.refresh_minutes <= 0 && !daily)) return null;
    if (!s.last_refresh_at) return now();
    if (daily) {
      const due = nextRefresh(s.last_refresh_at, s.refresh_minutes, daily);
      return s.last_status === 'error' ? Math.min(due, s.last_refresh_at + ERROR_RETRY_S) : due;
    }
    const wait = s.last_status === 'error' ? Math.min(s.refresh_minutes * 60, ERROR_RETRY_S) : s.refresh_minutes * 60;
    return s.last_refresh_at + wait;
  }

  tick() {
    const t = now();
    const rows = this.ctx.db.all('SELECT id, name, enabled, refresh_minutes, refresh_at, refresh_tz, last_refresh_at, last_status FROM sources');
    const watching = this.watching();
    for (const s of rows) {
      const due = this.nextDue(s);
      if (due == null || due > t) continue;
      // A source never loaded yet doesn't wait, nor does the refresh set for a time of day.
      const daily = s.refresh_at && s.last_refresh_at && nextDaily(s.last_refresh_at, { at: s.refresh_at, tz: s.refresh_tz }) <= t;
      if (watching && s.last_refresh_at && !daily && t - due < HOLD_MAX_S) {
        if (!this.held.has(s.id)) {
          this.held.add(s.id);
          this.ctx.log(`Refresh of source "${s.name}" waits: ${watching} stream${watching === 1 ? '' : 's'} playing`);
        }
        continue;
      }
      this.held.delete(s.id);
      this.enqueue(s.id);
    }
    this.checkGuides(watching);
  }

  /**
   * Sources that store only the guide their outputs use: refresh one when an output now includes
   * channels left out of it. Waits until nothing has changed for a tick, so picking several
   * categories makes one refresh, and tries once per selection.
   */
  checkGuides(watching = this.watching()) {
    const { db, version } = this.ctx;
    if (version === this.guideChecked) return;
    if (version !== this.guideSeen) {
      this.guideSeen = version;
      return;
    }
    if (watching) return;
    this.guideChecked = version;
    for (const s of db.all('SELECT id, name FROM sources WHERE enabled = 1 AND epg_used_only = 1 AND epg_gen > 0')) {
      const cats = guideCategories(db, s.id);
      const key = cats ? [...cats].sort((a, b) => a - b).join() : 'all';
      if (this.guideTried.get(s.id) === key || !guideMissing(db, s.id, cats)) continue;
      this.guideTried.set(s.id, key);
      this.ctx.log(`Source "${s.name}": outputs include channels without a stored guide; refreshing to fetch it`);
      this.enqueue(s.id);
    }
  }

  start() {
    this.tick();
    this.timer = setInterval(() => this.tick(), 60_000);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
  }
}
