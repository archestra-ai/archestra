import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { McpElicitationDialog } from "./mcp-elicitation-dialog";

const mocks = vi.hoisted(() => ({ mutate: vi.fn() }));

vi.mock("@/lib/runtime-credentials.query", () => ({
  useSetRuntimeCredentialConnection: () => ({
    mutate: mocks.mutate,
    isPending: false,
  }),
}));

global.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
} as typeof ResizeObserver;
Element.prototype.scrollIntoView = vi.fn();

const request = {
  id: "00000000-0000-4000-8000-000000000001",
  conversationId: "00000000-0000-4000-8000-000000000002",
  toolName: "archestra__request_secret",
  message: "Charges run against your Stripe account.",
  mode: "form" as const,
  requestedSchema: { type: "object", properties: {} },
  kind: "secret_request" as const,
  secretKey: "stripe-api-key",
  secretName: "Stripe API key",
};

describe("SecretRequestDialog", () => {
  beforeEach(() => {
    mocks.mutate.mockReset();
  });

  it("stores the value as the user's own credential and answers with no content", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn().mockResolvedValue(true);
    mocks.mutate.mockImplementation((_input, options) => options?.onSuccess());
    render(
      <McpElicitationDialog
        request={request}
        isSubmitting={false}
        onRespond={onRespond}
      />,
    );

    const input = screen.getByLabelText("Value");
    expect(input).toHaveAttribute("type", "password");
    expect(input).toHaveAttribute("autocomplete", "new-password");
    expect(input).toHaveAttribute("data-1p-ignore");
    expect(input).toHaveAttribute("data-lpignore", "true");
    await user.type(input, "sk_live_secret");
    await user.click(screen.getByRole("button", { name: /save/i }));

    expect(mocks.mutate).toHaveBeenCalledWith(
      {
        key: "stripe-api-key",
        name: "Stripe API key",
        scope: "personal",
        value: "sk_live_secret",
      },
      expect.anything(),
    );
    expect(onRespond).toHaveBeenCalledWith({
      id: request.id,
      action: "accept",
    });
    expect(JSON.stringify(onRespond.mock.calls)).not.toContain(
      "sk_live_secret",
    );
  });

  it("does not answer when storing the value fails", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn().mockResolvedValue(true);
    render(
      <McpElicitationDialog
        request={request}
        isSubmitting={false}
        onRespond={onRespond}
      />,
    );

    await user.type(screen.getByLabelText("Value"), "sk_live_secret");
    await user.click(screen.getByRole("button", { name: /save/i }));

    expect(mocks.mutate).toHaveBeenCalled();
    expect(onRespond).not.toHaveBeenCalled();
  });

  it("asks for a value before storing, and cancels without one", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn().mockResolvedValue(true);
    render(
      <McpElicitationDialog
        request={request}
        isSubmitting={false}
        onRespond={onRespond}
      />,
    );

    await user.click(screen.getByRole("button", { name: /save/i }));
    expect(mocks.mutate).not.toHaveBeenCalled();
    expect(screen.getByText("Enter a value")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onRespond).toHaveBeenCalledWith({
      id: request.id,
      action: "cancel",
    });
  });
});
