export function installProbe() {
  const events = [];
  window.__benchmarkEvents = events;
  const emit = (event, details = {}) => events.push({ event, atMs: performance.now(), ...details });
  const NativeWorker = window.Worker;
  window.Worker = class extends NativeWorker {
    constructor(...args) {
      super(...args);
      if (!String(args[0]).startsWith('blob:')) return;
      this.addEventListener('message', ({ data }) => {
        if (data?.type === 'ready') emit('workerReady');
        if (data?.type === 'result') emit('workerResult', { id: data.id });
        if (data?.type === 'error') emit('workerError', { message: data.message });
      });
      this.addEventListener('error', event => emit('workerError', { message: event.message }));
    }
    postMessage(data, ...args) {
      if (data?.type === 'load' && data.model) emit('workerLoad', { model: data.model });
      if (data?.type === 'run' && data.audio) emit('workerRun', { id: data.id, samples: data.audio.length });
      return super.postMessage(data, ...args);
    }
  };
  document.addEventListener('click', event => {
    if (!event.target.closest?.('[data-start]')) return;
    events.length = 0;
    emit('click');
  }, true);
  document.addEventListener('DOMContentLoaded', () => {
    const status = document.querySelector('[data-status]');
    const error = document.querySelector('[data-error]');
    if (!status || !error) return;
    const observer = new MutationObserver(() => {
      const text = status.textContent;
      if (text && text !== events.findLast(event => event.event === 'status')?.text) {
        emit('status', { text });
      }
      if (error.textContent && !error.hidden && error.textContent !== events.findLast(event => event.event === 'error')?.text) {
        emit('error', { text: error.textContent });
      }
    });
    observer.observe(status, { childList: true, subtree: true });
    observer.observe(error, { attributes: true, childList: true, subtree: true });
  }, { once: true });
}

function normalizedWords(text) {
  return text.toLowerCase().normalize('NFKC').replace(/[’']/g, '').match(/[\p{L}\p{N}]+/gu) ?? [];
}

export function transcriptSanity(rows, referenceText) {
  const text = rows.map(row => row.text).join(' ');
  const reference = normalizedWords(referenceText);
  const hypothesis = normalizedWords(text);
  let previous = Uint32Array.from({ length: hypothesis.length + 1 }, (_, i) => i);
  let next = new Uint32Array(previous.length);
  for (let i = 1; i <= reference.length; i++) {
    next[0] = i;
    for (let j = 1; j <= hypothesis.length; j++) {
      next[j] = Math.min(previous[j] + 1, next[j - 1] + 1, previous[j - 1] + Number(reference[i - 1] !== hypothesis[j - 1]));
    }
    [previous, next] = [next, previous];
  }
  const edits = previous[hypothesis.length];
  return {
    words: hypothesis.length, referenceWords: reference.length, wordEdits: edits,
    wordErrorRate: edits / reference.length, cueCount: rows.length, snippet: text.slice(0, 240),
    sampleCues: [...rows.slice(0, 2), ...rows.slice(Math.max(2, rows.length - 1))],
    timestampsNondecreasing: rows.every((row, index) => index === 0 || row.start >= rows[index - 1].start)
  };
}
