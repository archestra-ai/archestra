import { History, Maximize2, Minimize2, Plus, X } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Outlet } from "react-router";
import { Button } from "@/components/kit/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/kit/popover";
import { SegmentedControl } from "@/components/kit/segmented-control";
import { Tooltip } from "@/components/kit/tooltip";
import Link from "@/components/link";
import { OnboardingDot } from "@/components/onboarding-dot";
import { useOnce } from "@/lib/hooks/use-once";
import { usePathname } from "@/lib/navigation";
import { useNavOnboarding } from "@/lib/onboarding/use-nav-onboarding";
import { cn } from "@/lib/utils/tailwind";
import {
  CHAT_PLACEMENTS,
  RouteScope,
  useChatPlacement,
} from "./chat-placement";
import { ChatSidebarSection } from "./chat-sidebar-section";
import { chatNavItems } from "./main-nav";
import { SidebarPrefetchLink } from "./sidebar-rows";
import { SearchChatsAction } from "./sidebar-shared";
import { isNavItemPermitted } from "./studio-nav";
import { useNavPermissionMap } from "./use-settings-area-access";
import { WithPagePermissions } from "./with-page-permissions";

/** The chat drawn with the page: over it, beside it, or in a window. */
export function ChatPane() {
  const { placement, pane, close } = useChatPlacement();
  const [expanded, setExpanded] = useState(false);
  const shown = pane !== null && !pane.closing;
  const slide = placement === "slide";
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!shown) {
      setExpanded(false);
      return;
    }
    // Closing puts the focus back where it was, on the Chat row say.
    const before = document.activeElement;
    return () => {
      if (before instanceof HTMLElement && before.isConnected) before.focus();
    };
  }, [shown]);

  useEffect(() => {
    if (!shown || !slide) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // A menu or dialog opened from the chat closes first.
      if (document.querySelector(OPEN_LAYER)) return;
      close();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [shown, slide, close]);

  if (!pane) return null;
  const { closing } = pane;
  return (
    <>
      {slide && (
        <div
          aria-hidden
          data-testid="chat-scrim"
          onClick={close}
          className={cn(
            // Under the sidebar, which stays usable.
            "fixed inset-0 z-[5] bg-foreground/15 duration-200 motion-reduce:animate-none",
            closing
              ? "animate-out fade-out fill-mode-forwards"
              : "animate-in fade-in",
          )}
        />
      )}
      <section
        ref={ref}
        aria-label="Chat"
        data-testid="chat-pane"
        className={cn(
          "flex min-h-0 min-w-0 flex-col overflow-hidden bg-background duration-200 ease-out motion-reduce:animate-none",
          closing ? "animate-out fill-mode-forwards" : "animate-in",
          slide &&
            cn(
              "fixed inset-y-0 right-0 z-[6] border-l border-border shadow-xl transition-[width]",
              expanded
                ? "w-[calc(100vw-var(--sidebar-width))]"
                : "w-[min(56rem,calc(100vw-var(--sidebar-width)-8rem))]",
              closing ? "slide-out-to-right" : "slide-in-from-right",
            ),
          placement === "beside" &&
            cn(
              "h-app-viewport w-[26rem] shrink-0 border-l border-border",
              closing ? "fade-out" : "fade-in slide-in-from-right-8",
            ),
          placement === "window" &&
            cn(
              "fixed right-4 bottom-4 z-30 rounded-lg border border-border shadow-xl transition-[width,height]",
              expanded
                ? "h-[calc(100dvh-2rem)] w-[min(48rem,calc(100vw-var(--sidebar-width)-2rem))]"
                : "h-[min(38rem,calc(100dvh-2rem))] w-[26rem]",
              closing
                ? "fade-out slide-out-to-bottom-4"
                : "fade-in slide-in-from-bottom-4",
            ),
        )}
      >
        <RouteScope route={pane.route}>
          <ChatFrame
            onUse={pane.activate}
            actions={
              <>
                {placement !== "beside" && (
                  <IconButton
                    label={expanded ? "Make smaller" : "Make larger"}
                    onClick={() => setExpanded((value) => !value)}
                  >
                    {expanded ? <Minimize2 /> : <Maximize2 />}
                  </IconButton>
                )}
                <IconButton label="Close chat" onClick={close}>
                  <X />
                </IconButton>
              </>
            }
          >
            <WithPagePermissions>
              <Outlet />
            </WithPagePermissions>
          </ChatFrame>
        </RouteScope>
      </section>
    </>
  );
}

/** Chat's own bar, in place of the list the sidebar had for it. */
export function ChatFrame({
  actions,
  onUse,
  children,
}: {
  actions?: ReactNode;
  /** Runs when the reader presses anywhere in the chat under its bar. */
  onUse?: () => void;
  children: ReactNode;
}) {
  const { placement, setPlacement } = useChatPlacement();
  const pathname = usePathname();
  const fadeIn = useOnce();
  const [historyOpen, setHistoryOpen] = useState(false);
  // Picking a chat closes the list.
  useEffect(() => setHistoryOpen(false), [pathname]);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="@container shrink-0">
        <div className="flex flex-wrap items-center gap-1 px-3 py-2">
          <IconLink label="New chat" href="/chat">
            <Plus />
          </IconLink>
          <Popover open={historyOpen} onOpenChange={setHistoryOpen}>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                icon
                aria-label="Past chats"
              >
                <History />
              </Button>
            </PopoverTrigger>
            <PopoverContent
              align="start"
              className="max-h-[min(28rem,70vh)] w-72 overflow-y-auto p-2"
            >
              <ChatSidebarSection
                show="recent"
                slots={15}
                flat
                fadeIn={fadeIn}
                searchAction={<SearchChatsAction />}
              />
            </PopoverContent>
          </Popover>
          <ChatPages />
          {placement && (
            <SegmentedControl
              size="sm"
              aria-label="Chat opens as"
              value={placement}
              onValueChange={setPlacement}
              options={CHAT_PLACEMENTS}
              // A narrow chat has it on a line of its own.
              className="order-last @lg:order-none @lg:mx-auto"
            />
          )}
          <div className="ml-auto flex items-center gap-1 @lg:ml-0">
            {actions}
          </div>
        </div>
      </div>
      <div
        onPointerDownCapture={onUse}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto"
      >
        {children}
      </div>
    </div>
  );
}

// === Internal helpers

/** The pages that open in chat, as the sidebar's chat list had them. */
function ChatPages() {
  const permissionMap = useNavPermissionMap();
  const { unseenKeys, markSeen } = useNavOnboarding();
  if (!permissionMap) return null;
  return chatNavItems
    .filter((item) => item.dotKey && isNavItemPermitted(item, permissionMap))
    .map(({ url, title, icon: Icon, dotKey }) => (
      <Tooltip key={url} content={title}>
        <Button variant="ghost" icon asChild className="relative">
          <SidebarPrefetchLink
            href={url}
            onClick={() => {
              if (dotKey) markSeen(dotKey);
            }}
          >
            <Icon />
            <span className="sr-only">{title}</span>
            <OnboardingDot
              visible={!!dotKey && unseenKeys.has(dotKey)}
              className="absolute top-1 right-1"
            />
          </SidebarPrefetchLink>
        </Button>
      </Tooltip>
    ));
}

const OPEN_LAYER =
  '[data-radix-popper-content-wrapper], [role="dialog"][data-state="open"], [role="alertdialog"]';

function IconButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip content={label}>
      <Button
        type="button"
        variant="ghost"
        icon
        aria-label={label}
        onClick={onClick}
      >
        {children}
      </Button>
    </Tooltip>
  );
}

function IconLink({
  label,
  href,
  children,
}: {
  label: string;
  href: string;
  children: ReactNode;
}) {
  return (
    <Tooltip content={label}>
      <Button variant="ghost" icon asChild>
        <Link href={href} aria-label={label}>
          {children}
        </Link>
      </Button>
    </Tooltip>
  );
}
