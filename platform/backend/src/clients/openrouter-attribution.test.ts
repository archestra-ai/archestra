import { describe, expect, test } from "vitest";
import { openRouterAttributionHeaders } from "./openrouter-attribution";

describe("openRouterAttributionHeaders", () => {
  test("lets caller attribution override configured defaults case-insensitively", () => {
    const headers = openRouterAttributionHeaders({
      "X-Custom-Auth": "keep-me",
      "http-referer": "https://caller.example",
      "x-OPENrouter-title": "Caller",
      "x-openrouter-categories": "roleplay,game",
      "X-OpenRouter-App-Visibility": "hidden",
    });

    expect(headers).toEqual({
      "X-Custom-Auth": "keep-me",
      "http-referer": "https://caller.example",
      "x-OPENrouter-title": "Caller",
      "x-openrouter-categories": "roleplay,game",
      "X-OpenRouter-App-Visibility": "hidden",
    });
  });
});
