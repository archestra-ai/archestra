"use client";

import { DocsPage, getDocsUrl, SecretsManagerType } from "@archestra/shared";
import type { ReactNode } from "react";
import { createContext, useContext, useMemo, useState } from "react";
import { ExternalDocsLink } from "@/components/external-docs-link";
import Link from "@/components/link";
import { PageLayout } from "@/components/page-layout";
import { SectionNav } from "@/components/section-nav";
import { Badge } from "@/components/ui/badge";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { usePathname } from "@/lib/navigation";
import { nextPages } from "@/lib/next-pages";
import { useSecretsType } from "@/lib/secrets.query";
import {
  SettingsBreadcrumb,
  type SettingsBreadcrumbItem,
} from "./_parts/settings-breadcrumb";
import { AgentsSubnav } from "./agents/_parts/agents-navigation";
import { AppearanceSubnav } from "./appearance/_parts/appearance-navigation";
import { IdentityProviderPagesSubnav } from "./identity-providers/_parts/identity-provider-pages";
import { MessagingProvidersSubnav } from "./messaging-channels/_parts/messaging-providers";
import { resolveSettingsSection, useSettingsTabs } from "./settings-tabs";
import { useCanManageInvitations } from "./users/use-can-manage-invitations";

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
      "The default model and agent, browser access, and the channels agents answer on.",
  },
  "/settings/agents/runtimes": {
    title: "Runtimes",
    description:
      "The runtimes agents run in, their compute tiers, and the backend that hosts them.",
    status: <Badge variant="secondary">Beta</Badge>,
  },
  "/settings/messaging-channels": {
    title: "Messaging Channels",
    description: "Connect chat apps and choose where each agent answers.",
  },
  "/settings/files": {
    title: "Files",
    description:
      "Whether people can upload files in chat, and where uploaded, knowledge base, and room files are stored.",
  },
  "/settings/apps": {
    title: "Apps",
    description: "How apps behave when an agent creates one.",
  },
  "/settings/guardrails": {
    title: "Guardrails",
    description: <GuardrailsDescription />,
  },
  "/settings/blob-providers": {
    title: "Blob Providers",
    description: <BlobProvidersDescription />,
  },
  "/settings/credentials": {
    title: "Credentials",
    description: <CredentialsDescription />,
  },
  "/settings/environments": {
    title: "Environments",
    description:
      "Manage deployment environments — where servers run, network egress, and access. Environments also isolate which tools and knowledge agents and gateways can use, and scope cost limits.",
  },
  "/settings/identity-providers": {
    title: "Single Sign-On",
    description:
      "Configure SSO, linked downstream IdPs, and identity provider integrations.",
  },
  "/settings/identity-providers/workload-identity": {
    title: "Workload Identity",
    description:
      "The token issuers whose CI jobs, clusters, and agents may sign in as a service account or OAuth client without a secret.",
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
    description: "Configure model providers and LLM proxy access.",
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
    description: <RolesDescription />,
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
 * The link opens the built-in roles reference, a dialog the enterprise roles
 * page renders; without that feature there is nothing for it to open.
 */
function RolesDescription() {
  const enterprise = useEnterpriseFeature("core");
  return (
    <>
      <span>Custom roles, for access the built-in roles don't cover.</span>
      {enterprise && (
        <>
          {" "}
          <Link
            href="/settings/roles?role=admin"
            scroll={false}
            className="font-medium underline underline-offset-4"
          >
            View built-in roles
          </Link>
        </>
      )}
    </>
  );
}

function UsersDescription() {
  return useCanManageInvitations()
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
  /**
   * A record page's trail after its section: the record, then the view of it
   * when the page is not the record's own ("Edit"). The layout puts "Settings"
   * and the section's list in front. Leave it out until the record has loaded.
   */
  breadcrumb?: SettingsBreadcrumbItem[];
  status?: React.ReactNode;
  /**
   * Secondary tabs under the header, for a record with more facets than one
   * screen should carry at once. The same bar the agent, MCP gateway and MCP
   * server detail pages use, reached from here because a settings page does
   * not render its own {@link PageLayout} - this layout does.
   *
   * Only a record page has any use for it. The sidebar's Settings list is
   * how you move between settings pages; these move within one.
   */
  tabs?: React.ComponentProps<typeof PageLayout>["tabs"];
};

type SettingsLayoutContextType = {
  setActionButton: (node: React.ReactNode) => void;
  setPageHeader: (header: SettingsPageHeader | null) => void;
};

const SettingsLayoutContext = createContext<SettingsLayoutContextType>({
  setActionButton: () => {},
  setPageHeader: () => {},
});

export function useSetSettingsAction() {
  return useContext(SettingsLayoutContext).setActionButton;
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
  return useContext(SettingsLayoutContext).setPageHeader;
}

export default function SettingsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const tabs = useSettingsTabs();
  const [actionButton, setActionButton] = useState<React.ReactNode>(null);
  const [pageHeader, setPageHeader] = useState<SettingsPageHeader | null>(null);

  // Route-derived default. A record page overrides it via `setPageHeader` once
  // it knows its subject; until then the prefix match keeps a detail page
  // under a section reading as that section rather than as bare "Settings".
  const sectionHref = resolveSettingsSection(pathname, tabs);
  // A section's own pages (Agents → Runtimes, say) have their own header.
  const config = sectionHref
    ? (PAGE_CONFIG[pathname] ??
      PAGE_CONFIG[sectionHref] ?? {
        title: "Settings",
        description: "Configure your platform, teams, and integrations.",
      })
    : {
        title: "Settings",
        description: "Configure your platform, teams, and integrations.",
      };

  const contextValue = useMemo(() => ({ setActionButton, setPageHeader }), []);

  // A record's own page (a role, say) is read and edited like any other
  // detail page: the content centred at the wizard width, with the back link
  // as the way out. The section list is for moving between settings pages,
  // and this is not one of them. Decided from the path, so the page does not
  // first draw with the list and then lose it. Without the list, the trail
  // above the title is what names the section and leads back to it.
  if (isSettingsRecordPath(pathname)) {
    const listHref = pathname.split("/").slice(0, 3).join("/");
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
          breadcrumb={
            <SettingsBreadcrumb
              section={{
                label: PAGE_CONFIG[listHref]?.title ?? "Settings",
                href: listHref,
              }}
              items={pageHeader?.breadcrumb ?? []}
            />
          }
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
      {/* The settings pages are listed in the app sidebar, so the page is
          one centred column, like a record page. The old design's sidebar
          has no such list, so there it sits beside the content. */}
      <PageLayout
        maxWidth={nextPages.isOldDesign ? undefined : "wizard"}
        title={pageHeader?.title ?? config.title}
        documentTitle={pageHeader?.documentTitle}
        description={pageHeader ? pageHeader.description : config.description}
        icon={pageHeader?.icon}
        backLink={pageHeader?.backLink}
        status={pageHeader?.status ?? config.status}
        tabs={pageHeader?.tabs}
        // Every tab stays on the row rather than collapsing into an overflow
        // popover: a record page here carries only a handful of facets.
        mobileVisibleCount={pageHeader?.tabs?.length}
        actionButton={actionButton}
      >
        {nextPages.isOldDesign ? (
          <WithSectionList activeHref={sectionHref}>{children}</WithSectionList>
        ) : (
          children
        )}
      </PageLayout>
    </SettingsLayoutContext.Provider>
  );
}

/**
 * The old design's settings page: the section list beside the content, and
 * below `lg` as one button above it.
 */
function WithSectionList({
  activeHref,
  children,
}: {
  activeHref: string;
  children: React.ReactNode;
}) {
  const tabs = useSettingsTabs();
  return (
    // Below `lg` the button sits 8px under the header: PageLayout pads the
    // content 16px on phones and 24px from `sm`, so the pull-up follows suit.
    // From `lg` the list sticks under the page header and fits above the
    // version line (6rem: 24px above and below the list, and that 48px line);
    // taller, it would make even a short page scroll.
    <div className="-mt-2 grid items-start gap-2 sm:-mt-4 lg:mt-0 lg:gap-6 lg:grid-cols-[220px_minmax(0,1fr)]">
      <div className="min-w-0 lg:sticky lg:top-[calc(var(--page-header-height)_+_1.5rem)] lg:max-h-[calc(var(--page-scroll-height,100dvh)_-_var(--page-header-height)_-_6rem)] lg:overflow-y-auto lg:overscroll-contain lg:rounded-lg scrollbar-sidebar">
        <SectionNav
          label="Settings sections"
          items={tabs.map((tab) => ({ ...tab, subnav: SUBNAVS[tab.href] }))}
          activeHref={activeHref}
        />
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/** Sections with pages of their own, listed under them while open. */
const SUBNAVS: Record<string, ReactNode> = {
  "/settings/messaging-channels": <MessagingProvidersSubnav />,
  "/settings/appearance": <AppearanceSubnav />,
  "/settings/agents": <AgentsSubnav />,
  "/settings/identity-providers": <IdentityProviderPagesSubnav />,
};

/** The pages that stand for one record rather than for a settings section. */
function isSettingsRecordPath(pathname: string) {
  return SETTINGS_RECORD_PATHS.some((pattern) => pattern.test(pathname));
}

const SETTINGS_RECORD_PATHS = [
  /^\/settings\/roles\/[^/]+/,
  /^\/settings\/service-accounts\/[^/]+/,
  /^\/settings\/oauth-clients\/[^/]+/,
];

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

function BlobProvidersDescription() {
  return (
    <>
      Object storage that features write files to, such as scheduled cost
      exports and archived logs. Configure a bucket once and reuse it
      everywhere.{" "}
      <ExternalDocsLink href={getDocsUrl(DocsPage.PlatformBlobProviders)}>
        Learn more
      </ExternalDocsLink>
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
          {secretsType.type === SecretsManagerType.Vault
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
