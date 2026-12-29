import { EventEmitter } from "node:events";
import type * as k8s from "@kubernetes/client-node";
import { describe, expect, test } from "vitest";
import { createK8sExecSession } from "./k8s-exec-session";

describe("createK8sExecSession", () => {
  test("sends a resize on SPDY channel 4 while the socket is open", () => {
    const socket = new FakeSocket();
    const session = createK8sExecSession({
      k8sWs: socket,
      podName: "pod",
      getStatus: () => undefined,
    });

    session.resize({ cols: 120, rows: 40 });
    session.close();
    session.resize({ cols: 1, rows: 1 });

    expect(socket.sent).toHaveLength(1);
    expect(socket.sent[0][0]).toBe(4);
    expect(JSON.parse(socket.sent[0].subarray(1).toString())).toEqual({
      Width: 120,
      Height: 40,
    });
  });

  test.each<[string, k8s.V1Status | undefined, unknown]>([
    ["no status", undefined, undefined],
    [
      "a clean exit",
      { status: "Success" },
      { failed: false, message: undefined },
    ],
    [
      "a failure with only a reason",
      { status: "Failure", reason: "NonZeroExitCode" },
      { failed: true, message: "NonZeroExitCode" },
    ],
  ])("reports %s when the socket closes", (_case, status, expected) => {
    const socket = new FakeSocket();
    const session = createK8sExecSession({
      k8sWs: socket,
      podName: "pod",
      // The status arrives after the session is created.
      getStatus: () => status,
    });
    const ended: unknown[] = [];
    session.onClose((value) => ended.push(value));

    socket.emit("close");

    expect(ended).toEqual([expected]);
  });
});

class FakeSocket extends EventEmitter {
  readyState = 1;
  sent: Buffer[] = [];
  send(data: Buffer) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
}
