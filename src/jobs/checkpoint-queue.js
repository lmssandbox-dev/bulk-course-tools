'use strict';

// Joins the checkpoints of parallel workers into one save. Every caller waits until its own change
// is stored. After a failed save nothing more is accepted: the job must be loaded again.
function createCheckpointQueue(persist, { delayMs = 10 } = {}) {
  const states = new WeakMap();
  return function checkpoint(job, dirty) {
    let state = states.get(job);
    if (!state) states.set(job, state = { pending: [], running: false });
    if (state.failure) return Promise.reject(state.failure);
    const result = new Promise((resolve, reject) => state.pending.push({ dirty, resolve, reject }));
    if (!state.running) { state.running = true; schedule(); }
    return result;

    function schedule() { setTimeout(() => void flush(), delayMs); }
    async function flush() {
      const batch = state.pending.splice(0);
      let merged;
      if (batch.every(item => item.dirty)) { // one full save makes the whole batch a full save
        merged = {};
        for (const { dirty } of batch) for (const [list, positions] of Object.entries(dirty)) merged[list] = [...new Set([...(merged[list] ?? []), ...positions])];
      }
      try {
        await persist(job, merged);
        for (const item of batch) item.resolve();
      } catch (error) {
        state.failure = error;
        for (const item of [...batch, ...state.pending.splice(0)]) item.reject(error);
      }
      if (state.pending.length && !state.failure) schedule(); else state.running = false;
    }
  };
}

module.exports = { createCheckpointQueue };
