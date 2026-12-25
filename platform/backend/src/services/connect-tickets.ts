import { createHash, randomBytes } from "node:crypto";
import type { ConnectionSetupClientId } from "@/types/connection-setup";

/**
 * Tickets and revoke tokens of `archestra connect`.
 *
 * A batch request derives one ticket per app from its device code, so the
 * program works each one out itself and the server never stores the device
 * code. A ticket does not reveal the device code, and one app's ticket does
 * not reveal another's. Tickets travel only in POST bodies.
 */

/** The ticket of one app in a batch request. The Rust side tests the same vector. */
export function connectTicket(params: {
  deviceCode: string;
  clientId: ConnectionSetupClientId;
}): string {
  const digest = createHash("sha256")
    .update(
      `${TICKET_DERIVATION_LABEL}\n${params.deviceCode}\n${params.clientId}`,
    )
    .digest("base64url");
  return `${TICKET_PREFIX}${digest}`;
}

/** The ticket of a single-app request, as the Node installer derives it. */
export function singleAppTicket(deviceCode: string): string {
  return `${TICKET_PREFIX}${deviceCode}`;
}

/** What a setup row stores for a ticket: its hash and its display prefix. */
export function ticketRecord(ticket: string): {
  tokenHash: string;
  tokenStart: string;
} {
  return {
    tokenHash: sha256Hex(ticket),
    tokenStart: ticket.slice(0, TOKEN_START_LENGTH),
  };
}

/**
 * A legacy cst token for compatibility fixtures. New approvals issue a CLI
 * grant instead.
 *
 * @public — exercised by legacy cst compatibility tests
 */
export function mintRevokeToken(): { token: string; hash: string } {
  const token = `${REVOKE_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  return { token, hash: sha256Hex(token) };
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

// === Internal helpers

/** Same prefix as every setup ticket, so the redemption routes accept both. */
const TICKET_PREFIX = "archestra_con_";
const TICKET_DERIVATION_LABEL = "archestra-connect-ticket-v1";
const REVOKE_TOKEN_PREFIX = "archestra_cst_";
/** As `connection_setups.token_start`: the prefix and 8 characters. */
const TOKEN_START_LENGTH = 22;
