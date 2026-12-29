import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

export interface ReceivedDecisionRequest {
  path: string;
  headers: IncomingHttpHeaders;
  body: unknown;
}

/** What the fake answers; `hang` never answers, for deadlines and cancellation. */
export type FakeDecisionReply =
  | {
      kind: "json";
      status: number;
      body: unknown;
      headers?: Record<string, string>;
    }
  | { kind: "raw"; status: number; text: string }
  | { kind: "hang" };

/**
 * A decision endpoint on a loopback port that records what it is asked and
 * answers what `reply` returns.
 */
export async function startFakeDecisionServer(
  reply: (request: ReceivedDecisionRequest) => FakeDecisionReply,
) {
  const requests: ReceivedDecisionRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const request: ReceivedDecisionRequest = {
        path: req.url ?? "",
        headers: req.headers,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      };
      requests.push(request);
      const answer = reply(request);
      switch (answer.kind) {
        case "json":
          res.writeHead(answer.status, {
            "content-type": "application/json",
            ...answer.headers,
          });
          res.end(JSON.stringify(answer.body));
          return;
        case "raw":
          res.writeHead(answer.status, { "content-type": "application/json" });
          res.end(answer.text);
          return;
        case "hang":
          return;
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
