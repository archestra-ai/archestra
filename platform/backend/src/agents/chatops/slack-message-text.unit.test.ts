import { describe, expect, test } from "vitest";
import {
  extractMarkdownImages,
  slackMessageText,
  slackThreadMessageText,
} from "./slack-message-text";

describe("Slack composer text recovery", () => {
  test("preserves an existing fallback without adding block text twice", () => {
    const text = "> report\n<@UBOT123> create a task";
    expect(
      slackMessageText({
        text,
        blocks: [
          {
            type: "rich_text",
            elements: [{ type: "text", text: "duplicate" }],
          },
        ],
      }),
    ).toBe(text);
  });
  test("preserves quote, list, code and link boundaries", () => {
    expect(
      slackMessageText({
        blocks: [
          {
            type: "rich_text",
            elements: [
              {
                type: "rich_text_quote",
                elements: [{ type: "text", text: "first\nsecond" }],
              },
              {
                type: "rich_text_list",
                style: "ordered",
                elements: [
                  {
                    type: "rich_text_section",
                    elements: [{ type: "text", text: "item" }],
                  },
                ],
              },
              {
                type: "rich_text_preformatted",
                elements: [{ type: "text", text: "a > b" }],
              },
              {
                type: "rich_text_section",
                elements: [
                  { type: "link", url: "https://example.com", text: "report" },
                ],
              },
            ],
          },
        ],
      }),
    ).toBe(
      "> first\n> second\n1. item\n```\na &gt; b\n```\n<https://example.com|report>",
    );
  });
  test("encodes literal markup while retaining real user mentions", () => {
    expect(
      slackMessageText({
        blocks: [
          {
            type: "rich_text",
            elements: [
              {
                type: "rich_text_section",
                elements: [
                  { type: "text", text: "literal <@UBOT123> & " },
                  { type: "user", user_id: "UREAL" },
                ],
              },
            ],
          },
        ],
      }),
    ).toBe("literal &lt;@UBOT123&gt; &amp; <@UREAL>");
  });
  test("empty quote and code blocks do not invent message content", () => {
    expect(
      slackMessageText({
        blocks: [
          {
            type: "rich_text",
            elements: [
              {
                type: "rich_text_quote",
                elements: [{ type: "text", text: " " }],
              },
              { type: "rich_text_preformatted", elements: [] },
            ],
          },
        ],
      }),
    ).toBe("");
  });
  test.each([
    undefined,
    null,
    {},
    [
      null,
      { type: "actions", elements: [{ type: "text", text: "button label" }] },
    ],
  ])("ignores malformed or non-content blocks: %j", (blocks) => {
    expect(slackMessageText({ blocks })).toBe("");
  });
});

describe("Slack thread-history text recovery", () => {
  test("reads an attachment's fallback only when it has no other content", () => {
    expect(
      slackThreadMessageText({
        text: "",
        attachments: [
          { fallback: "Disk usage 91% on db-1" },
          { fallback: "summary", title: "Disk usage", text: "91% on db-1" },
        ],
      }),
    ).toBe("Disk usage 91% on db-1\nDisk usage\n91% on db-1");
  });

  test("caps recovered attachment text", () => {
    const text = slackThreadMessageText({
      attachments: [{ text: "x".repeat(10_000) }],
    });
    expect(text.length).toBeLessThan(10_000);
    expect(text.endsWith("…")).toBe(true);
  });
});

describe("extractMarkdownImages", () => {
  test("finds http(s) images in order, once each, with titles and empty alt text", () => {
    expect(
      extractMarkdownImages(
        [
          "![Label](https://a.example/label.png)",
          '![Chart](https://b.example/chart.png "Weekly")',
          "![](http://c.example/c.gif)",
          "![Label again](https://a.example/label.png)",
        ].join("\n"),
      ),
    ).toEqual([
      { url: "https://a.example/label.png", alt: "Label" },
      { url: "https://b.example/chart.png", alt: "Chart" },
      { url: "http://c.example/c.gif", alt: "Image" },
    ]);
  });

  test("skips code, plain links, data and relative addresses", () => {
    expect(
      extractMarkdownImages(
        [
          "```",
          "![in a fence](https://a.example/fence.png)",
          "```",
          "`![inline code](https://a.example/code.png)`",
          "[a link](https://a.example/link.png)",
          "![data](data:image/png;base64,AAAA)",
          "![relative](/api/files/1)",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  test("stops at the per-reply limit", () => {
    const text = Array.from(
      { length: 15 },
      (_, i) => `![${i}](https://a.example/${i}.png)`,
    ).join(" ");
    expect(extractMarkdownImages(text)).toHaveLength(10);
  });
});
