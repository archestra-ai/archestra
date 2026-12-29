"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { Loader2 } from "lucide-react";
import { useEffect } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { Button } from "@/components/kit/button";
import { Dialog } from "@/components/kit/dialog";
import { Field, Input } from "@/components/kit/field";
import { useTwoFactorEnrollment } from "@/components/two-factor/two-factor-enrollment";
import { useChangeAccountPasswordMutation } from "@/lib/auth/account.query";
import { useDisableTwoFactorMutation } from "@/lib/auth/two-factor.query";

const ChangePasswordSchema = z
  .object({
    currentPassword: z.string().min(1, "Enter your current password."),
    newPassword: z.string().min(8, "Use at least 8 characters."),
    confirmPassword: z.string().min(1, "Enter the new password again."),
  })
  .refine((value) => value.newPassword === value.confirmPassword, {
    message: "The passwords don't match.",
    path: ["confirmPassword"],
  });

type ChangePasswordValues = z.infer<typeof ChangePasswordSchema>;

/**
 * Change password: the current one, the new one twice. Saving signs out
 * every other session, as the old page did.
 */
export function ChangePasswordDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const changePassword = useChangeAccountPasswordMutation();
  const form = useForm<ChangePasswordValues>({
    resolver: zodResolver(ChangePasswordSchema),
    defaultValues: {
      currentPassword: "",
      newPassword: "",
      confirmPassword: "",
    },
  });
  const { errors } = form.formState;

  // Closing forgets what was typed.
  useEffect(() => {
    if (!open) form.reset();
  }, [form, open]);

  const onSubmit = form.handleSubmit(async (values) => {
    const changed = await changePassword.mutateAsync({
      currentPassword: values.currentPassword,
      newPassword: values.newPassword,
      revokeOtherSessions: true,
    });
    if (changed) onOpenChange(false);
  });

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Change password"
      description="Other devices are signed out when it changes."
      size="sm"
      onSubmit={onSubmit}
      footer={
        <>
          <Button
            type="button"
            onClick={() => onOpenChange(false)}
            disabled={changePassword.isPending}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={changePassword.isPending}
          >
            {changePassword.isPending && (
              <Loader2 aria-hidden className="animate-spin" />
            )}
            <span>Change password</span>
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        <Field label="Current password" error={errors.currentPassword?.message}>
          <Input
            type="password"
            autoComplete="current-password"
            {...form.register("currentPassword")}
          />
        </Field>
        <Field label="New password" error={errors.newPassword?.message}>
          <Input
            type="password"
            autoComplete="new-password"
            {...form.register("newPassword")}
          />
        </Field>
        <Field
          label="Confirm new password"
          error={errors.confirmPassword?.message}
        >
          <Input
            type="password"
            autoComplete="new-password"
            {...form.register("confirmPassword")}
          />
        </Field>
      </div>
    </Dialog>
  );
}

const PasswordSchema = z.object({
  password: z.string().min(1, "Enter your password."),
});

type PasswordValues = z.infer<typeof PasswordSchema>;

/** Turning two-factor off asks for the password first. */
export function DisableTwoFactorDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const disableTwoFactor = useDisableTwoFactorMutation();
  const form = useForm<PasswordValues>({
    resolver: zodResolver(PasswordSchema),
    defaultValues: { password: "" },
  });

  useEffect(() => {
    if (!open) form.reset();
  }, [form, open]);

  const onSubmit = form.handleSubmit(async (values) => {
    const disabled = await disableTwoFactor.mutateAsync({
      password: values.password,
    });
    if (disabled) onOpenChange(false);
  });

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Turn off two-factor?"
      description="Confirm your password to continue."
      size="sm"
      onSubmit={onSubmit}
      footer={
        <>
          <Button
            type="button"
            onClick={() => onOpenChange(false)}
            disabled={disableTwoFactor.isPending}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            variant="destructive"
            disabled={disableTwoFactor.isPending}
          >
            {disableTwoFactor.isPending && (
              <Loader2 aria-hidden className="animate-spin" />
            )}
            <span>Turn off</span>
          </Button>
        </>
      }
    >
      <Field label="Password" error={form.formState.errors.password?.message}>
        <Input
          type="password"
          autoComplete="current-password"
          {...form.register("password")}
        />
      </Field>
    </Dialog>
  );
}

/**
 * Turning two-factor on runs the shared enrollment flow (password, QR code
 * and code, then the recovery codes) in place. Its steps are still drawn
 * with the app's older form parts. Abandoning it is safe: an unverified
 * enrollment leaves the account unchanged.
 */
export function EnableTwoFactorDialog({
  onOpenChange,
}: {
  onOpenChange: (open: boolean) => void;
}) {
  const { title, description, body } = useTwoFactorEnrollment({
    onFinished: () => onOpenChange(false),
  });
  return (
    <Dialog
      open
      onOpenChange={onOpenChange}
      title={title}
      description={description}
    >
      <div className="space-y-4">{body}</div>
    </Dialog>
  );
}
