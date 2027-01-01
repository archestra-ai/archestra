import { archestraApiClient, DEFAULT_APP_NAME } from "@archestra/shared";
import { Fragment, type ReactNode } from "react";
import { useLocation } from "react-router";
import { toast } from "sonner";
import { DEPLOY_FOR_TEAM_ITEM, localNavGroups } from "@/app/_parts/main-nav";
import type { NavItem } from "@/app/_parts/studio-nav";
import { DefaultAppLogo } from "@/components/app-logo";
import { NavLabel, NavList, NavProvider, NavRow } from "@/components/kit/nav";
import Link from "@/components/link";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  useSidebar,
} from "@/components/ui/sidebar";
import { nextPages, sidebarPathname } from "@/lib/next-pages";

/**
 * The app's sidebar in the local app: the same rows and order, without what
 * needs the organization (Usage, Chat, the Connect group, All settings,
 * the user menu). "Deploy for my team" is at the foot instead, over `foot`:
 * by default, where this app runs.
 */
export function LocalSidebar({ foot = <LocalFoot /> }: { foot?: ReactNode }) {
  const pathname = sidebarPathname(useLocation().pathname);
  const { state, isMobile, setOpenMobile } = useSidebar();
  return (
    <NavProvider
      collapsed={state === "collapsed" && !isMobile}
      onNavigate={() => {
        if (isMobile) setOpenMobile(false);
      }}
    >
      <Sidebar collapsible="icon">
        {/* As the app's header: the wordmark, and the icon when collapsed. */}
        <SidebarHeader className="pt-3 pb-4 group-data-[collapsible=icon]:items-center group-data-[collapsible=icon]:pt-2">
          <Link
            href="/nocturne"
            className="block min-w-0 px-2 group-data-[collapsible=icon]:hidden"
          >
            <DefaultAppLogo size="wordmark" />
          </Link>
          <Link
            href="/nocturne"
            className="hidden group-data-[collapsible=icon]:flex"
          >
            <img
              src="/logo-icon.svg"
              alt={DEFAULT_APP_NAME}
              className="size-7 dark:hidden"
            />
            <img
              src="/logo-icon-dark.svg"
              alt={DEFAULT_APP_NAME}
              className="hidden size-7 dark:block"
            />
          </Link>
        </SidebarHeader>
        <SidebarContent className="px-2">
          <SidebarGroup className="p-0">
            {localNavGroups.map((group, index) => (
              <Fragment key={group.id}>
                {group.label && (
                  <NavLabel first={index === 0}>{group.label}</NavLabel>
                )}
                <NavList
                  aria-label={group.label ?? "Main"}
                  className={
                    index > 0 ? "group-data-[collapsible=icon]:mt-2" : undefined
                  }
                >
                  {group.items.map((item) => (
                    <LocalRow key={item.url} item={item} pathname={pathname} />
                  ))}
                </NavList>
              </Fragment>
            ))}
          </SidebarGroup>
        </SidebarContent>
        <SidebarFooter>
          <NavList>
            <LocalRow item={DEPLOY_FOR_TEAM_ITEM} pathname={pathname} />
          </NavList>
          {foot}
        </SidebarFooter>
      </Sidebar>
    </NavProvider>
  );
}

// === Internal helpers

function LocalFoot() {
  return (
    <div className="flex flex-col gap-0.5 px-2 group-data-[collapsible=icon]:hidden">
      <p className="truncate text-xs text-muted-foreground">
        Local computer · single-user
      </p>
      <BrowserAddress />
    </div>
  );
}

/**
 * The address of this app, which opens it in the browser. A tab needs a
 * sign-in of its own, so the click asks the server for a launch link and
 * opens that; the program's window hands it to the default browser.
 */
function BrowserAddress() {
  const address = window.location.host;
  const open = async () => {
    const { data, error } = await archestraApiClient.post<{
      200: { url: string };
    }>({ url: "/api/local/browser-link" });
    if (error || !data) {
      toast.error("The browser link could not be made. Try again.");
      return;
    }
    window.open(data.url, "_blank", "noopener");
  };
  return (
    <a
      href={`http://${address}/`}
      onClick={(event) => {
        event.preventDefault();
        void open();
      }}
      className="truncate text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
      title="Open in the browser"
    >
      {address}
    </a>
  );
}

function LocalRow({ item, pathname }: { item: NavItem; pathname: string }) {
  return (
    <NavRow
      icon={item.icon}
      label={item.title}
      // In the app, whose pages under /next some of these rows open.
      href={nextPages.nextPageFor(item.url) ?? item.url}
      active={pathname === item.url || pathname.startsWith(`${item.url}/`)}
    />
  );
}
