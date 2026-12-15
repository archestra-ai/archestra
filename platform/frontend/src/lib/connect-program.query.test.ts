import { archestraApiSdk } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useConfig } from "@/lib/config/config.query";
import { useConnectManifest } from "@/lib/connect-program.query";
import { useOrganization } from "@/lib/organization.query";

vi.mock("@archestra/shared/api-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@archestra/shared/api-sdk")>()),
  getArchestraCliConnectManifest: vi.fn(),
}));
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/organization.query");

const sdk = vi.mocked(archestraApiSdk);
const manifest = { apps: [{ id: "claude-code" }] };

function configWith(connectAppEnabled: boolean | undefined) {
  vi.mocked(useConfig).mockReturnValue(
    (connectAppEnabled === undefined
      ? { data: undefined, isPending: true }
      : {
          data: { features: { connectAppEnabled } },
          isPending: false,
        }) as unknown as ReturnType<typeof useConfig>,
  );
}

function organizationWith(connectionAppEnabled: boolean | undefined) {
  vi.mocked(useOrganization).mockReturnValue(
    (connectionAppEnabled === undefined
      ? { data: undefined, isPending: true }
      : {
          data: { connectionAppEnabled },
          isPending: false,
        }) as unknown as ReturnType<typeof useOrganization>,
  );
}

function render() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children);
  return renderHook(() => useConnectManifest({ platform: "linux" }), {
    wrapper,
  });
}

describe("useConnectManifest", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sdk.getArchestraCliConnectManifest.mockResolvedValue({
      data: manifest,
      error: undefined,
    } as never);
  });

  it("offers no app, and asks for no manifest, while the beta flag is off", () => {
    configWith(false);
    organizationWith(true);
    const { result } = render();
    expect(result.current).toEqual({ data: null, isPending: false });
    expect(sdk.getArchestraCliConnectManifest).not.toHaveBeenCalled();
  });

  it("offers no app where the organization turned it off", () => {
    configWith(true);
    organizationWith(false);
    const { result } = render();
    expect(result.current).toEqual({ data: null, isPending: false });
    expect(sdk.getArchestraCliConnectManifest).not.toHaveBeenCalled();
  });

  it("waits for the config and the organization before it decides", () => {
    configWith(undefined);
    organizationWith(true);
    expect(render().result.current.isPending).toBe(true);

    configWith(true);
    organizationWith(undefined);
    expect(render().result.current.isPending).toBe(true);
    expect(sdk.getArchestraCliConnectManifest).not.toHaveBeenCalled();
  });

  it("reads the manifest where the flag and the organization offer the app", async () => {
    configWith(true);
    organizationWith(true);
    const { result } = render();
    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(result.current.data).toEqual(manifest);
    expect(sdk.getArchestraCliConnectManifest).toHaveBeenCalledWith({
      query: { platform: "linux" },
    });
  });
});
