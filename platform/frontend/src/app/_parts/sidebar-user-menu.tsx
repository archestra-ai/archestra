"use client";

import {
  ChartNoAxesColumn,
  ChevronsUpDown,
  LogOut,
  Laptop,
  Monitor,
  Moon,
  Settings,
  Sun,
} from "lucide-react";
import { useTheme } from "next-themes";
import { Switch } from "@/components/kit/switch";
import Link from "@/components/link";
import { OnboardingDot } from "@/components/onboarding-dot";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useSession } from "@/lib/auth/auth.query";
import { localAppView, useLocalAppView } from "@/lib/local-app-view";
import { useRouter } from "@/lib/navigation";
import { nextPages } from "@/lib/next-pages";
import {
  DELEGATIONS_SECTION_ID,
  useDelegationsAwaitingYou,
} from "@/lib/service-account-delegation.query";
import { cn } from "@/lib/utils/tailwind";

/**
 * Sidebar footer user menu: avatar + name/email trigger. The theme switcher
 * sits at the top; below it are the personal destinations and Sign Out.
 * Renders nothing until a session exists. A dot on the avatar, and on
 * Personal Settings, says a service account is waiting for the person to
 * approve it acting on their behalf.
 *
 * The trigger markup (button > div > Avatar + text, chevron as direct svg
 * child) is load-bearing: the collapsed-sidebar styles in sidebar.tsx target
 * it via [data-slot=avatar] and child-position selectors.
 */
export function SidebarUserMenu() {
  const { data: session } = useSession();
  const { theme, setTheme } = useTheme();
  const user = session?.user;
  const awaiting = useDelegationsAwaitingYou();

  if (!user) return null;

  const displayName = user.name || user.email;
  const initials = displayName.slice(0, 2).toUpperCase();

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="lg"
          className="h-auto w-full justify-between bg-transparent p-2 has-[>svg]:px-2 hover:bg-transparent text-foreground focus-visible:border-transparent focus-visible:ring-sidebar-ring focus-visible:ring-2"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className="relative shrink-0">
              <Avatar className="size-8 rounded-full">
                {user.image && (
                  <AvatarImage src={user.image} alt={displayName} />
                )}
                <AvatarFallback className="text-xs">{initials}</AvatarFallback>
              </Avatar>
              <OnboardingDot
                visible={awaiting > 0}
                label="(a service account is waiting for your approval)"
                className="absolute right-0 top-0 size-2 ring-2 ring-sidebar"
              />
            </span>
            <div className="min-w-0 flex-1 text-left leading-tight">
              <div className="truncate text-sm font-medium">{displayName}</div>
              {user.name && (
                <div className="truncate text-xs text-muted-foreground">
                  {user.email}
                </div>
              )}
            </div>
          </div>
          <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="center"
        side="top"
        // Keeps the menu off the viewport edge when the collapsed-rail
        // trigger sits in the bottom-left corner.
        collisionPadding={8}
        className="min-w-56"
        // Let Radix restore focus to the trigger on close (WCAG 2.4.3) — the
        // trigger's ring is focus-visible-only, so pointer-driven closes don't
        // show a stray border.
      >
        <div className="flex gap-1 px-2 py-1.5">
          {themeOptions.map(({ value, label, Icon }) => (
            <Button
              key={value}
              variant="ghost"
              size="icon-sm"
              className={cn(
                "flex-1 text-muted-foreground",
                theme === value && "bg-accent text-accent-foreground",
              )}
              aria-label={label}
              aria-pressed={theme === value}
              title={label}
              onClick={() => setTheme(value)}
            >
              <Icon className="size-4" />
            </Button>
          ))}
        </div>
        <DropdownMenuItem asChild>
          <Link
            href={
              awaiting > 0 ? `/account#${DELEGATIONS_SECTION_ID}` : "/account"
            }
          >
            <Settings className="size-4" />
            <span className="flex-1">Personal Settings</span>
            <OnboardingDot
              visible={awaiting > 0}
              label="(a service account is waiting for your approval)"
            />
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link href="/llm/usage">
            <ChartNoAxesColumn className="size-4" />
            My Usage
          </Link>
        </DropdownMenuItem>
        {!nextPages.isOldDesign && <LocalAppViewItem />}
        <DropdownMenuItem asChild>
          <Link href="/auth/sign-out">
            <LogOut className="size-4" />
            Sign Out
          </Link>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Shows the app as it looks when a person runs it on their own computer. */
function LocalAppViewItem() {
  const on = useLocalAppView();
  const router = useRouter();
  return (
    <DropdownMenuItem
      role="menuitemcheckbox"
      aria-checked={on}
      onSelect={() => {
        localAppView.set(!on);
        // The local app opens on Nocturne, and lacks most other pages.
        if (!on) router.push("/nocturne");
      }}
    >
      <Laptop className="size-4" />
      <span className="flex-1">Local app view</span>
      <span aria-hidden inert className="flex">
        <Switch checked={on} tabIndex={-1} />
      </span>
    </DropdownMenuItem>
  );
}

const themeOptions = [
  { value: "system", label: "System", Icon: Monitor },
  { value: "light", label: "Light", Icon: Sun },
  { value: "dark", label: "Dark", Icon: Moon },
] as const;
