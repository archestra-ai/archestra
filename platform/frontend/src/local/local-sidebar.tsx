import { archestraApiClient, DEFAULT_APP_NAME } from "@archestra/shared";
import { Cable } from "lucide-react";
import { useLocation } from "react-router";
import { toast } from "sonner";
import { chatsNavItems, contentNavGroups } from "@/app/_parts/studio-nav";
import { DefaultAppLogo } from "@/components/app-logo";
import Link from "@/components/link";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar";

/**
 * The app's sidebar in the local app: the same sidebar, rows and order, with
 * only the pages the `archestra` program serves. What needs the organization
 * (the chats, the Studio toggle, the user menu, the warnings, the
 * organization's logo) has no route on this computer, so it is not here.
 */
export function LocalSidebar() {
  const { pathname } = useLocation();
  const { isMobile, setOpenMobile } = useSidebar();
  return (
    <Sidebar collapsible="icon">
      {/* As the app's header: the wordmark, and the icon when collapsed. */}
      <SidebarHeader className="pt-4 group-data-[collapsible=icon]:items-center group-data-[collapsible=icon]:pt-2">
        <Link
          href="/nocturne"
          className="block min-w-0 group-data-[collapsible=icon]:hidden"
        >
          <DefaultAppLogo />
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
      <SidebarContent>
        <SidebarGroup>
          <SidebarMenu>
            {LOCAL_NAV_ITEMS.map((item) => (
              <SidebarMenuItem key={item.url}>
                <SidebarMenuButton
                  asChild
                  tooltip={item.title}
                  isActive={pathname.startsWith(item.url)}
                >
                  <Link
                    href={item.url}
                    onClick={() => {
                      if (isMobile) setOpenMobile(false);
                    }}
                  >
                    <item.icon />
                    <span className="min-w-0 flex-1 truncate">
                      {item.title}
                    </span>
                  </Link>
                </SidebarMenuButton>
              </SidebarMenuItem>
            ))}
          </SidebarMenu>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter className="gap-0.5 px-4 pb-4 group-data-[collapsible=icon]:hidden">
        <p className="truncate text-xs text-muted-foreground">
          Local computer · single-user
        </p>
        <BrowserAddress />
      </SidebarFooter>
    </Sidebar>
  );
}

// === Internal helpers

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

const LOCAL_PAGES: { url: string; icon?: typeof Cable }[] = [
  { url: "/nocturne" },
  { url: "/connection", icon: Cable },
];

/** The app's rows of the pages the local app has, in the app's order. */
const LOCAL_NAV_ITEMS = (() => {
  const all = [
    ...chatsNavItems,
    ...contentNavGroups.flatMap((group) => group.items),
  ];
  return LOCAL_PAGES.map(({ url, icon }) => {
    const item = all.find((candidate) => candidate.url === url);
    if (!item) throw new Error(`The app has no sidebar row for ${url}`);
    // Connect's own icon plays the organization's client logos; this
    // computer has the plain cable.
    return { title: item.title, url, icon: icon ?? item.icon };
  });
})();
