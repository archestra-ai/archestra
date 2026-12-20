import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BlobProvider } from "@/lib/blob-provider.query";
import { DeleteBlobProviderDialog } from "./delete-blob-provider-dialog";

const mutate = vi.fn();
vi.mock("@/lib/blob-provider.query", () => ({
  useDeleteBlobProvider: () => ({ mutate, isPending: false }),
}));

function provider(
  id: string,
  usedBy: Partial<BlobProvider["usedBy"]> = {},
): BlobProvider {
  return {
    id,
    name: `Bucket ${id}`,
    usedBy: {
      costExports: [],
      logArchive: false,
      archivedLogs: { interactions: 0, mcpToolCalls: 0 },
      fileStorage: false,
      storedFiles: 0,
      ...usedBy,
    },
  } as unknown as BlobProvider;
}

beforeEach(() => vi.clearAllMocks());

describe("DeleteBlobProviderDialog", () => {
  it("refuses while uploaded files are stored in it", () => {
    const target = provider("a", { storedFiles: 3 });
    render(
      <DeleteBlobProviderDialog
        target={target}
        providers={[target]}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText(/can't be deleted/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Delete/ })).toBeNull();
  });

  it("deletes an unused provider after a plain confirm", async () => {
    const target = provider("a");
    const user = userEvent.setup();
    render(
      <DeleteBlobProviderDialog
        target={target}
        providers={[target]}
        onClose={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Delete" }));
    expect(mutate).toHaveBeenCalledWith({ id: "a" }, expect.anything());
  });

  it("asks where its writers move before deleting", async () => {
    const target = provider("a", { costExports: ["Daily"], logArchive: true });
    const user = userEvent.setup();
    render(
      <DeleteBlobProviderDialog
        target={target}
        providers={[target, provider("b")]}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText("Cost export Daily")).toBeVisible();
    expect(
      screen.getByText("The log archive (new archived logs)"),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Move and delete" }));
    expect(mutate).not.toHaveBeenCalled();
  });

  it("can't move writers when there is no other provider", () => {
    const target = provider("a", { fileStorage: true });
    render(
      <DeleteBlobProviderDialog
        target={target}
        providers={[target]}
        onClose={vi.fn()}
      />,
    );

    expect(
      screen.getByText(/There is no other blob provider to move them to/),
    ).toBeVisible();
  });
});
