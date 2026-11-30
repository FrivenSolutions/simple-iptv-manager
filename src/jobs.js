import { Worker } from 'node:worker_threads';
import { now } from './db.js';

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
    if (!s.enabled || s.refresh_minutes <= 0) return null;
    if (!s.last_refresh_at) return now();
    const wait = s.last_status === 'error' ? Math.min(s.refresh_minutes * 60, ERROR_RETRY_S) : s.refresh_minutes * 60;
    return s.last_refresh_at + wait;
  }

  tick() {
    const t = now();
    const rows = this.ctx.db.all('SELECT id, name, enabled, refresh_minutes, last_refresh_at, last_status FROM sources');
    const watching = this.watching();
    for (const s of rows) {
      const due = this.nextDue(s);
      if (due == null || due > t) continue;
      // A source never loaded yet doesn't wait.
      if (watching && s.last_refresh_at && t - due < HOLD_MAX_S) {
        if (!this.held.has(s.id)) {
          this.held.add(s.id);
          this.ctx.log(`Refresh of source "${s.name}" waits: ${watching} stream${watching === 1 ? '' : 's'} playing`);
        }
        continue;
      }
      this.held.delete(s.id);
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
