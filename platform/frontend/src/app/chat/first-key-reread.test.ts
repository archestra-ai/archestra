import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { awaitBootstrapSeed } from "@/lib/auth/auth.query";
import { organizationKeys } from "@/lib/organization.query";
import { rereadAfterFirstKey } from "./first-key-reread";

vi.mock("@/lib/auth/auth.query");

const organizationBeforeKey = { id: "org-1", defaultModelId: null };
const organizationAfterKey = { id: "org-1", defaultModelId: "openrouter-free" };

let readOrganization: Mock<() => Promise<unknown>>;
let readKeys: Mock<() => Promise<unknown>>;

async function clientWithCachedReads() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  // The page has both queries cached from before the key was added.
  await client.prefetchQuery({
    queryKey: organizationKeys.details(),
    queryFn: readOrganization,
  });
  await client.prefetchQuery({
    queryKey: ["available-llm-provider-api-keys", undefined, undefined],
    queryFn: readKeys,
  });
  readOrganization.mockClear();
  readKeys.mockClear();
  readOrganization.mockResolvedValue(organizationAfterKey);
  readKeys.mockResolvedValue([{ id: "key-1" }]);
  return client;
}

beforeEach(() => {
  vi.clearAllMocks();
  readOrganization = vi
    .fn<() => Promise<unknown>>()
    .mockResolvedValue(organizationBeforeKey);
  readKeys = vi.fn<() => Promise<unknown>>().mockResolvedValue([]);
});

describe("rereadAfterFirstKey", () => {
  it("reads the organization and the keys from the server again", async () => {
    const client = await clientWithCachedReads();

    await rereadAfterFirstKey(client);

    expect(readOrganization).toHaveBeenCalledOnce();
    expect(readKeys).toHaveBeenCalledOnce();
    expect(client.getQueryData(organizationKeys.details())).toEqual(
      organizationAfterKey,
    );
    expect(
      client.getQueryData([
        "available-llm-provider-api-keys",
        undefined,
        undefined,
      ]),
    ).toEqual([{ id: "key-1" }]);
  });

  it("reads the organization only after an in-flight bootstrap settles", async () => {
    const client = await clientWithCachedReads();
    let settleBootstrap: () => void = () => {};
    vi.mocked(awaitBootstrapSeed).mockReturnValueOnce(
      new Promise((resolve) => {
        settleBootstrap = () => resolve(null);
      }),
    );

    const reread = rereadAfterFirstKey(client);
    await Promise.resolve();
    await Promise.resolve();

    // While the bootstrap request is in flight, the organization query would
    // answer with the bootstrap copy from before the key.
    expect(readOrganization).not.toHaveBeenCalled();

    settleBootstrap();
    await reread;

    expect(readOrganization).toHaveBeenCalledOnce();
    expect(client.getQueryData(organizationKeys.details())).toEqual(
      organizationAfterKey,
    );
  });

  it("resolves and keeps the cached organization when the read fails", async () => {
    const client = await clientWithCachedReads();
    readOrganization.mockRejectedValue(new Error("network down"));

    await expect(rereadAfterFirstKey(client)).resolves.toBeUndefined();

    expect(client.getQueryData(organizationKeys.details())).toEqual(
      organizationBeforeKey,
    );
  });
});
