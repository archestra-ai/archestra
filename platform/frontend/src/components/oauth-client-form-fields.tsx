"use client";

import { parseRedirectUriLines } from "@archestra/shared";
import { FieldDescription } from "@/components/ui/field-description";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

// Form fields shared between the create wizard and the per-type edit dialogs.

export function parseRedirectUris(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

export function RedirectUrisField({
  value,
  onChange,
  storedUris,
  error,
}: {
  value: string;
  onChange: (value: string) => void;
  /** The URIs the client already has: only a new or changed line is checked. */
  storedUris?: readonly string[];
  /**
   * Why a save was refused, shown under the field. The lines the field
   * refuses itself come first: they are the more specific reason.
   */
  error?: string;
}) {
  const { problems } = parseRedirectUriLines(value, { unchecked: storedUris });
  const errorId = "oauth-client-redirect-uris-error";
  const invalid = problems.length > 0 || !!error;
  return (
    <div className="space-y-2">
      <Label htmlFor="oauth-client-redirect-uris">Redirect URIs</Label>
      <FieldDescription>
        Enter the callback URL supplied by the application you are connecting.
        After sign-in, users return to that application. This server cannot
        infer its hostname or callback path. The URL must match the{" "}
        <code>redirect_uri</code> sent by the application. One per line.
      </FieldDescription>
      <Textarea
        id="oauth-client-redirect-uris"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={
          "https://your-app.example.com/oauth/callback\nhttp://localhost:8080/oauth/callback"
        }
        rows={3}
        aria-invalid={invalid ? true : undefined}
        aria-describedby={invalid ? errorId : undefined}
      />
      {problems.length > 0 ? (
        <ul id={errorId} className="space-y-1 text-xs text-destructive">
          {problems.map(({ line, message }) => (
            <li key={line}>
              Line {line}: {message}
            </li>
          ))}
        </ul>
      ) : (
        error && (
          <p id={errorId} className="text-xs text-destructive">
            {error}
          </p>
        )
      )}
    </div>
  );
}
