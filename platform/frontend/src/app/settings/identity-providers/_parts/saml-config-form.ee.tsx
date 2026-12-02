"use client";

import type { IdentityProviderFormValues } from "@archestra/shared";
import { useEffect, useRef } from "react";
import type { UseFormReturn } from "react-hook-form";
import {
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { Textarea } from "@/components/ui/textarea";
import { AllowedEmailDomainsField } from "./allowed-email-domains-field.ee";
import { followProviderIdInSamlCallbackUrl } from "./identity-provider-form.utils";
import { IdentityProviderSectionHeader } from "./identity-provider-section-header.ee";
import { RoleMappingForm } from "./role-mapping-form.ee";
import { SsoLoginEnabledField } from "./sso-login-enabled-field.ee";
import { TeamSyncConfigForm } from "./team-sync-config-form.ee";

interface SamlConfigFormProps {
  form: UseFormReturn<IdentityProviderFormValues>;
  identityProviderId?: string;
  activeSection?:
    | "general"
    | "service-provider-metadata"
    | "attribute-mapping"
    | "role-mapping"
    | "team-sync";
  /** Hide the Provider ID field (for predefined providers) */
  hideProviderId?: boolean;
}

export function SamlConfigForm({
  form,
  identityProviderId,
  activeSection,
  hideProviderId,
}: SamlConfigFormProps) {
  // The callback URL ends with the provider ID. It is the value the admin
  // copies into the identity provider, so it follows the ID as it is typed
  // instead of showing a literal "{providerId}".
  const providerId = form.watch("providerId") ?? "";
  const previousProviderId = useRef(providerId);
  useEffect(() => {
    const previous = previousProviderId.current;
    previousProviderId.current = providerId;
    if (previous === providerId) return;
    const callbackUrl = form.getValues("samlConfig.callbackUrl") ?? "";
    const next = followProviderIdInSamlCallbackUrl({
      callbackUrl,
      previousProviderId: previous,
      providerId,
    });
    if (next !== callbackUrl) {
      form.setValue("samlConfig.callbackUrl", next, { shouldDirty: true });
    }
  }, [providerId, form]);

  return (
    <div className="space-y-6">
      {(!activeSection || activeSection === "general") && (
        <div className="grid items-start gap-4 md:grid-cols-2">
          <div className="md:col-span-2">
            <IdentityProviderSectionHeader title="Provider details">
              Identify this provider and choose who can sign in.
            </IdentityProviderSectionHeader>
          </div>
          {!hideProviderId && (
            <FormField
              control={form.control}
              name="providerId"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Provider ID</FormLabel>
                  <FormDescription>
                    Unique identifier for this identity provider. Used in
                    callback URLs.
                  </FormDescription>
                  <FormControl>
                    <Input placeholder="my-company-idp" {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          )}

          <FormField
            control={form.control}
            name="issuer"
            render={({ field }) => (
              <FormItem
                className={hideProviderId ? "md:col-span-2" : undefined}
              >
                <FormLabel>Issuer</FormLabel>
                <FormDescription>
                  A URL that identifies your identity provider, usually its
                  sign-in address.
                </FormDescription>
                <FormControl>
                  <Input placeholder="https://idp.company.com" {...field} />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />

          <div className="md:col-span-2">
            <AllowedEmailDomainsField form={form} />
          </div>
          <div className="md:col-span-2">
            <SsoLoginEnabledField form={form} />
          </div>

          <Separator className="md:col-span-2" />

          <div className="md:col-span-2">
            <IdentityProviderSectionHeader title="SAML settings">
              Connect using your provider&apos;s SAML endpoints and certificate.
            </IdentityProviderSectionHeader>
          </div>

          <FormField
            control={form.control}
            name="samlConfig.issuer"
            render={({ field }) => (
              <FormItem>
                <FormLabel>SAML issuer / entity ID</FormLabel>
                <FormDescription>
                  The entity ID in your identity provider&apos;s SAML metadata.
                  Unlike the issuer above, it does not have to be a URL.
                </FormDescription>
                <FormControl>
                  <Input
                    placeholder="https://idp.company.com/saml/metadata"
                    {...field}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="samlConfig.entryPoint"
            render={({ field }) => (
              <FormItem>
                <FormLabel>SSO entry point URL</FormLabel>
                <FormDescription>URL users visit to sign in.</FormDescription>
                <FormControl>
                  <Input
                    placeholder="https://idp.company.com/saml/sso"
                    {...field}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="samlConfig.cert"
            render={({ field }) => (
              <FormItem className="md:col-span-2">
                <FormLabel>IdP certificate</FormLabel>
                <FormDescription>
                  The X.509 certificate from your identity provider for
                  signature verification.
                </FormDescription>
                <FormControl>
                  <Textarea
                    placeholder="-----BEGIN CERTIFICATE-----&#10;MIIDdDCCAlygAwIBAgIGAXOvL...&#10;-----END CERTIFICATE-----"
                    className="font-mono text-xs min-h-[150px]"
                    {...field}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="samlConfig.idpMetadata.metadata"
            render={({ field }) => (
              <FormItem className="md:col-span-2">
                <FormLabel>IdP metadata XML (recommended)</FormLabel>
                <FormDescription>
                  The full IdP metadata XML from your identity provider. This is
                  the recommended way to configure SAML and includes all
                  necessary endpoints and certificates.
                </FormDescription>
                <FormControl>
                  <Textarea
                    placeholder="<?xml version='1.0'?>&#10;<md:EntityDescriptor>...</md:EntityDescriptor>"
                    className="font-mono text-xs min-h-[150px]"
                    {...field}
                    onChange={(event) => {
                      field.onChange(event);
                      // The entry point may be marked only because neither
                      // box was filled; this box answers that.
                      if (form.getFieldState("samlConfig.entryPoint").invalid)
                        void form.trigger("samlConfig.entryPoint");
                    }}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="samlConfig.callbackUrl"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Callback URL (ACS URL)</FormLabel>
                <FormDescription>
                  The Assertion Consumer Service URL where SAML responses are
                  sent. It ends with the provider ID.
                </FormDescription>
                <FormControl>
                  <Input
                    placeholder="https://your-app.com/api/auth/sso/callback/provider-id"
                    {...field}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="samlConfig.audience"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Audience (optional)</FormLabel>
                <FormDescription>
                  Expected audience value in SAML assertions.
                </FormDescription>
                <FormControl>
                  <Input placeholder="https://your-app.com" {...field} />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </div>
      )}

      {!activeSection && <Separator />}

      {(!activeSection ||
        activeSection === "general" ||
        activeSection === "service-provider-metadata") && (
        <section className="space-y-4 border-t pt-4">
          <IdentityProviderSectionHeader title="Service provider metadata">
            Your application&apos;s SAML identity and metadata.
          </IdentityProviderSectionHeader>
          <div className="grid items-start gap-4 md:grid-cols-2">
            <FormField
              control={form.control}
              name="samlConfig.spMetadata.entityID"
              render={({ field }) => (
                <FormItem className="md:col-span-2">
                  <FormLabel>SP entity ID</FormLabel>
                  <FormDescription>
                    Your application's Entity ID for SAML.
                  </FormDescription>
                  <FormControl>
                    <Input placeholder="https://your-app.com" {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="samlConfig.spMetadata.metadata"
              render={({ field }) => (
                <FormItem className="md:col-span-2">
                  <FormLabel>SP metadata XML (optional)</FormLabel>
                  <FormDescription>
                    Your service provider metadata XML document.
                  </FormDescription>
                  <FormControl>
                    <Textarea
                      placeholder="<?xml version='1.0'?>&#10;<EntityDescriptor>...</EntityDescriptor>"
                      className="font-mono text-xs min-h-[100px]"
                      {...field}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          </div>
        </section>
      )}

      {!activeSection && <Separator />}

      {(!activeSection || activeSection === "attribute-mapping") && (
        <div className="space-y-4">
          <IdentityProviderSectionHeader title="Attribute mapping">
            Choose which provider attributes supply each user’s profile.
          </IdentityProviderSectionHeader>
          <div className="grid items-start gap-4 md:grid-cols-2">
            <FormField
              control={form.control}
              name="samlConfig.mapping.id"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>User ID attribute</FormLabel>
                  <FormDescription>
                    The SAML attribute that contains the unique user identifier.
                  </FormDescription>
                  <FormControl>
                    <Input
                      placeholder="urn:oid:0.9.2342.19200300.100.1.1"
                      {...field}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="samlConfig.mapping.email"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Email attribute</FormLabel>
                  <FormDescription>
                    The SAML attribute that contains the user's email address.
                  </FormDescription>
                  <FormControl>
                    <Input
                      placeholder="urn:oid:0.9.2342.19200300.100.1.3"
                      {...field}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="samlConfig.mapping.name"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Display name attribute</FormLabel>
                  <FormDescription>
                    The SAML attribute that contains the user's display name.
                  </FormDescription>
                  <FormControl>
                    <Input
                      placeholder="urn:oid:2.16.840.1.113730.3.1.241"
                      {...field}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="samlConfig.mapping.firstName"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>First name attribute (optional)</FormLabel>
                  <FormDescription>
                    The SAML attribute that contains the user's first name.
                  </FormDescription>
                  <FormControl>
                    <Input placeholder="urn:oid:2.5.4.42" {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="samlConfig.mapping.lastName"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Last name attribute (optional)</FormLabel>
                  <FormDescription>
                    The SAML attribute that contains the user's last name.
                  </FormDescription>
                  <FormControl>
                    <Input placeholder="urn:oid:2.5.4.4" {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          </div>
        </div>
      )}

      {(!activeSection || activeSection === "role-mapping") && (
        <RoleMappingForm
          form={form}
          identityProviderId={identityProviderId}
          embedded={!!activeSection}
        />
      )}

      {(!activeSection || activeSection === "team-sync") && (
        <TeamSyncConfigForm
          form={form}
          identityProviderId={identityProviderId}
          embedded={!!activeSection}
        />
      )}
    </div>
  );
}
