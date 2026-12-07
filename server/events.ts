import type { IncomingMessage, ServerResponse } from "node:http";

export type EventTopic = "jobs" | "queue" | "videos" | "accounts" | "separation";

export interface EventBusOptions {
  maxClients?: number;
  throttleMs?: number;
  heartbeatMs?: number;
}

export function createEventBus(options: EventBusOptions = {}) {
  const maxClients = options.maxClients ?? 16;
  const throttleMs = options.throttleMs ?? 120;
  const heartbeatMs = options.heartbeatMs ?? 25_000;

  const clients = new Set<ServerResponse>();
  const pendingTimers = new Map<EventTopic, ReturnType<typeof setTimeout>>();
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let closed = false;

  function removeClient(res: ServerResponse) {
    clients.delete(res);
    if (clients.size === 0 && heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  }

  function writeChunk(res: ServerResponse, chunk: string) {
    if (res.writableEnded || res.destroyed) {
      removeClient(res);
      return;
    }
    try {
      res.write(chunk);
    } catch {
      removeClient(res);
    }
  }

  function ensureHeartbeat() {
    if (heartbeatTimer || heartbeatMs <= 0 || closed) return;
    heartbeatTimer = setInterval(() => {
      for (const client of [...clients]) {
        writeChunk(client, ": keepalive\n\n");
      }
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  }

  function broadcast(topic: EventTopic) {
    if (closed || clients.size === 0) return;
    const payload = `event: ${topic}\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`;
    for (const client of [...clients]) {
      writeChunk(client, payload);
    }
  }

  function subscribe(req: IncomingMessage, res: ServerResponse) {
    if (closed || clients.size >= maxClients) {
      res.statusCode = 503;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ error: "事件连接数已达上限。" }));
      return;
    }

    res.statusCode = 200;
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    clients.add(res);
    ensureHeartbeat();
    writeChunk(res, ": connected\n\n");

    const cleanup = () => removeClient(res);
    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
  }

  function emit(topic: EventTopic) {
    if (closed || clients.size === 0) return;
    if (throttleMs <= 0) {
      broadcast(topic);
      return;
    }
    if (pendingTimers.has(topic)) return;
    const timer = setTimeout(() => {
      pendingTimers.delete(topic);
      broadcast(topic);
    }, throttleMs);
    timer.unref?.();
    pendingTimers.set(topic, timer);
  }

  function clientCount() {
    return clients.size;
  }

  function close() {
    if (closed) return;
    closed = true;
    for (const timer of pendingTimers.values()) clearTimeout(timer);
    pendingTimers.clear();
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
    for (const client of [...clients]) {
      try {
        if (!client.writableEnded && !client.destroyed) client.end();
      } catch {
        // Ignore stream errors during teardown.
      }
    }
    clients.clear();
  }

  return {
    subscribe,
    emit,
    clientCount,
    close,
  };
}

export type EventBus = ReturnType<typeof createEventBus>;
