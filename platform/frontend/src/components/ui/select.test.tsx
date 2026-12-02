import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

describe("Select", () => {
  it("keeps a controlled value that loads after mount inside a form", async () => {
    const onValueChange = vi.fn();
    render(<SavedValueForm onValueChange={onValueChange} />);

    await waitFor(() =>
      expect(screen.getByRole("combobox")).toHaveTextContent(
        "Okta (https://okta.example)",
      ),
    );
    expect(onValueChange).not.toHaveBeenCalled();
  });

  describe("an option chosen with the keyboard", () => {
    beforeEach(() => {
      Element.prototype.scrollIntoView = vi.fn();
      Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
      Element.prototype.setPointerCapture = vi.fn();
      Element.prototype.releasePointerCapture = vi.fn();
    });

    // A choice may open a confirmation, which takes focus while the key is
    // still down. The rest of the key press then landed on the confirmation's
    // first button and clicked it: the question closed itself.
    it.each(["Enter", " "])(
      "keeps open the confirmation the choice opens (key %j)",
      async (key) => {
        const user = userEvent.setup();
        const onCancel = vi.fn();
        render(<ChoiceThatAsksFirst onCancel={onCancel} />);

        screen.getByRole("combobox").focus();
        await user.keyboard("{Enter}");
        await screen.findByRole("listbox");
        await user.keyboard("{ArrowDown}");
        expect(screen.getByRole("option", { name: "Looser" })).toHaveFocus();
        await user.keyboard(key === " " ? " " : "{Enter}");

        const question = screen.getByRole("dialog", { name: "Loosen it?" });
        expect(
          within(question).getByRole("button", { name: "Cancel" }),
        ).toHaveFocus();
        expect(onCancel).not.toHaveBeenCalled();
      },
    );
  });
});

// A select whose looser choice is asked first: the dialog opens during the
// key press that picked the option and puts focus on its Cancel button.
function ChoiceThatAsksFirst({ onCancel }: { onCancel: () => void }) {
  const [asking, setAsking] = useState(false);
  return (
    <>
      <Select value="strict" onValueChange={() => setAsking(true)}>
        <SelectTrigger>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="strict">Strict</SelectItem>
          <SelectItem value="looser">Looser</SelectItem>
        </SelectContent>
      </Select>
      <Dialog open={asking} onOpenChange={setAsking}>
        <DialogContent showCloseButton={false}>
          <DialogTitle>Loosen it?</DialogTitle>
          <Button
            variant="outline"
            onClick={() => {
              onCancel();
              setAsking(false);
            }}
          >
            Cancel
          </Button>
        </DialogContent>
      </Dialog>
    </>
  );
}

// A form whose saved value arrives in an effect after the first render, the
// way edit forms seed their fields from a fetched record.
function SavedValueForm({
  onValueChange,
}: {
  onValueChange: (value: string) => void;
}) {
  const [value, setValue] = useState<string | undefined>(undefined);
  useEffect(() => {
    setValue("idp-1");
  }, []);
  return (
    <form>
      <Select
        value={value ?? "none"}
        onValueChange={(next) => {
          onValueChange(next);
          setValue(next);
        }}
      >
        <SelectTrigger>
          <SelectValue placeholder="No Identity Provider selected" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="none">No Identity Provider</SelectItem>
          <SelectItem value="idp-1">Okta (https://okta.example)</SelectItem>
        </SelectContent>
      </Select>
    </form>
  );
}
