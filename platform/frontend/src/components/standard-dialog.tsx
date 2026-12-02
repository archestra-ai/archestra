"use client";

import type * as React from "react";

import { FormDialog, type FormDialogProps } from "@/components/form-dialog";
import {
  DialogBody,
  DialogForm,
  DialogStickyFooter,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils/tailwind";

export type StandardDialogProps = FormDialogProps & {
  /** Pinned between the dialog header and the scrollable body (e.g. a wizard stepper). */
  beforeBody?: React.ReactNode;
  bodyRef?: React.Ref<HTMLDivElement>;
  bodyClassName?: string;
  footer?: React.ReactNode;
  footerClassName?: string;
};

export type StandardFormDialogProps = Omit<StandardDialogProps, "children"> & {
  children: React.ReactNode;
  onSubmit: (e: React.FormEvent<HTMLFormElement>) => void;
  formClassName?: string;
};

export function StandardDialog({
  beforeBody,
  bodyRef,
  children,
  bodyClassName,
  footer,
  footerClassName,
  ...props
}: StandardDialogProps) {
  return (
    <FormDialog {...props}>
      {beforeBody}
      <DialogBody
        ref={bodyRef}
        className={cn(
          beforeBody !== undefined && "[scrollbar-gutter:stable]",
          bodyClassName,
        )}
      >
        {children}
      </DialogBody>
      {footer ? (
        <DialogStickyFooter className={cn("mt-0", footerClassName)}>
          {footer}
        </DialogStickyFooter>
      ) : null}
    </FormDialog>
  );
}

export function StandardFormDialog({
  beforeBody,
  bodyRef,
  children,
  bodyClassName,
  footer,
  footerClassName,
  formClassName,
  onSubmit,
  ...props
}: StandardFormDialogProps) {
  return (
    <FormDialog {...props}>
      <DialogForm
        className={cn("flex min-h-0 flex-1 flex-col", formClassName)}
        onSubmit={onSubmit}
      >
        {beforeBody}
        <DialogBody
          ref={bodyRef}
          className={cn(
            beforeBody !== undefined && "[scrollbar-gutter:stable]",
            bodyClassName,
          )}
        >
          {children}
        </DialogBody>
        {footer ? (
          <DialogStickyFooter className={cn("mt-0", footerClassName)}>
            {footer}
          </DialogStickyFooter>
        ) : null}
      </DialogForm>
    </FormDialog>
  );
}
