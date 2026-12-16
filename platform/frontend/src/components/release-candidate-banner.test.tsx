import { render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { ReleaseCandidateBanner } from "./release-candidate-banner";

test("warns on a release candidate", () => {
  render(<ReleaseCandidateBanner version="v1.6.0-rc.3" />);
  expect(screen.getByRole("status")).toHaveTextContent(
    "This is a release candidate (v1.6.0-rc.3). It's unstable",
  );
  expect(screen.getByRole("link", { name: /Install stable/ })).toHaveAttribute(
    "href",
    "https://archestra.ai/#self-hosted-production",
  );
});

test.each(["v1.6.0", "1.5.12", "dev", undefined])(
  "stays hidden on %s",
  (version) => {
    const { container } = render(<ReleaseCandidateBanner version={version} />);
    expect(container).toBeEmptyDOMElement();
  },
);
