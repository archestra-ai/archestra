import { fireEvent, render, screen } from "@testing-library/react";
import {
  AppRouterContext,
  type AppRouterInstance,
} from "next/dist/shared/lib/app-router-context.shared-runtime";
import { useRouter } from "next/navigation";
import { describe, expect, it, vi } from "vitest";
import {
  SettingsSaveBar,
  SettingsSectionStack,
} from "@/components/settings/settings-block";
import {
  NavigationGuardRouterProvider,
  useGuardedRouter,
} from "./guarded-router";

vi.mock("@/lib/auth/auth.query", () => ({
  useHasPermissions: () => ({ data: true, isPending: false }),
}));

function createRouter(): {
  router: AppRouterInstance;
  push: ReturnType<typeof vi.fn>;
  replace: ReturnType<typeof vi.fn>;
} {
  const push = vi.fn();
  const replace = vi.fn();
  const router: AppRouterInstance = {
    back: vi.fn(),
    forward: vi.fn(),
    refresh: vi.fn(),
    push,
    replace,
    prefetch: vi.fn(),
    bfcacheId: "_b_0_",
  };
  return { router, push, replace };
}

function ImperativeExits() {
  const plainRouter = useRouter();
  const guardedRouter = useGuardedRouter();
  return (
    <div>
      <button type="button" onClick={() => plainRouter.push("/agents")}>
        Plain push
      </button>
      <button type="button" onClick={() => plainRouter.replace("/skills")}>
        Plain replace
      </button>
      <button type="button" onClick={() => guardedRouter.push("/chat")}>
        Adapter push
      </button>
    </div>
  );
}

describe("NavigationGuardRouterProvider", () => {
  it("guards plain useRouter().push and .replace when a SettingsSaveBar is dirty", () => {
    window.history.replaceState({}, "", "/settings/auth");
    const { router, push, replace } = createRouter();

    render(
      <AppRouterContext.Provider value={router}>
        <NavigationGuardRouterProvider>
          <SettingsSectionStack>
            <ImperativeExits />
            <SettingsSaveBar
              hasChanges
              isSaving={false}
              permissions={{ organizationSettings: ["update"] }}
              onSave={vi.fn()}
              onCancel={vi.fn()}
            />
          </SettingsSectionStack>
        </NavigationGuardRouterProvider>
      </AppRouterContext.Provider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Plain push" }));
    expect(push).not.toHaveBeenCalled();
    expect(
      screen.getByRole("heading", { name: "Discard unsaved changes?" }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(push).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Plain replace" }));
    expect(replace).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith("/skills");
  });

  it("does not double-prompt when useGuardedRouter sits inside NavigationGuardRouterProvider", () => {
    window.history.replaceState({}, "", "/settings/auth");
    const { router, push } = createRouter();

    render(
      <AppRouterContext.Provider value={router}>
        <NavigationGuardRouterProvider>
          <SettingsSectionStack>
            <ImperativeExits />
            <SettingsSaveBar
              hasChanges
              isSaving={false}
              permissions={{ organizationSettings: ["update"] }}
              onSave={vi.fn()}
              onCancel={vi.fn()}
            />
          </SettingsSectionStack>
        </NavigationGuardRouterProvider>
      </AppRouterContext.Provider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Adapter push" }));
    expect(push).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith("/chat");
    expect(
      screen.queryByRole("heading", { name: "Discard unsaved changes?" }),
    ).not.toBeInTheDocument();
  });
});
