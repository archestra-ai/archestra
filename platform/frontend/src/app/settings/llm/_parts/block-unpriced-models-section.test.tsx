import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

let mockOrganization: Record<string, unknown> | null = null;
const mockUpdateSecurityMutateAsync = vi.fn();

vi.mock("@/lib/organization.query");
vi.mock("@/lib/auth/auth.query");

import {
  useHasPermissions,
  useMissingPermissions,
} from "@/lib/auth/auth.query";
import {
  useOrganization,
  useUpdateSecuritySettings,
} from "@/lib/organization.query";
import { BlockUnpricedModelsSection } from "./block-unpriced-models-section";

beforeEach(() => {
  vi.clearAllMocks();
  mockUpdateSecurityMutateAsync.mockResolvedValue({});
  mockOrganization = { blockUnpricedModels: false };
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as ReturnType<typeof useHasPermissions>);
  vi.mocked(useMissingPermissions).mockReturnValue(
    [] as unknown as ReturnType<typeof useMissingPermissions>,
  );
  vi.mocked(useOrganization).mockImplementation(
    () =>
      ({
        data: mockOrganization,
        isPending: false,
      }) as ReturnType<typeof useOrganization>,
  );
  vi.mocked(useUpdateSecuritySettings).mockReturnValue({
    mutateAsync: mockUpdateSecurityMutateAsync,
    isPending: false,
  } as unknown as ReturnType<typeof useUpdateSecuritySettings>);
});

describe("BlockUnpricedModelsSection", () => {
  it("is off by default and saves it on", async () => {
    mockOrganization = {};
    render(<BlockUnpricedModelsSection />);
    const toggle = screen.getByRole("switch", {
      name: "Block unpriced models",
    });
    expect(toggle).not.toBeChecked();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(screen.getByRole("link", { name: "Models" })).toHaveAttribute(
      "href",
      "/llm/models",
    );

    await userEvent.click(toggle);
    expect(toggle).toBeChecked();
    await userEvent.click(await screen.findByRole("button", { name: "Save" }));
    expect(mockUpdateSecurityMutateAsync).toHaveBeenCalledWith({
      blockUnpricedModels: true,
    });
  });

  it("shows the stored setting and discards an unsaved change", async () => {
    mockOrganization = { blockUnpricedModels: true };
    render(<BlockUnpricedModelsSection />);
    const toggle = screen.getByRole("switch", {
      name: "Block unpriced models",
    });
    expect(toggle).toBeChecked();

    await userEvent.click(toggle);
    await userEvent.click(
      await screen.findByRole("button", { name: "Cancel" }),
    );
    expect(toggle).toBeChecked();
    expect(mockUpdateSecurityMutateAsync).not.toHaveBeenCalled();
  });
});
