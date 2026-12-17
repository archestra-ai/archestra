import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ModelSourceCell } from "./model-source-cell";

const key = (id: string, name: string) => ({
  id,
  name,
  provider: "openai",
  scope: "org",
  isSystem: false,
});

describe("ModelSourceCell", () => {
  it("shows the first key with a count, and names every key to assistive tech", () => {
    render(
      <ModelSourceCell
        apiKeys={[
          key("1", "Production OpenAI"),
          key("2", "Staging OpenAI"),
          key("3", "My OpenAI key"),
        ]}
        discoveredViaLlmProxy={false}
      />,
    );
    const trigger = screen.getByRole("button", {
      name: "Source: Production OpenAI, Staging OpenAI, My OpenAI key",
    });
    expect(trigger).toHaveTextContent("Production OpenAI+2");
  });

  it("marks a keyless model seen in traffic as observed", () => {
    render(<ModelSourceCell apiKeys={[]} discoveredViaLlmProxy />);
    expect(
      screen.getByRole("button", { name: /^Observed in requests\./ }),
    ).toHaveTextContent("Observed");
  });

  it("shows a dash for a keyless model not seen in traffic", () => {
    render(<ModelSourceCell apiKeys={[]} discoveredViaLlmProxy={false} />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("-")).toBeInTheDocument();
  });
});
