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
    this.receiptSequence = 0;
  }
  blocked(code) {
    return false;
  }
  hasPendingActivity(code, workerId) {
    return this.failed.has(code) || this.locks.has(code) || this.locks.has(`${code}:${workerId}`);
  }
  serialize(code, task, queueKey = code) {
    this.queueDepth += 1;
    const queuedAt = Date.now();
    const sample = { at: queuedAt, waitMs: 0 };
    this.queueSamples.push(sample);
    if (this.queueSamples.length > 2000) this.queueSamples.shift();
    this.locks.set(queueKey, (this.locks.get(queueKey) || 0) + 1);
    const previous = this.queues.get(queueKey) || Promise.resolve();
    const operation = previous.catch(() => {}).then(() => {
      const waitMs = Date.now() - queuedAt;
      sample.started = true;
      sample.waitMs = waitMs;
      return task();
    });
    const finished = operation.finally(() => {
      const count = (this.locks.get(queueKey) || 1) - 1;
      if (count) this.locks.set(queueKey, count);
      else this.locks.delete(queueKey);
      if (this.queues.get(queueKey) === finished) this.queues.delete(queueKey);
      this.queueDepth = Math.max(0, this.queueDepth - 1);
    });
    this.queues.set(queueKey, finished);
    return finished;
  }
  async drain(code) {
    const queues = [...this.queues].filter(([key]) => key === code || key.startsWith(`${code}:`)).map(([, promise]) => promise);
    await Promise.all(queues);
  }
  metrics() {
    const waits = this.queueSamples.filter(item => item.started).map(item => item.waitMs).sort((a, b) => a - b);
    const percentile = p => waits.length ? waits[Math.min(waits.length - 1, Math.ceil(p * waits.length) - 1)] : 0;
    return { queueDepth: this.queueDepth, activeQueues: this.queues.size,
      queueWaitMs: { p50: percentile(.50), p95: percentile(.95), p99: percentile(.99), samples: waits.length } };
  }
  flushKeys(keys) {
    for (const key of keys) {
      const receipt = this.receipts.get(key);
      if (!receipt) continue;
      this.receipts.delete(key);
      try { receipt.afterCommit(); } catch (error) { console.error("[HISTORY_RECEIPT]", error.code || "RECEIPT_FAILED"); }
    }
  }
  async commit(code, key, afterCommit) {
    const receiptKey = JSON.stringify([code,key,++this.receiptSequence]);
    const receipt = { code, afterCommit, failed: false };
    this.receipts.set(receiptKey, receipt);
    try {
      const sessions = this.getSessions();
      if (!sessions.has(code)) throw new Error("La sesión ya no está disponible para confirmar el estado.");
      await this.persistence.save(sessions, [code]);
      this.flushKeys([receiptKey]);
      if (![...this.receipts.values()].some(item => item.code === code && item.failed)) this.failed.delete(code);
    } catch (error) {
      receipt.failed = true;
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
      // Only receipts registered before this snapshot are covered by it.
      const pendingReceiptKeys = [...this.receipts]
        .filter(([, receipt]) => receipt.failed && pendingCodes.has(receipt.code))
        .map(([key]) => key);
      // A transient failure in one user's session must not rebuild and enqueue
      // every large session snapshot on the 10s recovery timer.
      await this.persistence.save(this.getSessions(), pendingCodes.size ? [...pendingCodes] : null);
      for (const code of [...this.failed]) {
        this.failed.delete(code);
      }
      this.flushKeys(pendingReceiptKeys);
    } catch (error) {
      console.warn("[HISTORY_GATE] retryPending failed, will retry next tick:", error?.message || error);
    } finally { this.retrying = false; }
  }
}
