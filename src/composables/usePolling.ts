import type { Ref } from "vue";

export interface UsePollingOptions {
  tick: () => Promise<void>;
  hasActiveWork: () => boolean;
  hasFastPollWork?: () => boolean;
  sseConnected?: Ref<boolean>;
  fastIntervalMs?: number;
  idleIntervalMs?: number;
  sseFallbackIntervalMs?: number;
}

export function usePolling(options: UsePollingOptions) {
  const fastMs = options.fastIntervalMs ?? 1500;
  const idleMs = options.idleIntervalMs ?? 8000;
  const sseFallbackMs = options.sseFallbackIntervalMs ?? 30000;

  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let pollingActive = false;
  let pollDisposed = false;
  let listening = false;

  function nextInterval() {
    if (options.hasFastPollWork?.()) return fastMs;
    if (options.sseConnected?.value) return sseFallbackMs;
    return options.hasActiveWork() ? fastMs : idleMs;
  }

  function scheduleNextPoll() {
    clearTimeout(pollTimer);
    if (pollDisposed || document.hidden) return;
    pollTimer = setTimeout(() => {
      void runPollTick();
    }, nextInterval());
  }

  async function runPollTick() {
    if (pollDisposed || document.hidden || pollingActive) return;
    pollingActive = true;
    try {
      await options.tick();
    } finally {
      pollingActive = false;
      scheduleNextPoll();
    }
  }

  function wakePolling() {
    clearTimeout(pollTimer);
    if (pollDisposed || document.hidden) return;
    pollTimer = setTimeout(() => {
      void runPollTick();
    }, fastMs);
  }

  function handleVisibilityOrFocus() {
    if (document.hidden || pollDisposed) {
      clearTimeout(pollTimer);
      return;
    }
    clearTimeout(pollTimer);
    void runPollTick();
  }

  function start() {
    pollDisposed = false;
    if (!listening) {
      document.addEventListener("visibilitychange", handleVisibilityOrFocus);
      window.addEventListener("focus", handleVisibilityOrFocus);
      listening = true;
    }
    scheduleNextPoll();
  }

  function dispose() {
    pollDisposed = true;
    clearTimeout(pollTimer);
    if (listening) {
      document.removeEventListener("visibilitychange", handleVisibilityOrFocus);
      window.removeEventListener("focus", handleVisibilityOrFocus);
      listening = false;
    }
  }

  return {
    start,
    dispose,
    wakePolling,
    scheduleNextPoll,
  };
}
