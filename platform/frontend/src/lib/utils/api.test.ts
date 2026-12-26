import {
  BrowserClient,
  defaultStackParser,
  linkedErrorsIntegration,
  Scope,
} from "@sentry/react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("sonner");

const captureException = vi.fn();
vi.mock("@/lib/error-reporting", () => ({
  errorReporting: {
    captureException: (...args: unknown[]) => captureException(...args),
  },
}));

import { sessionConfirmation } from "@/lib/auth/session-confirmation";
import { getFrontendBrowserSentryOptions } from "@/lib/error-reporting-options";
import {
  getApiErrorMessage,
  handleApiError,
  reportApiError,
  throwOnApiError,
} from "./api";

describe("reported API error delivery", () => {
  it.each([
    ["Failed to fetch (app.example.com)", 0],
    ["Cannot read properties of undefined (reading 'id')", 1],
  ])("toasts %j and sends %i error envelopes", async (message, envelopes) => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const sentEvents: unknown[] = [];
    const client = new BrowserClient({
      ...getFrontendBrowserSentryOptions({
        enabled: true,
        dsn: "https://key@errors.example.com/1",
        environment: "test",
        errorsOnly: true,
      }),
      transport: () => ({
        send: async (envelope) => {
          for (const [header, payload] of envelope[1]) {
            if (header.type === "event") sentEvents.push(payload);
          }
          return { statusCode: 200 };
        },
        flush: async () => true,
      }),
      stackParser: defaultStackParser,
      integrations: [linkedErrorsIntegration()],
    });
    const scope = new Scope();
    scope.setClient(client);
    client.init();
    try {
      const error = reportApiError(new TypeError(message));
      expect(toast.error).toHaveBeenCalledTimes(1);
      expect(error).toMatchObject({
        name: "ReportedApiError",
        cause: expect.any(TypeError),
      });
      scope.captureException(error);
      expect(await client.flush()).toBe(true);
      expect(sentEvents).toHaveLength(envelopes);
    } finally {
      await client.close();
    }
  });
});

describe("throwOnApiError", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("does nothing when there is no error", () => {
    expect(() => throwOnApiError(null)).not.toThrow();
    expect(() => throwOnApiError(undefined)).not.toThrow();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("throws and toasts on a real error by default", () => {
    expect(() => throwOnApiError({ message: "boom" })).toThrow();
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("throws without toasting when toastOnError is false", () => {
    expect(() =>
      throwOnApiError({ message: "boom" }, { toastOnError: false }),
    ).toThrow();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("treats a not-found as a non-error when allowNotFound is set", () => {
    expect(() =>
      throwOnApiError(
        { error: { type: "api_not_found_error" } },
        { allowNotFound: true },
      ),
    ).not.toThrow();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("still throws on a not-found when allowNotFound is not set", () => {
    expect(() =>
      throwOnApiError({ error: { type: "api_not_found_error" } }),
    ).toThrow();
  });

  it("still throws on non-not-found errors even when allowNotFound is set", () => {
    expect(() =>
      throwOnApiError(
        { error: { type: "api_internal_error" } },
        { allowNotFound: true, toastOnError: false },
      ),
    ).toThrow();
  });
});

describe("handleApiError toast dedupe", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keys the toast by its message so repeated identical errors collapse", () => {
    const error = {
      error: {
        message: "You don't have permission to get schedule triggers.",
        type: "api_authorization_error",
      },
    };

    handleApiError(error);
    handleApiError(error);

    expect(toast.error).toHaveBeenCalledTimes(2);
    const [firstMessage, firstOptions] = vi.mocked(toast.error).mock.calls[0];
    const [secondMessage, secondOptions] = vi.mocked(toast.error).mock.calls[1];
    expect(firstOptions?.id).toBe(firstMessage);
    expect(secondOptions?.id).toBe(secondMessage);
    expect(firstOptions?.id).toBe(secondOptions?.id);
  });

  it("keeps distinct messages as distinct toasts", () => {
    handleApiError({ error: { message: "first failure" } });
    handleApiError({ error: { message: "second failure" } });

    const ids = vi
      .mocked(toast.error)
      .mock.calls.map(([, options]) => options?.id);
    expect(new Set(ids).size).toBe(2);
  });
});

describe("handleApiError exception reporting", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
    sessionConfirmation.set(true);
  });

  // The dynamic import of the reporting client resolves on the microtask queue.
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  it.each([
    "api_authentication_error",
    "api_authorization_error",
    "api_not_found_error",
    "api_validation_error",
    "api_conflict_error",
    // An upstream's refusal or failure, relayed as a 502/504.
    "unknown_api_error",
  ])("does not report an expected %s", async (type) => {
    handleApiError({ error: { message: "expected failure", type } });
    await flush();

    expect(captureException).not.toHaveBeenCalled();
    // Still surfaced to the user — it is expected, not hidden.
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("keeps a 401 quiet until a signed-in session is confirmed", async () => {
    // The optimistic shell of an expired cookie: the redirect is the answer.
    sessionConfirmation.set(false);
    handleApiError({
      error: { message: "sign in", type: "api_authentication_error" },
    });
    // Anything else still reaches the user.
    handleApiError({
      error: { message: "forbidden", type: "api_authorization_error" },
    });
    await flush();

    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalledWith("sign in", expect.anything());
  });

  it("does not report a shutting-down replica's refusal", async () => {
    handleApiError({
      error: {
        message: "Server is shutting down",
        type: "api_service_unavailable_error",
        internal_code: "server_draining",
      },
    });
    await flush();

    expect(captureException).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("does not report the backend still starting, and says so", async () => {
    // The placeholder server's answer while the API is not yet ready.
    handleApiError({ status: "starting" });
    await flush();

    expect(captureException).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(
      "The server is starting. Try again in a moment.",
      expect.anything(),
    );
  });

  it.each([
    [
      "a full database disk",
      "Database storage is full. Ask an administrator to free or expand it.",
      "database_storage_full",
    ],
    [
      "a database out of connections, which the backend reports",
      "Database connection limit reached. Ask an administrator to check database capacity.",
      "database_connection_limit",
    ],
  ])("does not report %s", async (_, message, internal_code) => {
    handleApiError({
      error: { message, type: "api_service_unavailable_error", internal_code },
    });
    await flush();

    expect(captureException).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "an HTML error page",
      "<!doctype html><html><head><title>502 - Bad Gateway</title></head></html>",
    ],
    [
      "a plain-text error",
      "upstream connect error or disconnect/reset before headers",
    ],
  ])("does not report %s from a proxy in front of the API", async (_, body) => {
    // What the SDK hands over when the error body is not JSON.
    handleApiError({ error: body });
    await flush();

    expect(captureException).not.toHaveBeenCalled();
    // Still surfaced to the user.
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("reports a service outage", async () => {
    handleApiError({
      error: {
        message: "Database unavailable",
        type: "api_service_unavailable_error",
      },
    });
    await flush();

    expect(captureException).toHaveBeenCalledTimes(1);
  });

  it("reports a server-side failure", async () => {
    handleApiError({
      error: { message: "boom", type: "api_internal_server_error" },
    });
    await flush();

    expect(captureException).toHaveBeenCalledTimes(1);
  });

  it("reports an error with no recognisable type", async () => {
    handleApiError(new Error("something unexpected"));
    await flush();

    expect(captureException).toHaveBeenCalledTimes(1);
  });
});

describe("getApiErrorMessage", () => {
  it("returns the server's descriptive message unchanged", () => {
    expect(
      getApiErrorMessage({
        error: {
          error: {
            message: "You don't have permission to upload project files.",
            type: "api_authorization_error",
          },
        },
      }),
    ).toBe("You don't have permission to upload project files.");
  });

  it("never surfaces a bare 'Forbidden' — humanizes it instead", () => {
    expect(
      getApiErrorMessage({
        error: {
          error: { message: "Forbidden", type: "api_authorization_error" },
        },
      }),
    ).toBe(
      "You don't have permission to perform this action. Contact your administrator if you need access.",
    );
  });

  it("falls back to the generic API message for empty errors", () => {
    expect(getApiErrorMessage({})).toBe("API request failed");
  });
});
