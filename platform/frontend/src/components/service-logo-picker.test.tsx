import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("ServiceLogoPicker", () => {
  beforeEach(() => {
    vi.resetModules();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: vi.fn(),
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
    vi.doUnmock("virtual:service-icons");
  });

  it("offers the icons of the set once the picker mounts", async () => {
    // The icon set is a few thousand brands: the picker downloads it on
    // demand, as a module of its own.
    vi.doMock("virtual:service-icons", () => ({
      default: {
        exampleservice: {
          title: "Example Service",
          slug: "exampleservice",
          hex: "181717",
          path: "M0 0h24v24H0z",
        },
      },
    }));
    const onSelect = vi.fn();
    const { ServiceLogoPicker } = await import("./service-logo-picker");

    renderPicker(ServiceLogoPicker, onSelect);

    fireEvent.click(await screen.findByTitle("Example Service"));
    expect(onSelect).toHaveBeenCalledWith(
      expect.stringContaining("data:image/svg+xml"),
    );
  });

  it("shows a useful fallback when the icon set cannot be loaded", async () => {
    vi.doMock("virtual:service-icons", () => {
      throw new Error("network unavailable");
    });
    const { ServiceLogoPicker } = await import("./service-logo-picker");

    renderPicker(ServiceLogoPicker, vi.fn());

    expect(await screen.findByText("Could not load logos")).toBeVisible();
  });
});

function renderPicker(
  ServiceLogoPicker: typeof import("./service-logo-picker").ServiceLogoPicker,
  onSelect: (dataUrl: string) => void,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ServiceLogoPicker onSelect={onSelect} />
    </QueryClientProvider>,
  );
}
