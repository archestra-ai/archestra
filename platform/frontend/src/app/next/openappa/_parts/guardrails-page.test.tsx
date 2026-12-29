import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useOpenAppaSetupState } from "@/app/openappa/_parts/use-openappa-setup-state";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { usePathname } from "@/lib/navigation";
import { GuardrailsPage } from "./guardrails-page";
import { OverviewActions } from "./overview-actions";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/app/openappa/_parts/use-openappa-setup-state");

let permitted: Record<string, boolean>;
let setup: Partial<ReturnType<typeof useOpenAppaSetupState>>;

beforeEach(() => {
  permitted = { guardrailsPolicy: true, organizationSettings: true };
  setup = { isFresh: false, mode: "enforce" };
  vi.mocked(usePathname).mockReturnValue("/next/openappa");
  vi.mocked(useHasPermissions).mockImplementation(
    (needed) =>
      ({
        data: Object.keys(needed).every((resource) => permitted[resource]),
      }) as ReturnType<typeof useHasPermissions>,
  );
  vi.mocked(useOpenAppaSetupState).mockImplementation(
    () => setup as ReturnType<typeof useOpenAppaSetupState>,
  );
});

describe("GuardrailsPage", () => {
  it("shows the four pages as tabs to a reader of the policy", () => {
    render(<GuardrailsPage tab="overview">body</GuardrailsPage>);
    const tabs = screen.getByRole("navigation", { name: "Guardrails pages" });
    for (const label of ["Overview", "Policy", "Batteries", "Validations"]) {
      expect(tabs).toHaveTextContent(label);
    }
    expect(screen.getByRole("link", { name: "Batteries" })).toHaveAttribute(
      "href",
      "/next/openappa/batteries",
    );
  });

  it("shows no tabs on the Overview until a policy is saved", () => {
    setup = { isFresh: true, mode: "off" };
    render(<GuardrailsPage tab="overview">body</GuardrailsPage>);
    expect(
      screen.queryByRole("navigation", { name: "Guardrails pages" }),
    ).not.toBeInTheDocument();
  });

  it("keeps the tabs while the setup state is loading", () => {
    setup = { isFresh: undefined };
    render(<GuardrailsPage tab="overview">body</GuardrailsPage>);
    expect(
      screen.getByRole("navigation", { name: "Guardrails pages" }),
    ).toBeInTheDocument();
  });

  it("shows no tabs to a reader of MCP servers' rules alone", () => {
    permitted.guardrailsPolicy = false;
    render(<GuardrailsPage tab="policy">body</GuardrailsPage>);
    expect(
      screen.queryByRole("navigation", { name: "Guardrails pages" }),
    ).not.toBeInTheDocument();
  });
});

describe("OverviewActions", () => {
  it.each([
    ["off", "Enforcement off"],
    ["observe", "Observe only"],
    ["enforce", "Enforcement on"],
  ] as const)("names the %s mode", (mode, label) => {
    setup = { isFresh: false, mode };
    render(<OverviewActions />);
    expect(screen.getByText(label)).toBeInTheDocument();
  });

  it("links to the Guardrails settings for those who manage them", () => {
    render(<OverviewActions />);
    expect(screen.getByRole("link", { name: "Settings" })).toHaveAttribute(
      "href",
      "/settings/guardrails",
    );
  });

  it("hides Settings from those who can't change them", () => {
    permitted.organizationSettings = false;
    render(<OverviewActions />);
    expect(
      screen.queryByRole("link", { name: "Settings" }),
    ).not.toBeInTheDocument();
  });
});
