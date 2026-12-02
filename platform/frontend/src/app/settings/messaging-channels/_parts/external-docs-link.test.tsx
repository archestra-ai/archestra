import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ExternalDocsLink } from "./external-docs-link";

describe("ExternalDocsLink", () => {
  it("renders nothing when href is missing", () => {
    const { container } = render(
      <ExternalDocsLink href={null}>Learn more</ExternalDocsLink>,
    );

    expect(container).toBeEmptyDOMElement();
  });
});
