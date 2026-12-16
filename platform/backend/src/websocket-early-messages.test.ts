import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, test, vi } from "vitest";
import { WebSocket } from "ws";
import config from "@/config";
import { WebSocketService } from "@/websocket";

describe("websocket messages sent before authentication completes", () => {
  test("are handled once it does, in the order they were sent", async () => {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const service = new WebSocketService();
    const internals = service as unknown as {
      authenticateConnection: () => Promise<unknown>;
      handleMessage: (message: { type: string }) => Promise<void>;
    };
    let authenticate: (context: unknown) => void = () => {};
    vi.spyOn(internals, "authenticateConnection").mockReturnValue(
      new Promise((resolve) => {
        authenticate = resolve;
      }),
    );
    const handled: unknown[] = [];
    vi.spyOn(internals, "handleMessage").mockImplementation(async (message) => {
      handled.push(message);
    });
    service.start(server);
    const { port } = server.address() as AddressInfo;
    const client = new WebSocket(
      `ws://127.0.0.1:${port}${config.websocket.path}`,
    );
    try {
      // What the browser does: send the subscriptions it queued as soon as
      // the socket opens, while the session is still being checked.
      await once(client, "open");
      const runId = "00000000-0000-4000-8000-000000000001";
      const first = { type: "subscribe_agent_run_logs", payload: { runId } };
      const second = { type: "unsubscribe_agent_run_logs", payload: { runId } };
      client.send(JSON.stringify(first));
      client.send(JSON.stringify(second));
      // Both reach the server while authentication is pending.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(handled).toEqual([]);

      authenticate({
        userId: "user",
        organizationId: "org",
        userIsMcpServerAdmin: false,
      });
      await vi.waitFor(() => expect(handled).toEqual([first, second]));
    } finally {
      client.terminate();
      service.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);
});
