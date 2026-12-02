import { render } from "@testing-library/react";
import { expect, it, vi } from "vitest";

vi.mock("@/lib/navigation");
vi.mock("@/app/openappa/_parts/appa-github-sync-panel", () => ({
  AppaGithubSyncPanel: () => <div data-testid="git-sync" />,
}));
vi.mock("./openappa-settings-sections", () => ({
  OpenAppaEnforcementSetting: () => <div data-testid="enforcement" />,
  OpenAppaPersonApprovalSetting: () => <div data-testid="approval" />,
  OpenAppaEnforcedMarksSetting: () => <div data-testid="marks" />,
  OpenAppaAnnotatorModelSetting: () => <div data-testid="annotator" />,
  OpenAppaClientCoverageSetting: () => <div data-testid="clients" />,
}));

import OpenAppaSettingsPage from "./page";

it("lets the Guardrails settings stack fill the full Settings content column", () => {
  const { container } = render(<OpenAppaSettingsPage />);
  const stack = container.firstElementChild;
  expect(stack).not.toBeNull();
  expect(stack?.className).not.toMatch(/\bmax-w-/);
});
