"use client";

import { DocsPage, getDocsUrl, SecretsManagerType } from "@archestra/shared";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ExternalDocsLink } from "@/components/external-docs-link";
import { PageLayout } from "@/components/page-layout";
import { SectionNav } from "@/components/section-nav";
import { SettingsValuesCurrentContext } from "@/components/settings/settings-block";
import { Badge } from "@/components/ui/badge";
import { useDisableInvitations } from "@/lib/config/config.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useOrganizationReadOnOpen } from "@/lib/organization.query";
import { useSecretsType } from "@/lib/secrets.query";
import { AgentsSubnav } from "./agents/_parts/agents-navigation";
import { AppearanceSubnav } from "./appearance/_components/appearance-navigation";
import { MessagingProvidersSubnav } from "./messaging-channels/_components/messaging-providers";
import { resolveSettingsSection, useSettingsTabs } from "./settings-tabs";

const PAGE_CONFIG: Record<
  string,
  { title: string; description: ReactNode; status?: ReactNode }
> = {
  "/settings/service-accounts": {
    title: "Service Accounts",
    description:
      "Organization-owned identities for automation. Each service account has roles and its own API keys for the platform API.",
  },
  "/settings/oauth-clients": {
    title: "OAuth Clients",
    description:
      "Register applications for MCP Gateway, A2A, and LLM Proxy. One client can access several APIs, as itself or for signed-in users.",
  },
  "/settings/agents": {
    title: "General",
    description:
      "The default model and agent, file uploads, and the channels agents answer on.",
  },
  "/settings/agents/runtimes": {
    title: "Runtimes",
    description: "The runtimes agents run in and the backend that hosts them.",
    status: <Badge variant="secondary">Beta</Badge>,
  },
  "/settings/messaging-channels": {
    title: "Messaging Channels",
    description: "Connect chat apps and choose where each agent answers.",
  },
  "/settings/apps": {
    title: "Apps",
    description: "How apps behave when an agent creates one.",
  },
  "/settings/guardrails": {
    title: "Guardrails",
    description: <GuardrailsDescription />,
  },
  "/settings/credentials": {
    title: "Credentials",
    description: <CredentialsDescription />,
  },
  "/settings/environments": {
    title: "Environments",
    description:
      "Manage deployment environments — namespaces, network egress, and access. Environments also isolate which tools and knowledge agents and gateways can use, and scope cost limits.",
  },
  "/settings/identity-providers": {
    title: "Identity Providers",
    description:
      "Configure SSO, linked downstream IdPs, and identity provider integrations.",
  },
  "/settings/knowledge": {
    title: "Knowledge",
    description:
      "Configure embedding, reranking, and knowledge system defaults.",
  },
  "/settings/connection": {
    title: "Connect Page",
    description:
      "Configure the connect page: which clients it offers, the defaults it pre-selects, and the base URLs it hands out.",
  },
  "/settings/llm": {
    title: "LLM",
    description: "Configure model providers and default cost limits.",
  },
  "/settings/mcp": {
    title: "MCP",
    description: "Configure how MCP servers are added and managed.",
  },
  "/settings/skills": {
    title: "Skills",
    description: "Configure how skills are discovered and added.",
  },
  "/settings/appearance": {
    title: "Appearance",
    description:
      "Customize your organization's branding — logos, favicon, theme, and site-wide notifications.",
  },
  "/settings/auth": {
    title: "Auth",
    description:
      "Authentication policies — token and session lifetimes, two-factor enforcement, and the default roles for new users.",
  },
  "/settings/roles": {
    title: "Roles",
    description: (
      <>
        Manage built-in and custom roles and what they allow. People who sign up
        with email and password, or join through ChatOps, get the default role.
        You can change it in{" "}
        <Link
          href="/settings/auth"
          className="font-medium underline underline-offset-4"
        >
          Settings → Auth
        </Link>
        .
      </>
    ),
  },
  "/settings/secrets": {
    title: "Secrets",
    description: "Manage organization secrets and secure configuration.",
  },
  "/settings/teams": {
    title: "Teams",
    description:
      "Manage teams and their access to resources across the platform.",
  },
  "/settings/users": {
    title: "Users",
    description: <UsersDescription />,
  },
};

/**
 * The invitations half of this page only exists when the deployment allows
 * invitations at all (`ARCHESTRA_AUTH_DISABLE_INVITATIONS`), so the blurb
 * stops promising it when the tab and the invite button are hidden.
 */
function UsersDescription() {
  const disableInvitations = useDisableInvitations();
  return disableInvitations === false
    ? "Manage users, their roles, and user invitations."
    : "Manage users and their roles.";
}

export type SettingsPageHeader = {
  title: React.ReactNode;
  /** Browser tab title, when `title` is composed markup rather than a string. */
  documentTitle?: string;
  description?: React.ReactNode;
  /** The record's own mark, drawn beside the title as on a detail page. */
  icon?: React.ReactNode;
  backLink?: React.ReactNode;
  status?: React.ReactNode;
  /**
   * Secondary tabs under the header, for a record with more facets than one
   * screen should carry at once. The same bar the agent, MCP gateway and MCP
   * server detail pages use, reached from here because a settings page does
   * not render its own {@link PageLayout} - this layout does.
   *
   * Only a record page has any use for it. The section list on the left is
   * how you move between settings pages; these move within one.
   */
  tabs?: React.ComponentProps<typeof PageLayout>["tabs"];
};

type ScopedSettingsSlot<T> = {
  owner: symbol;
  pathname: string;
  value: T;
} | null;

type SettingsLayoutContextType = {
  setActionButton: (
    owner: symbol,
    pathname: string,
    node: React.ReactNode,
  ) => void;
  setPageHeader: (
    owner: symbol,
    pathname: string,
    header: SettingsPageHeader | null,
  ) => void;
};

const SettingsLayoutContext = createContext<SettingsLayoutContextType>({
  setActionButton: () => {},
  setPageHeader: () => {},
});

export function useSetSettingsAction() {
  const { setActionButton } = useContext(SettingsLayoutContext);
  const pathname = usePathname();
  const ownerRef = useRef<symbol | null>(null);
  if (ownerRef.current === null) {
    ownerRef.current = Symbol("settings-action");
  }
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;
  const currentRef = useRef<{ active: boolean; value: React.ReactNode }>({
    active: false,
    value: null,
  });

  useLayoutEffect(() => {
    if (ownerRef.current && currentRef.current.active) {
      setActionButton(ownerRef.current, pathname, currentRef.current.value);
    }
  }, [pathname, setActionButton]);

  return useCallback(
    (node: React.ReactNode) => {
      currentRef.current = {
        active: node !== null && node !== undefined,
        value: node,
      };
      if (ownerRef.current) {
        setActionButton(ownerRef.current, pathnameRef.current, node);
      }
    },
    [setActionButton],
  );
}

/**
 * Lets a settings page replace the header this layout would otherwise derive
 * from the pathname. A record page needs to say *which* record you are on, and
 * `PAGE_CONFIG` is keyed by route, so without this the detail pages under
 * `/settings/*` inherit their list's title and never name their subject.
 *
 * Call it from an effect and clear it on unmount, the way `setActionButton` is
 * used, so the header does not outlive the page that set it.
 */
export function useSetSettingsPageHeader() {
  const { setPageHeader } = useContext(SettingsLayoutContext);
  const pathname = usePathname();
  const ownerRef = useRef<symbol | null>(null);
  if (ownerRef.current === null) {
    ownerRef.current = Symbol("settings-page-header");
  }
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;
  const currentRef = useRef<SettingsPageHeader | null>(null);

  useLayoutEffect(() => {
    if (ownerRef.current && currentRef.current !== null) {
      setPageHeader(ownerRef.current, pathname, currentRef.current);
    }
  }, [pathname, setPageHeader]);

  return useCallback(
    (header: SettingsPageHeader | null) => {
      currentRef.current = header;
      if (ownerRef.current) {
        setPageHeader(ownerRef.current, pathnameRef.current, header);
      }
    },
    [setPageHeader],
  );
}

export default function SettingsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const valuesCurrent = useOrganizationReadOnOpen(usePathname());
  return (
    <SettingsValuesCurrentContext.Provider value={valuesCurrent}>
      <SettingsPageFrame>{children}</SettingsPageFrame>
    </SettingsValuesCurrentContext.Provider>
  );
}

function SettingsPageFrame({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const tabs = useSettingsTabs();
  const [actionSlot, setActionSlot] =
    useState<ScopedSettingsSlot<React.ReactNode>>(null);
  const [headerSlot, setHeaderSlot] =
    useState<ScopedSettingsSlot<SettingsPageHeader>>(null);

  const setActionButton = useCallback(
    (owner: symbol, slotPathname: string, node: React.ReactNode) => {
      setActionSlot((prev) => {
        if (node === null || node === undefined) {
          return prev?.owner === owner ? null : prev;
        }
        return { owner, pathname: slotPathname, value: node };
      });
    },
    [],
  );

  const setPageHeader = useCallback(
    (
      owner: symbol,
      slotPathname: string,
      header: SettingsPageHeader | null,
    ) => {
      setHeaderSlot((prev) => {
        if (header === null) {
          return prev?.owner === owner ? null : prev;
        }
        return { owner, pathname: slotPathname, value: header };
      });
    },
    [],
  );

  const actionButton =
    actionSlot?.pathname === pathname ? actionSlot.value : null;
  const pageHeader =
    headerSlot?.pathname === pathname ? headerSlot.value : null;

  // Route-derived default. A record page overrides it via `setPageHeader` once
  // it knows its subject; until then the prefix match keeps a detail page
  // under a section reading as that section rather than as bare "Settings".
  const sectionHref = resolveSettingsSection(pathname, tabs);
  // A section's own pages (Agents → Runtimes, say) have their own header. So
  // does a route the section list leaves out here (Secrets without Vault): a
  // bookmark or a typed address still lands on it, and it is named as itself.
  const config = PAGE_CONFIG[pathname] ??
    PAGE_CONFIG[sectionHref] ?? {
      title: "Settings",
      description: "Configure your platform, teams, and integrations.",
    };

  const contextValue = useMemo(
    () => ({ setActionButton, setPageHeader }),
    [setActionButton, setPageHeader],
  );

  // A record's own page (a role, say) is read and edited like any other
  // detail page: the content centred at the wizard width, with the back link
  // as the way out. The section list is for moving between settings pages,
  // and this is not one of them. Decided from the path, so the page does not
  // first draw with the list and then lose it.
  if (isSettingsRecordPath(pathname)) {
    return (
      <SettingsLayoutContext.Provider value={contextValue}>
        <PageLayout
          maxWidth="wizard"
          minWidth="phone"
          contentOverflowX="clip"
          title={pageHeader?.title ?? config.title}
          documentTitle={pageHeader?.documentTitle}
          description={pageHeader?.description}
          icon={pageHeader?.icon}
          backLink={pageHeader?.backLink}
          status={pageHeader?.status ?? config.status}
          tabs={pageHeader?.tabs}
          mobileVisibleCount={pageHeader?.tabs?.length}
          actionButton={actionButton}
        >
          {children}
        </PageLayout>
      </SettingsLayoutContext.Provider>
    );
  }

  return (
    <SettingsLayoutContext.Provider value={contextValue}>
      <PageLayout
        title={pageHeader?.title ?? config.title}
        documentTitle={pageHeader?.documentTitle}
        description={pageHeader ? pageHeader.description : config.description}
        icon={pageHeader?.icon}
        backLink={pageHeader?.backLink}
        status={pageHeader?.status ?? config.status}
        tabs={pageHeader?.tabs}
        // Every tab stays on the row rather than collapsing into an overflow
        // popover: a record page here carries a handful of facets, not the
        // sixteen the section list holds.
        mobileVisibleCount={pageHeader?.tabs?.length}
        actionButton={actionButton}
      >
        {/* The section list sits beside the content rather than as a tab row
            above it: at sixteen entries the row scrolled sideways, so the
            settings you were not already looking at were off-screen. Below
            `lg` it is one button, 8px under the header: PageLayout pads the
            content 16px on phones and 24px from `sm`, so the pull-up follows
            suit.

            From `lg` the list sticks where it starts, 24px under the page
            header, and fits between the header and the version line under
            the page (6rem: the 24px above and below the list, and the 48px
            version line). Taller, it would make even a short page scroll, and
            scrolling over it would carry on into the page once the list hit
            its end, sliding it under the header and moving the footer. */}
        <div className="-mt-2 grid items-start gap-2 sm:-mt-4 lg:mt-0 lg:gap-6 lg:grid-cols-[220px_minmax(0,1fr)]">
          <div className="min-w-0 lg:sticky lg:top-[calc(var(--page-header-height)_+_1.5rem)] lg:max-h-[calc(var(--page-scroll-height,100dvh)_-_var(--page-header-height)_-_6rem)] lg:overflow-y-auto lg:overscroll-contain lg:rounded-lg scrollbar-sidebar">
            <SectionNav
              label="Settings sections"
              items={tabs.map((tab) =>
                tab.href === "/settings/messaging-channels"
                  ? { ...tab, subnav: <MessagingProvidersSubnav /> }
                  : tab.href === "/settings/appearance"
                    ? { ...tab, subnav: <AppearanceSubnav /> }
                    : tab.href === "/settings/agents"
                      ? { ...tab, subnav: <AgentsSubnav /> }
                      : tab,
              )}
              activeHref={sectionHref}
            />
          </div>
          <div className="min-w-0">{children}</div>
        </div>
      </PageLayout>
    </SettingsLayoutContext.Provider>
  );
}

/** The pages that stand for one record rather than for a settings section. */
function isSettingsRecordPath(pathname: string) {
  return SETTINGS_RECORD_PATHS.some((pattern) => pattern.test(pathname));
}

const SETTINGS_RECORD_PATHS = [/^\/settings\/roles\/[^/]+/];

function GuardrailsDescription() {
  const appName = useAppName();
  return (
    <>
      {`How ${appName} enforces your `}
      <ExternalDocsLink
        href="https://www.openappa.com"
        showIcon={false}
        className="text-primary underline underline-offset-2 hover:text-primary/80"
      >
        OpenAPPA
      </ExternalDocsLink>{" "}
      policy on tool calls, and where the policy lives.
    </>
  );
}

function CredentialsDescription() {
  const { data: secretsType } = useSecretsType();
  return (
    <>
      Save credentials once and reuse them across agents, MCP servers, skills,
      and knowledge. Each user connects their own personal value; organization
      credentials share one value.{" "}
      {secretsType && (
        <span>
          {secretsType.type === SecretsManagerType.BYOS_VAULT
            ? "Values reference your external Vault. "
            : secretsType.type === SecretsManagerType.Vault
              ? "Values are stored in Vault. "
              : "Values are encrypted in the database. "}
        </span>
      )}
      <ExternalDocsLink href={getDocsUrl(DocsPage.PlatformCredentials)}>
        Learn more
      </ExternalDocsLink>
    </>
  );
}
