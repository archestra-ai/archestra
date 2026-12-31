"use client";

import { CheckIcon, KeyRoundIcon } from "lucide-react";
import { useId, useState } from "react";
import { StandardFormDialog } from "@/components/standard-dialog";
import { Button } from "@/components/ui/button";
import { FieldDescription } from "@/components/ui/field-description";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useSetRuntimeCredentialConnection } from "@/lib/runtime-credentials.query";
import type {
  ChatMcpElicitationRequest,
  ElicitationResponse,
} from "./mcp-elicitation-fields";

/**
 * Masked input for a `request_secret` call. The value goes straight to the
 * user's own credential through the credentials API; the answer sent back to
 * the waiting tool carries no content, so the value never reaches the model.
 */
export function SecretRequestDialog({
  request,
  isSubmitting,
  onRespond,
}: {
  request: ChatMcpElicitationRequest;
  isSubmitting: boolean;
  onRespond: (response: ElicitationResponse) => Promise<boolean>;
}) {
  const inputId = useId();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const storeSecret = useSetRuntimeCredentialConnection({ silent: true });
  const key = request.secretKey;
  const name = request.secretName ?? request.header ?? key ?? "Secret";
  const busy = isSubmitting || storeSecret.isPending;

  const cancel = () => onRespond({ id: request.id, action: "cancel" });

  const submit = () => {
    if (!key) return;
    if (!value) {
      setError("Enter a value");
      return;
    }
    storeSecret.mutate(
      { key, name, scope: "personal", value },
      {
        onSuccess: () => {
          setValue("");
          void onRespond({ id: request.id, action: "accept" });
        },
      },
    );
  };

  return (
    <StandardFormDialog
      open={true}
      onOpenChange={(open) => {
        if (!open && !busy) void cancel();
      }}
      title={name}
      description={request.message}
      size="small"
      preventCloseOnInteractOutside
      onSubmit={submit}
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => void cancel()}
          >
            Cancel
          </Button>
          <Button type="submit" disabled={busy || !key}>
            <CheckIcon />
            Save
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2">
        <Label htmlFor={inputId} className="flex items-center gap-2">
          <KeyRoundIcon className="size-4" />
          <span>Value</span>
        </Label>
        <Input
          id={inputId}
          type="password"
          // A password manager must neither fill a saved login password into
          // this field nor save the secret as one: Chrome honours
          // "new-password" for that, the others their own ignore attributes.
          autoComplete="new-password"
          data-1p-ignore
          data-lpignore="true"
          data-bwignore
          data-form-type="other"
          spellCheck={false}
          autoFocus
          value={value}
          disabled={busy}
          aria-invalid={Boolean(error)}
          onChange={(event) => {
            setValue(event.target.value);
            setError(null);
          }}
        />
        {error ? <p className="text-xs text-destructive">{error}</p> : null}
        <FieldDescription>
          Saved as your credential “{key}”. It is not added to the chat.
        </FieldDescription>
      </div>
    </StandardFormDialog>
  );
}
