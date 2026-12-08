// oxlint-disable typescript/no-explicit-any -- Adaptive Card JSON in assertions
import { ASK_USER_OTHER_ANSWER_FIELD } from "@archestra/shared";
import { describe, expect, test, vi } from "vitest";
import { setupTestCacheManager } from "@/test/cache-manager";
import {
  type AdaptiveCard,
  answerMsTeamsQuestionSubmit,
  createMsTeamsQuestionElicitation,
  parseMsTeamsQuestionSubmit,
} from "./ms-teams-question";

// The real cache, stored in this file's test database: submits find their
// question there, as they would on another replica.
setupTestCacheManager();

const REQUESTER = "aad-requester";
const CARD_ID = "1700000000000";

describe("Teams ask_user questions", () => {
  test("posts the options as buttons and answers the run with the requester's click", async () => {
    const teams = fakeConversation();
    const beforeQuestion = vi.fn(async () => {});
    const asker = createMsTeamsQuestionElicitation({
      requesterId: REQUESTER,
      requesterName: "Pat Doe",
      typedReplyAnswers: true,
      beforeQuestion,
      sendCard: teams.sendCard,
      updateCard: teams.updateCard,
    });

    const outcome = asker.elicit({
      toolName: "archestra__ask_user",
      message: "Which barcode format?",
      header: "Format",
      requestedSchema: singleChoiceSchema([
        { label: "Code 128", description: "Shipping labels" },
        { label: "QR code" },
      ]),
    });

    const card = await teams.nextCard();
    expect(beforeQuestion).toHaveBeenCalledOnce();
    expect(texts(card)).toEqual([
      "Format",
      "Which barcode format?",
      "**Code 128**: Shipping labels",
      "Pat Doe can answer. To answer in your own words, send a reply instead.",
    ]);
    const buttons = card.body.find((item: any) => item.type === "ActionSet")
      .actions as any[];
    expect(buttons.map((button) => button.title)).toEqual([
      "Code 128",
      "QR code",
    ]);

    // Someone else is told the question is not theirs; the run keeps waiting.
    const submit = parseMsTeamsQuestionSubmit(buttons[1].data);
    expect(submit).not.toBeNull();
    await expect(
      answerMsTeamsQuestionSubmit({
        submit: submit!,
        clickerId: "aad-someone-else",
        clickerName: "Sam",
      }),
    ).resolves.toEqual({
      reply: "Only the person who asked can answer this question.",
    });

    const answered = await answerMsTeamsQuestionSubmit({
      submit: submit!,
      clickerId: REQUESTER,
      clickerName: "Pat Doe",
    });
    await expect(outcome).resolves.toEqual({
      status: "answered",
      result: { action: "accept", content: { choice: "QR code" } },
    });
    // The buttons are replaced by the answer, so nobody clicks twice.
    expect("card" in answered && texts(answered.card)).toEqual([
      "Format",
      "Which barcode format?",
      "✅ Pat Doe picked **QR code**",
    ]);
    expect(JSON.stringify(answered)).not.toContain("Action.Submit");

    // A second click finds the question no longer open.
    const again = await answerMsTeamsQuestionSubmit({
      submit: parseMsTeamsQuestionSubmit(buttons[0].data)!,
      clickerId: REQUESTER,
      clickerName: "Pat Doe",
    });
    expect("card" in again && texts(again.card).at(-1)).toBe(
      "This question is no longer open.",
    );
    // An answered question is not closed again by the run.
    expect(teams.updateCard).not.toHaveBeenCalled();
  });

  test("collects several picks from the checkbox list when the requester submits", async () => {
    const teams = fakeConversation();
    const asker = createMsTeamsQuestionElicitation({
      requesterId: REQUESTER,
      requesterName: "Pat Doe",
      sendCard: teams.sendCard,
      updateCard: teams.updateCard,
    });

    const outcome = asker.elicit({
      toolName: "archestra__ask_user",
      message: "Which carriers?",
      requestedSchema: multiChoiceSchema(["UPS", "FedEx", "DHL"]),
    });

    const card = await teams.nextCard();
    // A typed reply would start a second run here, so the card does not offer it.
    expect(texts(card).at(-1)).toBe("Only Pat Doe can answer.");
    const choices = card.body.find(
      (item: any) => item.type === "Input.ChoiceSet",
    );
    expect(choices).toMatchObject({
      isMultiSelect: true,
      style: "expanded",
      choices: [
        { title: "UPS", value: "0" },
        { title: "FedEx", value: "1" },
        { title: "DHL", value: "2" },
      ],
    });
    const submitData = card.body.find((item: any) => item.type === "ActionSet")
      .actions[0].data;

    // Teams merges the inputs into the submitted data.
    const nothing = await answerMsTeamsQuestionSubmit({
      submit: parseMsTeamsQuestionSubmit({ ...submitData, askUserPicks: "" })!,
      clickerId: REQUESTER,
      clickerName: "Pat Doe",
    });
    expect(nothing).toEqual({
      reply: "Pick at least one option, then press Submit.",
    });

    const answered = await answerMsTeamsQuestionSubmit({
      submit: parseMsTeamsQuestionSubmit({
        ...submitData,
        askUserPicks: "2,0",
      })!,
      clickerId: REQUESTER,
      clickerName: "Pat Doe",
    });
    const result = await outcome;
    expect(result.status === "answered" && result.result.content).toEqual({
      option_0: true,
      option_1: false,
      option_2: true,
    });
    expect("card" in answered && texts(answered.card).at(-1)).toBe(
      "✅ Pat Doe picked **UPS**, **DHL**",
    );
  });

  test("closes the card when the run stops waiting", async () => {
    const teams = fakeConversation();
    const abort = new AbortController();
    const asker = createMsTeamsQuestionElicitation({
      requesterId: REQUESTER,
      requesterName: "Pat Doe",
      abortSignal: abort.signal,
      sendCard: teams.sendCard,
      updateCard: teams.updateCard,
    });

    const outcome = asker.elicit({
      toolName: "archestra__ask_user",
      message: "Ship today?",
      requestedSchema: singleChoiceSchema([{ label: "Yes" }, { label: "No" }]),
    });
    await teams.nextCard();
    abort.abort();

    await expect(outcome).rejects.toThrow(/cancelled/);
    await vi.waitFor(() => expect(teams.updateCard).toHaveBeenCalled());
    const [activityId, closed] = teams.updateCard.mock.calls[0];
    expect(activityId).toBe(CARD_ID);
    expect(texts(closed)).toEqual(["Ship today?", "This question was closed."]);
  });

  test("declines at once when the card cannot be sent", async () => {
    const teams = fakeConversation();
    teams.sendCard.mockRejectedValueOnce(new Error("Forbidden"));
    const asker = createMsTeamsQuestionElicitation({
      requesterId: REQUESTER,
      requesterName: "Pat Doe",
      sendCard: teams.sendCard,
      updateCard: teams.updateCard,
    });

    await expect(
      asker.elicit({
        toolName: "archestra__ask_user",
        message: "Ship today?",
        requestedSchema: singleChoiceSchema([
          { label: "Yes" },
          { label: "No" },
        ]),
      }),
    ).resolves.toEqual({
      status: "answered",
      result: { action: "decline" },
    });
  });

  test("ignores card submits that are not question answers", () => {
    expect(parseMsTeamsQuestionSubmit({ action: "approvalDecision" })).toBe(
      null,
    );
    expect(parseMsTeamsQuestionSubmit({ action: "askUserAnswer" })).toBe(null);
    expect(parseMsTeamsQuestionSubmit(undefined)).toBe(null);
  });
});

// =============================================================================
// Helpers
// =============================================================================

function fakeConversation() {
  const sendCard = vi.fn(async (_card: AdaptiveCard) => CARD_ID);
  const updateCard = vi.fn(
    async (_activityId: string, _card: AdaptiveCard) => {},
  );
  return {
    sendCard,
    updateCard,
    /** The next card sent, once it has been. */
    async nextCard(): Promise<any> {
      await vi.waitFor(() => expect(sendCard).toHaveBeenCalled());
      return sendCard.mock.calls.at(-1)?.[0];
    },
  };
}

function texts(card: any): string[] {
  return (card.body as any[])
    .filter((item) => item.type === "TextBlock")
    .map((item) => item.text);
}

function singleChoiceSchema(
  options: Array<{ label: string; description?: string }>,
) {
  return {
    type: "object",
    properties: {
      choice: {
        type: "string",
        title: "Choice",
        enum: options.map((option) => option.label),
        ...(options.some((option) => option.description) && {
          enumDescriptions: options.map((option) => option.description ?? ""),
        }),
      },
      [ASK_USER_OTHER_ANSWER_FIELD]: {
        type: "string",
        title: "Type something",
      },
    },
    required: [],
  };
}

function multiChoiceSchema(labels: string[]) {
  return {
    type: "object",
    properties: Object.fromEntries(
      labels.map((label, index) => [
        `option_${index}`,
        { type: "boolean", title: label, default: false },
      ]),
    ),
  };
}
