"use client";

import type * as React from "react";
import { Button, type ButtonProps } from "@/components/kit/button";
import { Tooltip } from "@/components/kit/tooltip";

/**
 * A kit Button that may be refused: with a `reason` it looks disabled, does
 * nothing when pressed, stays focusable and says why on hover or focus.
 * Without one, `hint` is its tooltip (an icon button's name, say).
 */
export function GatedButton({
  reason,
  hint,
  onClick,
  ...props
}: ButtonProps & {
  reason?: string | null;
  hint?: React.ReactNode;
}) {
  const refused = !!reason;
  return (
    <Tooltip content={reason || hint}>
      <Button
        type="button"
        {...props}
        aria-disabled={refused || undefined}
        onClick={(event) => {
          if (refused) {
            event.preventDefault();
            return;
          }
          onClick?.(event);
        }}
      />
    </Tooltip>
  );
}
