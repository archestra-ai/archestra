"use client";

import { X } from "lucide-react";
import type { UseFormReturn } from "react-hook-form";
import { SettingsBlock } from "@/components/settings/settings-block";
import { FormField, FormItem, FormMessage } from "@/components/ui/form";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useIsGlobalAdmin } from "@/lib/organization.query";
import {
  type AuthSettingsFormValues,
  parseIacManagedLabel,
} from "./auth-settings-form";

/**
 * The label that marks objects as managed as code, typed as `key:value` and
 * saved with the page's other auth settings. Clearing it unlocks everything,
 * so only an administrator may change it here.
 */
export function IacManagedLabelSection({
  form,
}: {
  form: UseFormReturn<AuthSettingsFormValues>;
}) {
  const { isGlobalAdmin } = useIsGlobalAdmin();

  return (
    <SettingsBlock
      id="iac-lock"
      title="Lock Objects Managed as Code"
      description="Objects with this label are read-only in the app, though anyone can still use them. Only a service account, such as the one Terraform or Crossplane uses, can change them."
      control={
        <FormField
          control={form.control}
          name="iacManagedLabel"
          rules={{
            validate: (text) => {
              const parsed = parseIacManagedLabel(text);
              return parsed && "error" in parsed ? parsed.error : true;
            },
          }}
          render={({ field }) => {
            const input = (
              <InputGroup data-disabled={!isGlobalAdmin || undefined}>
                <InputGroupInput
                  {...field}
                  aria-label="IaC-managed label"
                  placeholder="managed-by:terraform"
                  disabled={!isGlobalAdmin}
                />
                {field.value && isGlobalAdmin && (
                  <InputGroupAddon align="inline-end">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <InputGroupButton
                          size="icon-xs"
                          aria-label="Turn off the lock"
                          onClick={() =>
                            form.setValue("iacManagedLabel", "", {
                              shouldDirty: true,
                              shouldValidate: true,
                            })
                          }
                        >
                          <X />
                        </InputGroupButton>
                      </TooltipTrigger>
                      <TooltipContent>
                        Turn off: everything becomes editable
                      </TooltipContent>
                    </Tooltip>
                  </InputGroupAddon>
                )}
              </InputGroup>
            );
            return (
              <FormItem className="w-full sm:w-80">
                {isGlobalAdmin ? (
                  input
                ) : (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <div>{input}</div>
                    </TooltipTrigger>
                    <TooltipContent>
                      Only an administrator can change this
                    </TooltipContent>
                  </Tooltip>
                )}
                <FormMessage />
              </FormItem>
            );
          }}
        />
      }
    />
  );
}
