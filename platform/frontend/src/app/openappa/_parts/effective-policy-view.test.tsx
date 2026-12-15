import { render, screen } from "@testing-library/react";
import { beforeEach, expect, test, vi } from "vitest";
import { EffectivePolicyView } from "./effective-policy-view";

const ORGANIZATION_DOCUMENT = "[policy]\nversion = 2\n";
/** What the API has answered for each environment's effective policy, by its id. */
const environmentAnswers = vi.hoisted(
  () => new Map<string, { content: string | null }>(),
);

vi.mock("@/components/editor", () => ({
  Editor: ({ value }: { value: string }) => <pre>{value}</pre>,
}));
vi.mock("@/lib/openappa-batteries.query", () => ({
  useEffectivePolicy: () => ({
    isPending: false,
    isError: false,
    data: {
      content: "[policy]\nversion = 2\n",
      contentHash: "0123456789abcdef",
      rootRevision: 3,
      lastError: null,
      servedRevision: {
        revision: 5,
        publishedAt: "2026-10-18T09:30:00.000Z",
      },
    },
  }),
  usePolicyDeclarations: () => ({ data: { batteries: [] } }),
}));
vi.mock("@/lib/guardrails-policy.query", () => ({
  useGuardrailsEnvironmentEffectivePolicy: (environment: string | null) => {
    const data =
      environment === null ? undefined : environmentAnswers.get(environment);
    return { isPending: data === undefined, isError: false, data };
  },
}));

beforeEach(() => environmentAnswers.clear());

const shownDocument = () => document.querySelector("pre")?.textContent ?? null;

test("the footer names the policy revision this was built from, and the runtime revision in force", () => {
  render(<EffectivePolicyView />);

  expect(
    screen.getByText("Built from policy revision 3 · 0123456789ab"),
  ).toBeInTheDocument();
  expect(
    screen.getByText(
      /^Runtime revision 5 · in force since \d\d\/\d\d \d\d:\d\d$/,
    ),
  ).toBeInTheDocument();
});

test("an environment's document is shown in place of the one that stands in for all, and nothing before it is read", () => {
  const { rerender } = render(<EffectivePolicyView environment="production" />);
  // The document that stands in for all is not passed off as the environment's meanwhile.
  expect(shownDocument()).toBeNull();

  environmentAnswers.set("production", {
    content: `${ORGANIZATION_DOCUMENT}[production]\n`,
  });
  rerender(<EffectivePolicyView environment="production" />);
  expect(shownDocument()).toBe(`${ORGANIZATION_DOCUMENT}[production]\n`);
});

test("an environment nothing has composed for yet shows the document that stands in for all", () => {
  environmentAnswers.set("staging", { content: null });
  render(<EffectivePolicyView environment="staging" />);

  expect(shownDocument()).toBe(ORGANIZATION_DOCUMENT);
});

test("no document is shown while the environment to show is not known yet", () => {
  render(<EffectivePolicyView environmentPending />);

  expect(shownDocument()).toBeNull();
});
