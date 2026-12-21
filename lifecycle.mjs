import { SerialQueue } from './session.mjs';

// One fixed lease from startup; calls and health checks never extend it.
export class OnDemandLifecycle {
  constructor({ start, stop, ttlMs = 86400000, onError = () => {} }) {
    this.startAction = start;
    this.stopAction = stop;
    this.ttlMs = ttlMs;
    this.onError = onError;
    this.queue = new SerialQueue();
    this.expiresAt = null;
    this.timer = null;
  }
  status() {
    return { running: this.expiresAt !== null, expiresAt: this.expiresAt ? new Date(this.expiresAt).toISOString() : null, maxRuntimeHours: this.ttlMs / 3600000 };
  }
  async stopNow() {
    clearTimeout(this.timer);
    this.timer = null;
    this.expiresAt = null;
    await this.stopAction();
  }
  stop() { return this.queue.run(() => this.stopNow()); }
  run(fn) {
    return this.queue.run(async () => {
      if (this.expiresAt && Date.now() >= this.expiresAt) await this.stopNow();
      if (!this.expiresAt) {
        try { await this.startAction(); }
        catch (error) { await this.stopNow().catch(this.onError); throw error; }
        this.expiresAt = Date.now() + this.ttlMs;
        const lease = this.expiresAt;
        this.timer = setTimeout(() => {
          void this.queue.run(async () => {
            if (this.expiresAt === lease) await this.stopNow();
          }).catch(this.onError);
        }, this.ttlMs);
      }
      return fn();
    });
  }
  whileRunning(fn) {
    return this.queue.run(async () => {
      if (!this.expiresAt) return;
      if (Date.now() >= this.expiresAt) return this.stopNow();
      return fn();
    });
  }
}
