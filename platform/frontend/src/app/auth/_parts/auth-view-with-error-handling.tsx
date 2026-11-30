"use client";

import {
  DocsPage,
  E2eTestId,
  GITHUB_REPO_NEW_ISSUE_URL,
} from "@archestra/shared";
import { zodResolver } from "@hookform/resolvers/zod";
import {
  AlertCircle,
  ExternalLink,
  KeyRound,
  Loader2,
  LockKeyhole,
  ShieldAlert,
  XCircle,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { ExternalDocsLink } from "@/components/external-docs-link";
import { LoadingState } from "@/components/loading";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { useSignInWithEmailMutation } from "@/lib/auth/account.query";
import { usePublicIdentityProviders } from "@/lib/auth/identity-provider-read.query";
import {
  clearSsoSignInAttempt,
  hasSsoSignInAttempt,
} from "@/lib/auth/sso-sign-in-attempt";
import {
  usePublicConfig,
  usePublicEnterpriseCoreActive,
} from "@/lib/config/config.query";
import { getFrontendDocsUrl } from "@/lib/docs/docs";
import dynamic from "@/lib/dynamic";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useSearchParams } from "@/lib/navigation";
import {
  RequirePendingTwoFactorChallenge,
  RequireSession,
} from "./auth-route-guard";
import { RecoverAccountView } from "./recover-account-view";
import { SignOutWithIdpLogout } from "./sign-out-with-idp-logout";
import { TwoFactorSetupView } from "./two-factor-setup-view";
import { TwoFactorView } from "./two-factor-view";

const IdentityProviderSelector = dynamic(() =>
  // oxlint-disable-next-line no-restricted-imports -- dual-licensed at request time
  import("@/components/identity-provider-selector.ee").then((m) => ({
    default: m.IdentityProviderSelector,
  })),
);

/**
 * Map of SSO error codes to user-friendly messages.
 * These errors come from Better Auth's SSO plugin as query parameters.
 */
const SSO_ERROR_MESSAGES: Record<string, { title: string; message: string }> = {
  account_not_linked: {
    title: "Account Not Linked",
    message:
      "Your SSO account could not be linked to an existing account. Please contact your administrator to verify the SSO provider configuration.",
  },
  "account not linked": {
    title: "Account Not Linked",
    message:
      "Your SSO account could not be linked to an existing account. Please contact your administrator to verify the SSO provider configuration.",
  },
  account_deactivated: {
    title: "Account Deactivated",
    message:
      "Your account was deactivated in your identity provider. Contact your administrator.",
  },
  sso_subject_conflict: {
    title: "Account Belongs to Someone Else",
    message:
      "Your email is already used by another person's account. Ask your administrator to remove the previous account, then sign in again.",
  },
  invalid_provider: {
    title: "SSO Provider Error",
    message:
      "There was a problem with the SSO provider configuration. Please contact your administrator to verify the SSO settings.",
  },
  invalid_state: {
    title: "Invalid Session State",
    message:
      "Your authentication session has expired or is invalid. Please try signing in again.",
  },
  access_denied: {
    title: "Access Denied",
    message:
      "Access was denied by the identity provider. You may not have permission to access this application.",
  },
  invalid_request: {
    title: "Invalid Request",
    message:
      "The authentication request was invalid. Please try signing in again.",
  },
  unauthorized_client: {
    title: "Unauthorized Client",
    message:
      "This application is not authorized to use the identity provider. Please contact your administrator.",
  },
  unsupported_response_type: {
    title: "Configuration Error",
    message:
      "The SSO provider configuration is incorrect. Please contact your administrator.",
  },
  invalid_scope: {
    title: "Invalid Scope",
    message:
      "The requested permissions are not valid. Please contact your administrator.",
  },
  server_error: {
    title: "Server Error",
    message:
      "The identity provider encountered an error. Please try again later.",
  },
  temporarily_unavailable: {
    title: "Service Unavailable",
    message:
      "The identity provider is temporarily unavailable. Please try again later.",
  },
  login_required: {
    title: "Login Required",
    message: "You need to authenticate with the identity provider first.",
  },
  consent_required: {
    title: "Consent Required",
    message:
      "Additional consent is required to complete the sign-in. Please try again and grant the required permissions.",
  },
  interaction_required: {
    title: "Interaction Required",
    message:
      "Additional interaction with the identity provider is required. Please try again.",
  },
};

const GENERIC_SSO_SIGN_IN_FAILED = {
  title: "Sign-In Failed",
  message:
    "Single sign-on could not be completed. Please try again or contact your administrator.",
};

const SignInFormSchema = z.object({
  email: z.string().email("Enter a valid email address"),
  password: z.string().min(1, "Password is required"),
});

type SignInFormValues = z.infer<typeof SignInFormSchema>;

interface AuthViewWithErrorHandlingProps {
  path: string;
  callbackURL?: string;
}

export function AuthViewWithErrorHandling({
  path,
  callbackURL,
}: AuthViewWithErrorHandlingProps) {
  const appName = useAppName();
  // Pre-auth surface — read enterprise flag from the public config endpoint.
  const enterpriseCoreActive = usePublicEnterpriseCoreActive() === true;
  const searchParams = useSearchParams();
  const [serverError, setServerError] = useState(false);
  const [originError, setOriginError] = useState<string | null>(null);
  const [ssoError, setSsoError] = useState<{
    title: string;
    message: string;
  } | null>(null);
  const { data: publicConfig, isLoading: isLoadingPublicConfig } =
    usePublicConfig();
  const { data: identityProvidersData, isLoading: isLoadingIdentityProviders } =
    usePublicIdentityProviders();

  const isBasicAuthDisabled = publicConfig?.disableBasicAuth ?? false;
  // Extract providers array - data can be null or an array of providers
  const identityProviders = Array.isArray(identityProvidersData)
    ? identityProvidersData
    : [];
  const hasIdentityProviders = identityProviders.length > 0;

  // Check for SSO error in query params
  useEffect(() => {
    const errorParam = searchParams.get("error");
    const errorDescription = searchParams.get("error_description");

    if (errorParam) {
      const decodedError = decodeURIComponent(errorParam).toLowerCase();
      const errorInfo =
        SSO_ERROR_MESSAGES[decodedError] ||
        SSO_ERROR_MESSAGES[errorParam.toLowerCase()];

      if (errorInfo) {
        setSsoError(errorInfo);
      } else {
        // Generic fallback for unknown errors
        // Include error_description if available for more context
        const decodedDescription = errorDescription
          ? decodeURIComponent(errorDescription).replace(/_/g, " ")
          : null;

        setSsoError({
          title: "Sign-In Failed",
          message: decodedDescription
            ? `An error occurred during sign-in: ${decodedDescription}. Please try again or contact your administrator.`
            : `An error occurred during sign-in: ${decodeURIComponent(errorParam)}. Please try again or contact your administrator.`,
        });
      }
      return;
    }

    if (path === "sign-in" && hasSsoSignInAttempt()) {
      setSsoError(GENERIC_SSO_SIGN_IN_FAILED);
      clearSsoSignInAttempt();
    }
  }, [path, searchParams]);

  useEffect(() => {
    // Intercept fetch to detect 500 errors from auth endpoints
    const originalFetch = window.fetch;
    window.fetch = async (...args) => {
      try {
        const response = await originalFetch(...args);
        const url =
          typeof args[0] === "string" ? args[0] : (args[0] as Request)?.url;

        const isAuthEndpoint = url?.includes("/api/auth/sign-in");

        // Check for 403 "Invalid origin" errors
        if (isAuthEndpoint && response.status === 403) {
          try {
            const cloned = response.clone();
            const body = await cloned.json();
            if (
              typeof body?.message === "string" &&
              (body.message.includes("Invalid origin") ||
                body.message.includes("not trusted"))
            ) {
              setOriginError(window.location.origin);
            }
          } catch {
            // Ignore parse errors
          }
        }

        // Check if this is a sign-in/sign-up request and if it's a server error
        // Only show error for actual auth attempts, not status checks
        if (isAuthEndpoint && response.status >= 500) {
          console.error(
            `Server error (${response.status}) from auth endpoint:`,
            url,
          );
          setServerError(true);
        }

        return response;
      } catch (error) {
        // Network errors or other fetch failures for auth endpoints
        const url =
          typeof args[0] === "string" ? args[0] : (args[0] as Request)?.url;
        if (url?.includes("/api/auth/sign-in")) {
          console.error("Network error from auth endpoint:", url, error);
          setServerError(true);
        }
        throw error;
      }
    };

    return () => {
      window.fetch = originalFetch;
    };
  }, []);

  if (path === "sign-out") {
    return <SignOutWithIdpLogout />;
  }

  if (path === "two-factor") {
    return (
      <RequirePendingTwoFactorChallenge>
        <TwoFactorView />
      </RequirePendingTwoFactorChallenge>
    );
  }

  if (path === "two-factor-setup") {
    return (
      <RequireSession>
        <TwoFactorSetupView />
      </RequireSession>
    );
  }

  if (path === "recover-account") {
    return (
      <RequirePendingTwoFactorChallenge>
        <RecoverAccountView />
      </RequirePendingTwoFactorChallenge>
    );
  }

  // Only sign-in remains: sign-up is handled upstream (blocked without an
  // invitation, redirected to /auth/sign-up-with-invitation with one).
  const isSignInPage = path === "sign-in";

  // Both of these wait on a query that decides what goes *inside* the card —
  // the password form, or the identity-provider list. Returning a bare
  // indicator threw the card away to do it, collapsing a ~314px card to a
  // ~96px box and, in a vertically centred column, moving the logo and
  // everything else with it. The card is the one part that is known before
  // either query answers, so it stays: only its contents wait.
  if (
    isSignInPage &&
    (isLoadingPublicConfig ||
      (isBasicAuthDisabled && isLoadingIdentityProviders))
  ) {
    return <SignInCardShell />;
  }

  // When basic auth is disabled and no SSO providers are configured, show a message
  if (isBasicAuthDisabled && !hasIdentityProviders && isSignInPage) {
    return (
      <Card className="max-w-md w-full">
        <CardHeader className="text-center">
          <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-muted">
            <KeyRound className="h-6 w-6 text-muted-foreground" />
          </div>
          <CardTitle>Authentication Required</CardTitle>
          <CardDescription>
            Basic authentication has been disabled for this instance.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm text-muted-foreground text-center">
            Please contact your administrator to configure an SSO provider for
            authentication.
          </p>
        </CardContent>
      </Card>
    );
  }

  const ssoErrorAlert = ssoError && isSignInPage && (
    <Alert className="mb-4 border-amber-200 bg-amber-50 dark:border-amber-900 dark:bg-amber-950">
      <XCircle className="h-4 w-4 text-amber-600 dark:text-amber-400" />
      <AlertTitle className="text-amber-900 dark:text-amber-100">
        {ssoError.title}
      </AlertTitle>
      <AlertDescription className="text-amber-700 dark:text-amber-300">
        <p className="text-sm">{ssoError.message}</p>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            setSsoError(null);
            clearSsoSignInAttempt();
            // Clear the error params from URL without page reload
            const url = new URL(window.location.href);
            url.searchParams.delete("error");
            url.searchParams.delete("error_description");
            window.history.replaceState({}, "", url.toString());
          }}
          className="mt-2 hover:bg-amber-100 dark:hover:bg-amber-900"
        >
          Dismiss
        </Button>
      </AlertDescription>
    </Alert>
  );

  // When basic auth is disabled but SSO providers exist, show SSO in a card
  if (
    isBasicAuthDisabled &&
    hasIdentityProviders &&
    isSignInPage &&
    enterpriseCoreActive
  ) {
    return (
      <div className="w-full max-w-md space-y-4">
        {ssoErrorAlert}
        <Card className="w-full">
          <CardHeader>
            <CardTitle>Sign In</CardTitle>
            <CardDescription>
              Sign in to your account using single sign-on
            </CardDescription>
          </CardHeader>
          <CardContent>
            <IdentityProviderSelector
              showDivider={false}
              callbackURL={callbackURL}
            />
          </CardContent>
        </Card>
      </div>
    );
  }

  const originErrorAlert = originError && isSignInPage && (
    <Alert className="mb-4 w-full border-amber-200 bg-amber-50 dark:border-amber-900 dark:bg-amber-950">
      <ShieldAlert className="h-4 w-4 text-amber-600 dark:text-amber-400" />
      <AlertTitle className="text-amber-900 dark:text-amber-100">
        Origin Not Allowed
      </AlertTitle>
      <AlertDescription className="text-amber-700 dark:text-amber-300">
        <p className="text-sm mb-2">
          You are accessing {appName} from{" "}
          <code className="break-all">{originError}</code>, which is not in the
          list of trusted origins.
        </p>
        <p className="text-sm mb-2">
          To fix this, set the environment variable:
        </p>
        <pre className="text-xs bg-amber-100 dark:bg-amber-900 p-2 rounded mb-2 overflow-x-auto">
          ARCHESTRA_FRONTEND_URL={originError}
        </pre>
        <p className="text-sm">
          For multiple origins, use{" "}
          <code className="break-all">
            ARCHESTRA_AUTH_ADDITIONAL_TRUSTED_ORIGINS
          </code>
          .
        </p>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setOriginError(null)}
          className="mt-2 hover:bg-amber-100 dark:hover:bg-amber-900"
        >
          Dismiss
        </Button>
      </AlertDescription>
    </Alert>
  );

  return (
    <>
      {ssoErrorAlert}
      {originErrorAlert}
      {serverError && isSignInPage && (
        <Alert className="mb-4 border-red-200 bg-red-50 dark:border-red-900 dark:bg-red-950 max-w-sm">
          <AlertCircle className="h-4 w-4 text-red-600 dark:text-red-400" />
          <AlertTitle className="text-red-900 dark:text-red-100">
            Server Error Occurred
          </AlertTitle>
          <AlertDescription className="space-y-3">
            <div className="space-y-2">
              <p className="text-sm font-medium text-red-700 dark:text-red-300">
                Please help us fix this issue:
              </p>
              <ol className="list-decimal list-inside space-y-1 text-sm text-red-700 dark:text-red-300">
                <li>
                  Collect the backend logs from your terminal or Docker
                  container
                </li>
                <li>
                  File a bug report on our GitHub repository with the error
                  details
                </li>
              </ol>
            </div>
            <div className="flex gap-2 pt-2">
              <Button
                size="sm"
                variant="outline"
                className="border-red-300 hover:bg-red-100 dark:border-red-700 dark:hover:bg-red-900"
                asChild
              >
                <a
                  href={GITHUB_REPO_NEW_ISSUE_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center"
                >
                  <ExternalLink className="mr-2 h-3 w-3" />
                  Report on GitHub
                </a>
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setServerError(false)}
                className="hover:bg-red-100 dark:hover:bg-red-900"
              >
                Dismiss
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}
      <div className="space-y-4">
        {!isBasicAuthDisabled && isSignInPage && (
          <SignInView callbackURL={callbackURL} />
        )}
        {isSignInPage && enterpriseCoreActive && (
          <IdentityProviderSelector
            showDivider={!isBasicAuthDisabled}
            callbackURL={callbackURL}
          />
        )}
      </div>
    </>
  );
}

/**
 * Number of consecutive failed sign-in attempts after which the password-reset
 * hint is surfaced over the form. Archestra has no self-service reset, so a user
 * who keeps failing needs an operator to run the reset CLI — point them at it.
 */
const FAILED_ATTEMPTS_BEFORE_RESET_HINT = 3;

function SignInView({ callbackURL }: { callbackURL?: string }) {
  const signIn = useSignInWithEmailMutation();
  const [failedAttempts, setFailedAttempts] = useState(0);
  const docsUrl = getFrontendDocsUrl(
    DocsPage.PlatformResetUserPassword,
    "reset-a-password-from-the-cli",
  );
  const signInForm = useForm<SignInFormValues>({
    resolver: zodResolver(SignInFormSchema),
    defaultValues: {
      email: "",
      password: "",
    },
  });

  async function onSignIn(values: SignInFormValues) {
    const result = await signIn.mutateAsync({
      email: values.email,
      password: values.password,
      callbackURL,
    });

    // A null result is a failed attempt (wrong credentials, etc.); count
    // consecutive failures and reset the streak on any success.
    if (!result) {
      setFailedAttempts((attempts) => attempts + 1);
      return;
    }
    setFailedAttempts(0);

    if (result.twoFactorRedirect) {
      // Forward only the computed callback target, not the raw query string,
      // so the two-factor view completes the original navigation after
      // verification without inheriting attacker-supplied params.
      redirectAfterSignIn(
        callbackURL
          ? `/auth/two-factor?redirectTo=${encodeURIComponent(callbackURL)}`
          : "/auth/two-factor",
      );
      return;
    }

    redirectAfterSignIn(result.redirectUrl);
  }

  const showResetHint = failedAttempts >= FAILED_ATTEMPTS_BEFORE_RESET_HINT;

  return (
    <>
      {showResetHint && (
        <Alert className="mb-4 border-amber-200 bg-amber-50 dark:border-amber-900 dark:bg-amber-950">
          <LockKeyhole className="h-4 w-4 text-amber-600 dark:text-amber-400" />
          <AlertTitle className="text-amber-900 dark:text-amber-100">
            Forgot your password?
          </AlertTitle>
          <AlertDescription className="text-amber-700 dark:text-amber-300">
            {/* There is no self-service reset flow (no email provider). An
                operator with shell access resets any user's password via the
                reset-user-password CLI, documented on the Password Reset page. */}
            {docsUrl ? (
              <ExternalDocsLink
                href={docsUrl}
                className="text-amber-800 dark:text-amber-200"
              >
                Learn how to reset admin password.
              </ExternalDocsLink>
            ) : (
              <span>Ask your administrator to reset it.</span>
            )}
          </AlertDescription>
        </Alert>
      )}
      <Card className="w-full">
        <CardHeader>
          <CardTitle className="text-xl">Sign In</CardTitle>
          <CardDescription>
            Enter your email below to sign in to your account
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Form {...signInForm}>
            <form
              className="space-y-4"
              onSubmit={signInForm.handleSubmit(onSignIn)}
            >
              <FormField
                control={signInForm.control}
                name="email"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Email</FormLabel>
                    <FormControl>
                      <Input
                        type="email"
                        inputMode="email"
                        autoComplete="email"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        disabled={signIn.isPending}
                        {...field}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={signInForm.control}
                name="password"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Password</FormLabel>
                    <FormControl>
                      <Input
                        type="password"
                        autoComplete="current-password"
                        disabled={signIn.isPending}
                        {...field}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <Button
                type="submit"
                className="w-full"
                disabled={signIn.isPending}
                data-testid={E2eTestId.SignInSubmitButton}
              >
                {signIn.isPending && (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                )}
                <span>Sign In</span>
              </Button>
            </form>
          </Form>
        </CardContent>
      </Card>
    </>
  );
}

/**
 * The sign-in card with its contents still on the way.
 *
 * It carries the real card's header, because the title and description are
 * true before any query answers — what is unknown is only whether the body is
 * a password form or a list of identity providers. The body reserves roughly
 * the height of the email/password/submit stack it is standing in for, so the
 * card does not resize under the person reading it when the answer lands.
 */
function SignInCardShell() {
  return (
    <Card className="w-full">
      <CardHeader>
        <CardTitle className="text-xl">Sign In</CardTitle>
        <CardDescription>
          Enter your email below to sign in to your account
        </CardDescription>
      </CardHeader>
      <CardContent>
        <LoadingState
          label="Loading sign-in…"
          variant="fill"
          className="min-h-[188px]"
        />
      </CardContent>
    </Card>
  );
}

function redirectAfterSignIn(url: string) {
  window.location.href = url;
}
