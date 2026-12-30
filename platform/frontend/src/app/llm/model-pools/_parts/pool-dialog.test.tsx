import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { createPool } = vi.hoisted(() => ({ createPool: vi.fn() }));

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/organization.query");
vi.mock("@/components/image", () => ({
  default: ({
    alt,
    ...props
  }: React.ImgHTMLAttributes<HTMLImageElement> & { alt: string }) => (
    <img alt={alt} {...props} />
  ),
}));
vi.mock("@/lib/model-pools.query", () => ({
  useModelPools: vi.fn(),
  useCreateModelPool: () => ({ mutate: createPool, isPending: false }),
  useUpdateModelPool: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock("@/lib/llm-provider-api-keys.query", () => ({
  useLlmProviderApiKeys: () => ({
    data: [{ id: "key", name: "Z.ai", provider: "zhipuai", userId: null }],
  }),
}));
vi.mock("@/lib/llm-models.query", () => ({
  useModelsWithApiKeys: () => ({ data: [] }),
}));
vi.mock("@/components/virtual-key-connection-base-url", () => ({
  useConnectionBaseUrl: () => "http://localhost:9000/v1",
}));

import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { type ModelPool, useModelPools } from "@/lib/model-pools.query";
import {
  useAppearanceSettings,
  useOrganization,
} from "@/lib/organization.query";
import { PoolDialog } from "./pool-dialog";

const NOW = Date.now();

/**
 * A bench that is still running when the assertion reads it. Taken from the
 * clock at the call, not at module load: under a loaded CI runner the tests
 * late in this file start well after `NOW`, and a short bench measured from
 * it has already expired.
 */
function benchedUntilLater(): string {
  return new Date(Date.now() + 10 * 60_000).toISOString();
}

function pool(benchedUntil: string | null): ModelPool {
  return {
    id: "pool",
    organizationId: "org",
    name: "glm-5",
    routingStrategy: "weighted" as const,
    streamTimeoutSeconds: null,
    timeoutSeconds: null,
    cooldownSeconds: null,
    retrySettings: null,
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    virtualApiKeyIds: [],
    members: ["glm-5", "glm-5-air"].map((modelId) => ({
      id: modelId,
      poolId: "pool",
      providerApiKeyId: "key",
      providerApiKeyName: "Z.ai",
      provider: "zhipuai",
      modelId,
      priority: 1,
      weight: 1,
      enabled: true,
      retrySettings: null,
      createdAt: new Date(NOW).toISOString(),
      benchedUntil: modelId === "glm-5" ? benchedUntil : null,
      benchReason:
        modelId === "glm-5" && benchedUntil ? "rate_limited (429)" : null,
      notListed: false,
    })),
  } as ModelPool;
}

describe("PoolDialog", () => {
  beforeEach(() => {
    createPool.mockReset();
    vi.mocked(useSession).mockReturnValue({ data: null } as ReturnType<
      typeof useSession
    >);
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
    vi.mocked(useOrganization).mockReturnValue({
      data: null,
    } as unknown as ReturnType<typeof useOrganization>);
    vi.mocked(useAppearanceSettings).mockReturnValue({
      data: null,
    } as unknown as ReturnType<typeof useAppearanceSettings>);
  });

  it("creates a pool with timeouts, rate-limit retries and member overrides", async () => {
    const user = userEvent.setup();
    vi.mocked(useModelPools).mockReturnValue({
      data: [],
    } as unknown as ReturnType<typeof useModelPools>);
    const onOpenChange = vi.fn();
    render(<PoolDialog pool={null} onOpenChange={onOpenChange} />);
    await user.click(screen.getByRole("combobox", { name: "Model name" }));
    await user.type(
      screen.getByPlaceholderText("Search or type a model name"),
      "glm-5{Enter}",
    );
    await user.click(screen.getByRole("button", { name: "Provider key" }));
    await user.click(screen.getByRole("option", { name: /Z\.ai/ }));
    const failover = screen.getByRole("button", { name: "Failover" });
    const submit = screen.getByRole("button", { name: "Create pool" });
    expect(
      screen.queryByRole("button", { name: "Connect" }),
    ).not.toBeInTheDocument();
    expect(submit).toBeEnabled();
    await user.click(failover);

    await user.type(screen.getByLabelText("Stream timeout"), "45");
    const overrideRow = screen
      .getByLabelText("Retries", { selector: "#member-0-retry-numRetries" })
      .closest("li");
    if (!overrideRow)
      throw new Error("Retry override is outside its member row");
    await user.click(
      within(overrideRow).getByRole("button", {
        name: "Retries by error type",
      }),
    );
    await user.type(
      screen.getByLabelText("Rate limits (429)", {
        selector: "#member-0-retry-rateLimitError",
      }),
      "4",
    );
    await user.click(screen.getByRole("button", { name: "Pool" }));
    expect(
      screen.getByRole("combobox", { name: "Model name" }),
    ).toHaveTextContent("glm-5");
    // A rejected request does not call the success handler. The form stays
    // open with its values so the user can correct the problem and retry.
    await user.click(submit);
    expect(onOpenChange).not.toHaveBeenCalled();
    await user.click(failover);
    expect(screen.getByLabelText("Stream timeout")).toHaveValue("45");

    createPool.mockImplementationOnce((_input, { onSuccess }) => {
      onSuccess(pool(null));
    });
    await user.click(submit);
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
    expect(createPool).toHaveBeenLastCalledWith(
      expect.objectContaining({
        name: "glm-5",
        streamTimeoutSeconds: 45,
        members: [
          expect.objectContaining({
            providerApiKeyId: "key",
            modelId: "glm-5",
            retrySettings: { retryPolicy: { rateLimitError: 4 } },
          }),
        ],
      }),
      expect.objectContaining({ onSuccess: expect.any(Function) }),
    );
  });

  it("opens a new pool with its first member row ready to fill in", () => {
    vi.mocked(useModelPools).mockReturnValue({
      data: [],
    } as unknown as ReturnType<typeof useModelPools>);
    render(<PoolDialog pool={null} onOpenChange={() => {}} />);
    expect(screen.getByRole("button", { name: /^Pool/ })).toHaveTextContent(
      "1 member",
    );
    expect(
      screen.getByRole("button", { name: "Provider key" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create pool" })).toBeDisabled();
  });

  it("shows the retry defaults and keeps Save off for out-of-range values", async () => {
    const user = userEvent.setup();
    const saved = pool(null);
    vi.mocked(useModelPools).mockReturnValue({
      data: [saved],
    } as unknown as ReturnType<typeof useModelPools>);
    render(<PoolDialog pool={saved} onOpenChange={() => {}} />);
    await user.click(screen.getByRole("button", { name: /Failover/ }));
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    const providerRows = screen
      .getAllByRole("listitem")
      .filter((row) => within(row).queryByText("Z.ai", { exact: true }));
    expect(providerRows).toHaveLength(2);
    for (const row of providerRows) {
      expect(within(row).getByRole("img", { name: "Zhipu AI" })).toBeVisible();
    }
    const retries = screen.getByLabelText("Retries", {
      selector: "#pool-retry-numRetries",
    });
    expect(retries).toHaveValue("");
    expect(retries).toHaveAttribute("placeholder", "2");
    await user.type(retries, "11");
    expect(retries).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
    await user.clear(retries);
    await user.type(retries, "-0");
    // Only digits are kept, so a count can't go negative.
    expect(retries).toHaveValue("0");
    expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled();

    const initial = screen.getByLabelText("Initial delay", {
      selector: "#pool-retry-initialDelayMs",
    });
    const maximum = screen.getByLabelText("Maximum delay", {
      selector: "#pool-retry-maxDelayMs",
    });
    await user.type(initial, "2000");
    await user.type(maximum, "1000");
    expect(maximum).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
  });

  it("drops a member's retry override with the member", async () => {
    const user = userEvent.setup();
    const saved = pool(null);
    vi.mocked(useModelPools).mockReturnValue({
      data: [saved],
    } as unknown as ReturnType<typeof useModelPools>);
    render(<PoolDialog pool={saved} onOpenChange={() => {}} />);
    await user.click(screen.getByRole("button", { name: /Failover/ }));
    await user.type(
      screen.getByLabelText("Retries", {
        selector: "#member-0-retry-numRetries",
      }),
      "4",
    );

    await user.click(screen.getByRole("button", { name: /^Pool/ }));
    await user.click(
      screen.getAllByRole("button", { name: "Remove member" })[0],
    );

    await user.click(screen.getByRole("button", { name: /Failover/ }));
    expect(
      screen.getByLabelText("Retries", {
        selector: "#member-0-retry-numRetries",
      }),
    ).toHaveValue("");
    expect(
      document.getElementById("member-1-retry-numRetries"),
    ).not.toBeInTheDocument();
  });

  it("keeps edits in progress when the list refetches with new status", async () => {
    const user = userEvent.setup();
    const saved = pool(null);
    vi.mocked(useModelPools).mockReturnValue({
      data: [saved],
    } as unknown as ReturnType<typeof useModelPools>);
    const { rerender } = render(
      <PoolDialog pool={saved} onOpenChange={() => {}} />,
    );

    const weight = screen.getAllByRole("spinbutton", { name: /Weight/ })[0];
    await user.clear(weight);
    await user.type(weight, "5");

    // The 5 s refetch brings a new pool object: the member is now benched.
    const refetched = pool(benchedUntilLater());
    vi.mocked(useModelPools).mockReturnValue({
      data: [refetched],
    } as unknown as ReturnType<typeof useModelPools>);
    rerender(<PoolDialog pool={refetched} onOpenChange={() => {}} />);

    expect(
      screen.getAllByRole("spinbutton", { name: /Weight/ })[0],
    ).toHaveValue(5);
    expect(screen.getByText(/Cooling down · \d+ s/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled();
  });

  it("notes a member whose key does not list its model, and still saves", async () => {
    const user = userEvent.setup();
    const saved = pool(null);
    saved.members[1].notListed = true;
    vi.mocked(useModelPools).mockReturnValue({
      data: [saved],
    } as unknown as ReturnType<typeof useModelPools>);
    render(<PoolDialog pool={saved} onOpenChange={() => {}} />);

    const notes = screen.getAllByText(
      "Not in this key's model list. Requests to it will fail if the provider does not serve it.",
    );
    expect(notes).toHaveLength(1);
    const rows = screen.getAllByRole("listitem");
    expect(rows.find((row) => row.contains(notes[0]))).toHaveTextContent(
      "glm-5-air",
    );

    const weight = screen.getAllByRole("spinbutton", { name: /Weight/ })[0];
    await user.clear(weight);
    await user.type(weight, "5");
    expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled();
  });

  it("retains another owner's connection without offering it for new members", async () => {
    const user = userEvent.setup();
    const saved = pool(null);
    saved.members = [
      {
        ...saved.members[0],
        providerApiKeyId: "foreign-key",
        providerApiKeyName: "Owner's Copilot",
        provider: "github-copilot",
        modelId: "gpt-4.1",
      },
    ];
    vi.mocked(useModelPools).mockReturnValue({
      data: [saved],
    } as unknown as ReturnType<typeof useModelPools>);
    render(<PoolDialog pool={saved} onOpenChange={() => {}} />);
    expect(screen.getByRole("textbox", { name: "Provider key" })).toHaveValue(
      "Owner's Copilot",
    );
    expect(
      screen.getByRole("textbox", { name: "Provider key" }),
    ).toHaveAttribute("readonly");

    await user.click(screen.getByRole("button", { name: /Failover/ }));
    const row = screen.getByText("Owner's Copilot").closest("li");
    if (!row) throw new Error("Provider label is outside its member row");
    expect(
      within(row).getByRole("img", { name: "GitHub Copilot" }),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: /^Pool/ }));
    await user.type(screen.getByLabelText("Stream timeout"), "60");
    expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled();
    await user.click(
      screen.getByRole("button", { name: "Add member to order 1" }),
    );
    expect(
      screen.getAllByRole("textbox", { name: "Provider key" }),
    ).toHaveLength(1);
    expect(
      screen.getByRole("button", { name: "Provider key" }),
    ).toHaveTextContent("Z.ai");
  });

  it("keeps Save off while a weight is out of range", async () => {
    const user = userEvent.setup();
    const saved = pool(null);
    vi.mocked(useModelPools).mockReturnValue({
      data: [saved],
    } as unknown as ReturnType<typeof useModelPools>);
    render(<PoolDialog pool={saved} onOpenChange={() => {}} />);
    const input = screen.getAllByRole("spinbutton", { name: /Weight/ })[0];
    await user.clear(input);
    await user.type(input, "1001");
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
  });

  it("takes a pool's timeouts in whole seconds, within the API's limits", async () => {
    const user = userEvent.setup();
    const saved = pool(null);
    vi.mocked(useModelPools).mockReturnValue({
      data: [saved],
    } as unknown as ReturnType<typeof useModelPools>);
    render(<PoolDialog pool={saved} onOpenChange={() => {}} />);
    const input = screen.getByLabelText("Stream timeout");
    await user.type(input, "1.5");
    expect(input).toHaveValue("15");
    expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled();
    await user.type(input, "000");
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
  });

  it("opens a big pool with the orders after the first folded", async () => {
    const user = userEvent.setup();
    const saved = pool(null);
    const big = {
      ...saved,
      members: ["a", "b", "c", "d", "e"].map((modelId, index) => ({
        ...saved.members[0],
        id: modelId,
        modelId,
        priority: index < 2 ? 1 : 2,
        benchedUntil: modelId === "e" ? benchedUntilLater() : null,
      })),
    } as ModelPool;
    vi.mocked(useModelPools).mockReturnValue({
      data: [big],
    } as unknown as ReturnType<typeof useModelPools>);
    render(<PoolDialog pool={big} onOpenChange={() => {}} />);
    const fold = screen.getByRole("button", { name: "Expand order 2" });
    expect(fold).toHaveAttribute("aria-expanded", "false");
    // Its rows are hidden, so the header says a member is cooling down.
    expect(screen.getByText("1 cooling down")).toBeInTheDocument();
    expect(screen.getAllByRole("spinbutton", { name: /Weight/ })).toHaveLength(
      2,
    );
    await user.click(screen.getByRole("button", { name: "Expand all" }));
    expect(screen.getAllByRole("spinbutton", { name: /Weight/ })).toHaveLength(
      5,
    );

    // An order holding a value that keeps Save off won't fold away.
    const lastWeight = screen.getAllByRole("spinbutton", { name: /Weight/ })[4];
    await user.clear(lastWeight);
    await user.click(screen.getByRole("button", { name: "Collapse all" }));
    expect(screen.getAllByRole("spinbutton", { name: /Weight/ })).toHaveLength(
      3,
    );
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
    // Fixed, it stays open until folded again.
    await user.type(lastWeight, "2");
    expect(screen.getAllByRole("spinbutton", { name: /Weight/ })).toHaveLength(
      3,
    );
  });
});
