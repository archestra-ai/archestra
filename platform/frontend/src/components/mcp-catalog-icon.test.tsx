import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/image", () => ({
  default: ({
    alt,
    src,
    className,
    style,
  }: {
    alt: string;
    src: string;
    className?: string;
    style?: React.CSSProperties;
  }) => <img alt={alt} src={src} className={className} style={style} />,
}));

vi.mock("@/lib/hooks/use-app-name");

import { McpCatalogIcon } from "./mcp-catalog-icon";

describe("McpCatalogIcon", () => {
  it("pins the rendered image to the requested size, overriding Tailwind's img height:auto reset", () => {
    const { container } = render(
      <McpCatalogIcon icon="data:image/svg+xml;base64,abc" size={16} />,
    );

    const img = container.querySelector("img");
    expect(img).toHaveStyle({ width: "16px", height: "16px" });
  });
});
