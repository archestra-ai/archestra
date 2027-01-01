import { describe, expect, it } from "vitest";
import {
  chatHrefFrom,
  chatOrigin,
  draftChatHref,
  withChatOrigin,
  parseChatLaunch,
} from "./chat-launch";

const paramsOf = (href: string) => new URL(href, "http://app").searchParams;

describe("the page a chat was started from", () => {
  it("is kept with its filters, and follows the draft into the chat", () => {
    const draft = paramsOf(
      draftChatHref({
        draft: "Create an agent that ",
        from: "/next/agents?search=a&page=2",
        agentId: "assistant",
      }),
    );
    const origin = { label: "Agents", href: "/next/agents?search=a&page=2" };
    expect(chatOrigin(draft)).toEqual(origin);
    expect(draft.get("agentId")).toBe("assistant");
    const sent = withChatOrigin("/chat/1", draft);
    expect(sent).toMatch(/^\/chat\/1\?/);
    expect(chatOrigin(paramsOf(sent))).toEqual(origin);
  });

  it.each(["/next/openappa", "/next/openappa/policy?view=source"])(
    "links a guardrails chat back to %s",
    (href) => {
      const chat = chatHrefFrom("/chat?agentId=keeper", href);
      expect(chatOrigin(paramsOf(chat))).toEqual({ label: "Guardrails", href });
    },
  );

  it("adds nothing to a chat started from any other page", () => {
    expect(chatHrefFrom("/chat?agentId=keeper", "/openappa")).toBe(
      "/chat?agentId=keeper",
    );
  });

  it.each([
    "https://evil.example",
    "//evil.example",
    "/settings",
    "/next/openappa-x",
    "",
  ])("ignores %j in the address", (from) => {
    const params = new URLSearchParams({ from });
    expect(chatOrigin(params)).toBeUndefined();
    expect(withChatOrigin("/chat/1", params)).toBe("/chat/1");
  });
});

describe("parseChatLaunch", () => {
  it("reads a new chat's prompt, agent and way back", () => {
    expect(
      parseChatLaunch(
        "/chat?agentId=a1&user_prompt=Set+it+up&launch=setUpPolicy&from=%2Fnext%2Fagents",
      ),
    ).toMatchObject({
      text: "Set it up",
      agentId: "a1",
      name: "setUpPolicy",
      from: "/next/agents",
    });
  });

  it("leaves every other link alone", () => {
    for (const href of [
      "/chat",
      "/chat?agentId=a1",
      "/chat/1?draft=x",
      "/next/agents?draft=x",
      "https://example.com/chat?draft=x",
    ]) {
      expect(parseChatLaunch(href)).toBeNull();
    }
  });
});
