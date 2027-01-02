import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useNavPermissionMap } from "@/app/_parts/use-settings-area-access";
import GuardrailsPlaceholderPage from "./page";

vi.mock("@/lib/navigation");
vi.mock("@/app/_parts/use-settings-area-access");
vi.mock("@/components/site-announcement-slot", () => ({
  SiteAnnouncementSlot: () => null,
}));

it.each([
  [{ "/openappa": true, "/openappa/policy": true }, "/openappa"],
  [{ "/openappa": false, "/openappa/policy": true }, "/openappa/policy"],
])("links to the built pages the reader may open: %j", (access, href) => {
  vi.mocked(useNavPermissionMap).mockReturnValue(access);
  render(<GuardrailsPlaceholderPage />);
  expect(screen.getByRole("link", { name: "All guardrails" })).toHaveAttribute(
    "href",
    href,
  );
});

it("has no link for a reader without access to them", () => {
  vi.mocked(useNavPermissionMap).mockReturnValue({});
  render(<GuardrailsPlaceholderPage />);
  expect(screen.getByText("Coming soon")).toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "All guardrails" })).toBeNull();
});
