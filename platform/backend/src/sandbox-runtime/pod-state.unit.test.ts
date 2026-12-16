import type * as k8s from "@kubernetes/client-node";
import { expect, test } from "vitest";
import { spareMiss } from "./pod-state";

const DAY_MS = 24 * 60 * 60 * 1000;

function spare(phase: "Running" | "Pending" | "Failed", ageMs = 0): k8s.V1Pod {
  return {
    metadata: {
      name: `code-sandbox-${phase}-${ageMs}`,
      creationTimestamp: new Date(Date.now() - ageMs),
    },
    status: {
      phase,
      containerStatuses:
        phase === "Running"
          ? [
              {
                name: "sandbox",
                image: "sandbox",
                imageID: "",
                ready: true,
                restartCount: 0,
                state: { running: {} },
              },
            ]
          : [],
    },
  };
}

test.each([
  { name: "no spares", spares: [], miss: "empty" },
  {
    name: "a fresh running spare",
    spares: [spare("Running")],
    miss: "contended",
  },
  {
    name: "only a pending spare",
    spares: [spare("Pending")],
    miss: "starting",
  },
  {
    name: "a pending spare beside an aged running one",
    spares: [spare("Running", DAY_MS), spare("Pending")],
    miss: "starting",
  },
  {
    name: "only an aged running spare",
    spares: [spare("Running", DAY_MS)],
    miss: "aged",
  },
  { name: "only a failed spare", spares: [spare("Failed")], miss: "aged" },
] as const)(
  "a lookup that saw $name and claimed none is $miss",
  ({ spares, miss }) => {
    expect(spareMiss([...spares])).toBe(miss);
  },
);
