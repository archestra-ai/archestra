import { once } from "node:events";
import { createServer } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { describe, expect, test } from "vitest";
import config from "@/config";
import { WebSocketService } from "@/websocket";

describe("websocket service shutdown", () => {
  test("ends a socket whose peer never closes, so the HTTP server can close", async () => {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const service = new WebSocketService();
    service.start(server);

    // A peer that completes the upgrade and then goes silent: it never answers
    // a close frame, so only the server can end the connection.
    const { port } = server.address() as AddressInfo;
    const peer = connect(port, "127.0.0.1");
    peer.on("error", () => {});
    peer.write(
      `GET ${config.websocket.path} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
    const [handshake] = await once(peer, "data");
    expect(String(handshake)).toMatch(/^HTTP\/1\.1 101 /);
    peer.pause();

    const startedAt = Date.now();
    service.stop();
    // What graceful shutdown does next; neither call reaches an upgraded socket.
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));

    // Without the service ending it, ws holds the socket for its 30s close timeout.
    expect(Date.now() - startedAt).toBeLessThan(5000);
    peer.destroy();
  }, 15_000);
});
