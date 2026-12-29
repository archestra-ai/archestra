import { expect, test } from "./fixtures";

// A model seen only in proxy traffic, whose Source tooltip is a wrapped <p>.
const observedModel = {
  id: "a0000000-0000-4000-8000-000000000001",
  provider: "openai",
  modelId: "gpt-4o-mini-2024-07-18",
  externalId: "openai/gpt-4o-mini-2024-07-18",
  description: null,
  contextLength: 128_000,
  inputModalities: ["text"],
  outputModalities: ["text"],
  supportsToolCalling: true,
  supportsReasoningEffort: false,
  supportedEndpoints: null,
  supportedReasoningEfforts: null,
  promptPricePerToken: null,
  completionPricePerToken: null,
  cacheReadPricePerToken: null,
  cacheWritePricePerToken: null,
  customPricePerMillionInput: null,
  customPricePerMillionOutput: null,
  customPricePerMillionCacheRead: null,
  customPricePerMillionCacheWrite: null,
  ignored: false,
  embeddingDimensions: null,
  defaultParameters: null,
  configuredParameters: null,
  discoveredViaLlmProxy: true,
  lastSyncedAt: "2026-08-27T12:00:00.000Z",
  createdAt: "2026-08-27T12:00:00.000Z",
  updatedAt: "2026-08-27T12:00:00.000Z",
  isBest: false,
  apiKeys: [],
  teams: [],
  users: [],
  pricePerMillionInput: "0.15",
  pricePerMillionOutput: "0.6",
  isCustomPrice: false,
  priceSource: "models_dev",
  pricePerMillionCacheRead: null,
  pricePerMillionCacheWrite: null,
  syncedLongContextPricing: null,
  longContextThreshold: null,
  longContextPricePerMillionInput: null,
  longContextPricePerMillionOutput: null,
  longContextPricePerMillionCacheRead: null,
  longContextPricePerMillionCacheWrite: null,
  cachePriceSource: "models_dev",
  mediaPricing: null,
  isFree: false,
  effectiveContextLength: 128_000,
  embeddingClientImageCapable: null,
  labels: [],
};

test("a wrapped tooltip shrinks to its widest line", async ({
  page,
  mswControl,
}) => {
  await mswControl.use({
    method: "get",
    url: "/api/llm-models",
    body: [observedModel],
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/llm/models");
  await page
    .getByRole("button", { name: /^Source: observed in requests/ })
    .hover();
  const tooltip = page.locator('[data-slot="tooltip-content"]');
  await expect(tooltip).toBeVisible();
  // Let the opening zoom finish so the box is measured at full size.
  await page.waitForTimeout(300);

  const { lines, emptyRight } = await tooltip.evaluate((node) => {
    const text = node.querySelector("p");
    if (!text?.firstChild) throw new Error("tooltip has no paragraph");
    const range = document.createRange();
    range.selectNodeContents(text.firstChild);
    const rects = Array.from(range.getClientRects());
    const box = node.getBoundingClientRect();
    const paddingRight = Number.parseFloat(getComputedStyle(node).paddingRight);
    return {
      lines: new Set(rects.map((rect) => Math.round(rect.top))).size,
      emptyRight:
        box.right - paddingRight - Math.max(...rects.map((r) => r.right)),
    };
  });
  expect(lines).toBeGreaterThan(1);
  expect(emptyRight).toBeLessThan(4);
});
