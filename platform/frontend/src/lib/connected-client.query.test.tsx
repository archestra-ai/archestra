import { archestraApiSdk } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  connectedClientKeys,
  useConnectedClients,
  useConnectedClientsLastSeen,
} from "./connected-client.query";
import { markShellSeeded } from "./shell-deferral";

const SEEN = "2026-01-02T00:00:00.000Z";
const NONE = { appSignedIn: false, clients: [] };

let client: QueryClient;
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);

function answer(clients: { clientId: string; lastSeenAt: string | null }[]) {
  return vi
    .spyOn(archestraApiSdk, "getConnectedClients")
    .mockResolvedValue({ data: { appSignedIn: true, clients } } as never);
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => vi.restoreAllMocks());

describe("useConnectedClients", () => {
  it("asks for the agents without when they were last active", async () => {
    const read = answer([]);

    const { result } = renderHook(() => useConnectedClients(), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(read).toHaveBeenCalledExactlyOnceWith({
      query: { lastSeen: "omit" },
    });
  });

  it("uses what came with the document, and does not ask again", async () => {
    const read = answer([]);
    client.setQueryData(connectedClientKeys.mine(), NONE);
    markShellSeeded(client);

    const { result } = renderHook(() => useConnectedClients(), { wrapper });

    expect(result.current.data).toEqual(NONE);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(read).not.toHaveBeenCalled();
  });
});

describe("useConnectedClientsLastSeen", () => {
  it("asks nothing for a reader with no agents", () => {
    const read = answer([]);

    renderHook(() => useConnectedClientsLastSeen([]), { wrapper });

    expect(read).not.toHaveBeenCalled();
  });

  it("reads a new agent, and keeps the others' times meanwhile", async () => {
    const read = answer([{ clientId: "codex", lastSeenAt: SEEN }]);
    const { result, rerender } = renderHook(
      ({ ids }) => useConnectedClientsLastSeen(ids),
      { wrapper, initialProps: { ids: ["codex"] } },
    );
    await waitFor(() => expect(result.current.data).toEqual({ codex: SEEN }));

    read.mockResolvedValue({
      data: {
        appSignedIn: true,
        clients: [
          { clientId: "cursor", lastSeenAt: null },
          { clientId: "codex", lastSeenAt: SEEN },
        ],
      },
    } as never);
    rerender({ ids: ["cursor", "codex"] });

    expect(result.current.data).toEqual({ codex: SEEN });
    await waitFor(() =>
      expect(result.current.data).toEqual({ codex: SEEN, cursor: null }),
    );
    expect(read).toHaveBeenCalledTimes(2);
  });
});
