import { render } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { useRouter } from "@/lib/navigation";
import OpenAppaTestsRedirect from "./page";

vi.mock("@/lib/navigation");

test("existing policy test bookmarks redirect to Validation", () => {
  const replace = vi.fn();
  vi.mocked(useRouter).mockReturnValue({
    replace,
  } as unknown as ReturnType<typeof useRouter>);

  render(<OpenAppaTestsRedirect />);

  expect(replace).toHaveBeenCalledWith("/openappa/validation");
});
