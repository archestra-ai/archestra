// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { Chip } from "@/components/kit/chip";

/**
 * Whether people can sign in with a set-up provider, or it is linked only so
 * tools can use its tokens.
 */
export function SignInChip({ enabled }: { enabled: boolean }) {
  return enabled ? (
    <Chip tone="success" dot>
      Sign-in on
    </Chip>
  ) : (
    <Chip tone="muted" dot="hollow">
      Tools only, sign-in off
    </Chip>
  );
}
