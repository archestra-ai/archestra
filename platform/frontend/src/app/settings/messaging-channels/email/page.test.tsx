import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  useDeleteIncomingEmailSubscription,
  useIncomingEmailStatus,
  useRenewIncomingEmailSubscription,
  useSetupIncomingEmailWebhook,
} from "@/lib/chatops/incoming-email.query";
import { useConfig, usePublicBaseUrl } from "@/lib/config/config.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import EmailPage from "./page";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/hooks/use-app-name");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/chatops/incoming-email.query");
vi.mock("../_parts/use-trigger-statuses", () => ({
  useTriggerStatuses: () => ({ email: false }),
}));

function setMailbox(enabled: boolean) {
  vi.mocked(useConfig).mockReturnValue({
    data: {
      features: {
        incomingEmail: enabled
          ? { enabled: true, displayName: "Microsoft Outlook" }
          : { enabled: false },
      },
    },
    isLoading: false,
  } as unknown as ReturnType<typeof useConfig>);
}

function renderPage() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <EmailPage />
    </QueryClientProvider>,
  );
}

describe("EmailPage, no subscription yet", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useAppName).mockReturnValue("Archestra");
    vi.mocked(usePublicBaseUrl).mockReturnValue("https://archestra.example");
    vi.mocked(useIncomingEmailStatus).mockReturnValue({
      data: { isActive: false, subscription: null },
      isLoading: false,
    } as unknown as ReturnType<typeof useIncomingEmailStatus>);
    const idle = { isPending: false, mutate: vi.fn(), mutateAsync: vi.fn() };
    vi.mocked(useRenewIncomingEmailSubscription).mockReturnValue(
      idle as unknown as ReturnType<typeof useRenewIncomingEmailSubscription>,
    );
    vi.mocked(useDeleteIncomingEmailSubscription).mockReturnValue(
      idle as unknown as ReturnType<typeof useDeleteIncomingEmailSubscription>,
    );
    vi.mocked(useSetupIncomingEmailWebhook).mockReturnValue(
      idle as unknown as ReturnType<typeof useSetupIncomingEmailWebhook>,
    );
  });

  // The card used to say "Open the setup wizard" with no way to open one.
  it("points at the mailbox step while there is nothing to open", () => {
    setMailbox(false);
    renderPage();

    expect(
      screen.getByText(/Configure the incoming mailbox first/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/setup wizard/i)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Set up Email" }),
    ).not.toBeInTheDocument();
  });

  it("names the button that opens the wizard once the mailbox is configured", () => {
    setMailbox(true);
    renderPage();

    expect(
      screen.getByRole("button", { name: "Set up Email" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Select Set up Email to add the public webhook URL/),
    ).toBeInTheDocument();
  });
});
