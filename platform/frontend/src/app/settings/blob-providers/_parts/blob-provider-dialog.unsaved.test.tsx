import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BlobProviderDialog } from "./blob-provider-dialog";

// Escape and a click outside used to close the form at once and drop what
// had been typed into it.
describe("BlobProviderDialog — unsaved work", () => {
  const onOpenChange = vi.fn();

  beforeEach(() => {
    onOpenChange.mockClear();
    Element.prototype.scrollIntoView = vi.fn();
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <BlobProviderDialog
          open
          onOpenChange={onOpenChange}
          provider={null}
          onSaved={() => {}}
        />
      </QueryClientProvider>,
    );
  });

  const pressEscape = () =>
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });

  it("asks before Escape drops a typed name, and keeps it on Keep editing", async () => {
    const name = screen.getByLabelText("Name");
    await userEvent.type(name, "FinOps exports");

    pressEscape();
    expect(
      await screen.findByText("Discard unsaved changes?"),
    ).toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(name).toHaveValue("FinOps exports");
  });

  it("closes at once when the form is as it opened, also after typing and undoing it", async () => {
    const name = screen.getByLabelText("Name");
    await userEvent.type(name, "FinOps exports");
    await userEvent.clear(name);

    pressEscape();

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(screen.queryByText("Discard unsaved changes?")).toBeNull();
  });
});
