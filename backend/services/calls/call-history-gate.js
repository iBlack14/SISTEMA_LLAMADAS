/** Serializes phone events and only releases receipts after durable persistence. */
export class CallHistoryGate {
  constructor(persistence, getSessions) {
    this.persistence = persistence;
    this.getSessions = getSessions;
    this.queues = new Map();
    this.locks = new Map();
    this.failed = new Set();
    this.receipts = new Map();
    this.retrying = false;
    this.queueSamples = [];
    this.queueDepth = 0;
  }
  blocked(code) {
    return false;
  }
  serialize(code, task) {
    this.queueDepth += 1;
    const queuedAt = Date.now();
    const sample = { at: queuedAt, waitMs: 0 };
    this.queueSamples.push(sample);
    if (this.queueSamples.length > 2000) this.queueSamples.shift();
    this.locks.set(code, (this.locks.get(code) || 0) + 1);
    const previous = this.queues.get(code) || Promise.resolve();
    const operation = previous.catch(() => {}).then(() => {
      const waitMs = Date.now() - queuedAt;
      sample.waitMs = waitMs;
      return task();
    });
    const finished = operation.finally(() => {
      const count = (this.locks.get(code) || 1) - 1;
      if (count) this.locks.set(code, count);
      else this.locks.delete(code);
      if (this.queues.get(code) === finished) this.queues.delete(code);
      this.queueDepth = Math.max(0, this.queueDepth - 1);
    });
    this.queues.set(code, finished);
    return finished;
  }
  metrics() {
    const waits = this.queueSamples.map(item => item.waitMs).sort((a, b) => a - b);
    const percentile = p => waits.length ? waits[Math.min(waits.length - 1, Math.ceil(p * waits.length) - 1)] : 0;
    return { queueDepth: this.queueDepth, activeSessions: this.queues.size,
      queueWaitMs: { p50: percentile(.50), p95: percentile(.95), p99: percentile(.99), samples: waits.length } };
  }
  flush(code) {
    for (const [key, receipt] of this.receipts) {
      if (receipt.code !== code) continue;
      this.receipts.delete(key);
      try { receipt.afterCommit(); } catch (error) { console.error("[HISTORY_RECEIPT]", error.code || "RECEIPT_FAILED"); }
    }
  }
  async commit(code, key, afterCommit) {
    this.receipts.set(JSON.stringify([code,key]), { code, afterCommit });
    try {
      const sessions = this.getSessions();
      if (!sessions.has(code)) throw new Error("La sesión ya no está disponible para confirmar el estado.");
      await this.persistence.save(sessions, [code]);
      this.failed.delete(code);
      this.flush(code);
    } catch (error) {
      this.failed.add(code);
      throw error;
    }
  }
  async retryPending() {
    if (this.retrying || (!this.failed.size && this.persistence.status().mode !== "pending")) return;
    this.retrying = true;
    try {
      const pendingCodes = new Set([
        ...this.failed,
        ...(this.persistence.getPendingSessionCodes?.() || [])
      ]);
      // A transient failure in one user's session must not rebuild and enqueue
      // every large session snapshot on the 10s recovery timer.
      await this.persistence.save(this.getSessions(), pendingCodes.size ? [...pendingCodes] : null);
      for (const code of [...this.failed]) {
        this.failed.delete(code);
        this.flush(code);
      }
    } catch (error) {
      console.warn("[HISTORY_GATE] retryPending failed, will retry next tick:", error?.message || error);
    } finally { this.retrying = false; }
  }
}
