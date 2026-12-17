import { describe, expect, test } from "vitest";
import {
  connectTicket,
  mintRevokeToken,
  ticketRecord,
} from "./connect-tickets";

describe("connect tickets", () => {
  // The same vector is in the program's tests: the two sides must derive the
  // same ticket, or no batch redemption ever finds its setup.
  test("the derivation matches the fixed vector", () => {
    const ticket = connectTicket({
      deviceCode: "A".repeat(43),
      clientId: "claude-code",
    });

    expect(ticket).toBe(
      "archestra_con_1iyqsr5SQwBt0-zdpoc_49t6zG8MJJyoMtC5VmHhs9c",
    );
    expect(ticketRecord(ticket)).toEqual({
      tokenHash:
        "316bdda39cbd2123b8d6b2028bf0049841f357e4d6de208c98669b95ef20ca8d",
      tokenStart: "archestra_con_1iyqsr5S",
    });
  });

  test("one app's ticket reveals neither the device code nor another app's ticket", () => {
    const deviceCode = "B".repeat(43);
    const claude = connectTicket({ deviceCode, clientId: "claude-code" });
    const codex = connectTicket({ deviceCode, clientId: "codex" });

    expect(claude).not.toBe(codex);
    expect(claude).not.toContain(deviceCode);
    expect(claude).toMatch(/^archestra_con_[A-Za-z0-9_-]{43}$/);
  });

  test("a revoke token is random and stored only as its hash", () => {
    const first = mintRevokeToken();
    const second = mintRevokeToken();

    expect(first.token).toMatch(/^archestra_cst_[A-Za-z0-9_-]{43}$/);
    expect(first.token).not.toBe(second.token);
    expect(first.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.hash).not.toContain(first.token);
  });
});
