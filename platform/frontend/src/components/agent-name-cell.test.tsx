import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useRouter } from "@/lib/navigation";
import { AgentNameCell } from "./agent-name-cell";

vi.mock("@/lib/navigation");

beforeEach(() => {
  vi.mocked(useRouter).mockReturnValue({
    prefetch: vi.fn(),
  } as unknown as ReturnType<typeof useRouter>);
});

describe("AgentNameCell", () => {
  it("keeps the Built-in badge for built-in agents", () => {
    render(<AgentNameCell name="Built-in Agent" builtIn />);

    expect(screen.getByText("Built-in")).toBeInTheDocument();
  });
});
