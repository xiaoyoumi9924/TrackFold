import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createEventBus } from "../server/events.ts";

function openSse(url: string) {
  return new Promise<{
    res: http.IncomingMessage;
    chunks: string[];
    close: () => void;
  }>((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks: string[] = [];
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => chunks.push(chunk));
      resolve({ res, chunks, close: () => req.destroy() });
    });
    req.on("error", reject);
  });
}

async function waitFor(check: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("Timed out waiting for condition");
}

test("event bus streams events, coalesces per topic, enforces limit, and closes cleanly", async () => {
  const bus = createEventBus({ maxClients: 2, throttleMs: 40, heartbeatMs: 60_000 });
  const server = http.createServer((req, res) => {
    if (req.url === "/events") {
      bus.subscribe(req, res);
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}/events`;

  try {
    const client1 = await openSse(baseUrl);
    assert.equal(client1.res.statusCode, 200);
    assert.match(String(client1.res.headers["content-type"]), /text\/event-stream/);
    await waitFor(() => client1.chunks.join("").includes(": connected"));
    assert.equal(bus.clientCount(), 1);

    // Multiple rapid emits on the same topic coalesce into one event; distinct topics stay separate.
    bus.emit("jobs");
    bus.emit("jobs");
    bus.emit("jobs");
    bus.emit("queue");

    await waitFor(() => {
      const text = client1.chunks.join("");
      return text.includes("event: jobs\n") && text.includes("event: queue\n");
    });

    const payload = client1.chunks.join("");
    assert.equal(payload.match(/event: jobs\n/g)?.length, 1);
    assert.equal(payload.match(/event: queue\n/g)?.length, 1);

    const client2 = await openSse(baseUrl);
    await waitFor(() => client2.chunks.join("").includes(": connected"));
    assert.equal(bus.clientCount(), 2);

    // Third connection exceeds maxClients=2 and gets 503.
    const rejected = await fetch(baseUrl);
    assert.equal(rejected.status, 503);

    // Closing one client drops count cleanly.
    client1.close();
    await waitFor(() => bus.clientCount() === 1);

    // Closing the bus ends remaining open streams and resets count to 0.
    const client2Ended = new Promise<void>((resolve) => client2.res.once("end", () => resolve()));
    bus.close();
    await client2Ended;
    assert.equal(bus.clientCount(), 0);
  } finally {
    bus.close();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
