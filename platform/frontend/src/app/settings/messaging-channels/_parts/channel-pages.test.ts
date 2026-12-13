import { describe, expect, it } from "vitest";

/**
 * Every provider under Messaging Channels has the same page frame. A new
 * provider that lays its page out by hand fails here.
 */
const sources = import.meta.glob<string>(["../*/*.tsx", "!../*/*.test.tsx"], {
  query: "?raw",
  import: "default",
  eager: true,
});

const providers = new Map<string, string[]>();
for (const [path, source] of Object.entries(sources)) {
  const provider = path.split("/").at(-2);
  // The glob also matches this folder, as "./file.tsx".
  if (!provider || provider === "." || provider === "_parts") continue;
  providers.set(provider, [...(providers.get(provider) ?? []), source]);
}

describe("Messaging Channels provider pages", () => {
  it("finds the provider pages", () => {
    expect([...providers.keys()].sort()).toEqual(
      expect.arrayContaining([
        "email",
        "jira",
        "ms-teams",
        "slack",
        "telegram",
      ]),
    );
  });

  it.each([...providers.keys()])("%s renders the shared ChannelPage", (id) => {
    const files = providers.get(id) ?? [];

    expect(files.some((source) => source.includes("<ChannelPage"))).toBe(true);
  });

  it.each([...providers.keys()])(
    "%s leaves the Setup section to ChannelPage",
    (id) => {
      for (const source of providers.get(id) ?? []) {
        expect(source).not.toContain("<SetupSection");
        expect(source).not.toMatch(/<ChannelSection\s+title="Setup"/);
      }
    },
  );
});
