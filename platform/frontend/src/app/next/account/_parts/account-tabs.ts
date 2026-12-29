import { useAccountCredentialsAccess } from "@/app/account/_parts/use-account-credentials-access";
import type { PageTabsProps } from "@/components/kit/tabs";

export const ACCOUNT_TITLE = "Personal Settings";
export const ACCOUNT_HREF = "/next/account";
export const ACCOUNT_CREDENTIALS_HREF = "/next/account/credentials";
export const ACCOUNT_API_KEYS_HREF = "/next/account/api-keys";
export const ACCOUNT_SESSIONS_HREF = "/next/account/sessions";

type AccountTab = "overview" | "credentials" | "api-keys" | "sessions";

/**
 * Personal Settings' pages for the page bar: Overview (who you are, how you
 * sign in, what you can do), then the lists that are yours. Credentials is
 * left out for a reader who uses Settings → Credentials instead, or who can't
 * read credentials (`useAccountCredentialsAccess`).
 */
export function useAccountPageTabs(value: AccountTab): PageTabsProps {
  const { hasTab: hasCredentialsTab } = useAccountCredentialsAccess();
  return {
    "aria-label": ACCOUNT_TITLE,
    value,
    items: [
      { value: "overview", label: "Overview", href: ACCOUNT_HREF },
      ...(hasCredentialsTab === false
        ? []
        : [
            {
              value: "credentials",
              label: "Credentials",
              href: ACCOUNT_CREDENTIALS_HREF,
            },
          ]),
      { value: "api-keys", label: "API Keys", href: ACCOUNT_API_KEYS_HREF },
      { value: "sessions", label: "Sessions", href: ACCOUNT_SESSIONS_HREF },
    ],
  };
}
