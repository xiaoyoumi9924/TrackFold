import { ref } from "vue";

export interface UseEventStreamOptions {
  onJobs: () => void;
  onQueue: () => void;
  onVideos: () => void;
  onAccounts: () => void;
  url?: string;
}

export function useEventStream(options: UseEventStreamOptions) {
  const connected = ref(false);
  let source: EventSource | null = null;

  function disconnect() {
    if (source) {
      source.close();
      source = null;
    }
    connected.value = false;
  }

  function connect() {
    if (source || typeof EventSource === "undefined") return;
    const stream = new EventSource(options.url || "/api/events");
    stream.onopen = () => {
      connected.value = true;
    };
    stream.onerror = () => {
      connected.value = false;
    };
    stream.addEventListener("jobs", () => options.onJobs());
    stream.addEventListener("queue", () => options.onQueue());
    stream.addEventListener("videos", () => options.onVideos());
    stream.addEventListener("accounts", () => options.onAccounts());
    source = stream;
  }

  return {
    connected,
    connect,
    disconnect,
  };
}
