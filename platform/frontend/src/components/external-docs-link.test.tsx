import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ExternalDocsLink } from "./external-docs-link";

describe("ExternalDocsLink", () => {
  // The anchor's display mode is the layout contract here, not incidental
  // styling: an `inline-flex` anchor is an *atomic* inline box, so it refuses
  // to wrap mid-phrase and leaves a line-break opportunity immediately after
  // itself. Inside prose that strands the text following the link — most
  // visibly a trailing period, which ends up alone on the next line. jsdom has
  // no layout engine, so the display mode is the closest assertable proxy.
  describe("prose links (no trailing icon)", () => {
    it("renders the anchor as a plain inline box so it wraps with the sentence", () => {
      render(
        <ExternalDocsLink href="https://example.com/docs" showIcon={false}>
          Atlassian account security
        </ExternalDocsLink>,
      );

      const link = screen.getByRole("link", {
        name: /atlassian account security/i,
      });
      expect(link).toHaveClass("inline");
      expect(link).not.toHaveClass("inline-flex");
    });
  });

  it("renders nothing when href is missing", () => {
    const { container } = render(
      <ExternalDocsLink href={null}>Learn more</ExternalDocsLink>,
    );

    expect(container).toBeEmptyDOMElement();
  });
});
