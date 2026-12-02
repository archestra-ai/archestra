"use client";

import { AlertTriangle } from "lucide-react";
import {
  InlineNotice,
  InlineNoticeBody,
  InlineNoticeText,
} from "@/components/ui/inline-notice";
import { webhookAddressProblem } from "@/lib/chatops/webhook-address";

/**
 * Shown beside a webhook address a vendor is asked to call when that address
 * cannot work from the vendor's side: this deployment is opened on a local
 * address, or without HTTPS. Renders nothing for an address with no visible
 * flaw, so a page can place it wherever it prints the address.
 */
export function WebhookAddressWarning({
  address,
  vendor,
  className,
}: {
  /** The full address the page tells the admin to hand to the vendor. */
  address: string;
  /** Who calls it, as the page names them: "MS Teams", "Jira Cloud". */
  vendor: string;
  className?: string;
}) {
  const problem = webhookAddressProblem(address);
  if (!problem) return null;
  const origin = new URL(address).origin;

  return (
    <InlineNotice className={className}>
      <AlertTriangle />
      <InlineNoticeBody>
        <span className="font-medium">
          {problem === "local"
            ? "This address is not reachable from the Internet"
            : "This address does not use HTTPS"}
        </span>
        <InlineNoticeText>
          {problem === "local" ? (
            <span>
              <code className="break-all">{origin}</code> is a local address, so{" "}
              {vendor} cannot deliver to it.
            </span>
          ) : (
            <span>
              {vendor} delivers only to HTTPS addresses, and{" "}
              <code className="break-all">{origin}</code> is not one.
            </span>
          )}{" "}
          This deployment needs a public HTTPS address before the webhook can
          work.
        </InlineNoticeText>
      </InlineNoticeBody>
    </InlineNotice>
  );
}
