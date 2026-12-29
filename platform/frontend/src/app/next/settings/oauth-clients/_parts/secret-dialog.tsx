"use client";

import { Button } from "@/components/kit/button";
import { CodeBlock } from "@/components/kit/copy-button";
import { Dialog } from "@/components/kit/dialog";
import { Label } from "@/components/kit/field";

/** A client's credentials as they are made: the only time the secret shows. */
export type ShownSecret = {
  clientId: string;
  clientSecret: string;
  grantType: "client_credentials" | "authorization_code";
  scopes: string[];
};

/**
 * The client ID and its new secret, shown once, with the endpoints an
 * application needs to sign in with them.
 */
export function SecretDialog({
  title,
  secret,
  onClose,
}: {
  title: string;
  secret: ShownSecret;
  onClose: () => void;
}) {
  const forUsers = secret.grantType === "authorization_code";
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={title}
      size="lg"
      description="Copy the secret now. It won't be shown again after you close this."
      footer={
        <Button type="button" variant="primary" onClick={onClose}>
          Done
        </Button>
      }
    >
      <div className="grid gap-4">
        <div className="grid gap-2">
          <Label>Client ID</Label>
          <CodeBlock code={secret.clientId} label="client ID" />
        </div>
        <div className="grid gap-2">
          <Label>Client secret</Label>
          <CodeBlock code={secret.clientSecret} label="client secret" />
        </div>
        {forUsers && (
          <div className="grid gap-2">
            <Label>Authorization endpoint</Label>
            <CodeBlock
              code={oauthEndpoint("authorize")}
              label="authorization endpoint"
            />
            <p className="text-xs text-muted-foreground">
              {`Use the authorization code flow with PKCE and the ${secret.scopes.join(" ")} scope.`}
            </p>
          </div>
        )}
        <div className="grid gap-2">
          <Label>Token endpoint</Label>
          <CodeBlock code={oauthEndpoint("token")} label="token endpoint" />
        </div>
      </div>
    </Dialog>
  );
}

/** The app's OAuth endpoint, as a full URL. */
export function oauthEndpoint(kind: "authorize" | "token") {
  return new URL(`/api/auth/oauth2/${kind}`, window.location.origin).toString();
}
