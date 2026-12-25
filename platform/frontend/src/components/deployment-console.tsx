"use client";

import type { LucideIcon } from "lucide-react";
import { ArrowDown } from "lucide-react";
import {
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { LogConsole } from "@/components/log-console";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils/tailwind";

export type DeploymentConsoleTab = {
  value: string;
  label: string;
  icon?: ReactNode;
  disabled?: boolean;
  disabledReason?: string;
  testId?: string;
};

type DeploymentConsoleTabsVariant = "segmented" | "underline" | "compact";

/** Shared follow-tail behavior for deployment log consoles. */
export function useDeploymentLogAutoScroll() {
  const [isAtBottom, setIsAtBottom] = useState(true);
  const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null);
  const isAtBottomRef = useRef(true);
  const scrollRootRef = useRef<HTMLDivElement | null>(null);
  const scrollAreaRef = useCallback((node: HTMLDivElement | null) => {
    scrollRootRef.current = node;
    setScrollRoot(node);
  }, []);

  useEffect(() => {
    const scrollContainer = getScrollViewport(scrollRoot);
    if (!scrollContainer) return;

    const handleScroll = () => {
      const { scrollTop, scrollHeight, clientHeight } = scrollContainer;
      const nextIsAtBottom = scrollTop + clientHeight >= scrollHeight - 10;
      isAtBottomRef.current = nextIsAtBottom;
      setIsAtBottom(nextIsAtBottom);
    };

    scrollContainer.addEventListener("scroll", handleScroll);
    return () => scrollContainer.removeEventListener("scroll", handleScroll);
  }, [scrollRoot]);

  const scrollToBottom = useCallback(() => {
    const scrollContainer = getScrollViewport(scrollRootRef.current);
    if (!scrollContainer) return;
    scrollContainer.scrollTop = scrollContainer.scrollHeight;
    isAtBottomRef.current = true;
    setIsAtBottom(true);
  }, []);

  const followNewOutput = useCallback(() => {
    if (!isAtBottomRef.current) return;
    setTimeout(scrollToBottom, 10);
  }, [scrollToBottom]);

  const reset = useCallback(() => {
    isAtBottomRef.current = true;
    setIsAtBottom(true);
  }, []);

  return {
    scrollAreaRef,
    showScrollToBottom: !isAtBottom,
    scrollToBottom,
    followNewOutput,
    reset,
  };
}

/**
 * Shared tab chrome for a deployed workload's logs and interactive tools.
 * MCP deployments and Agent Runtime runs use the same visual and
 * interaction pattern even though their WebSocket transports differ.
 */
export function DeploymentConsoleTabs({
  value,
  onValueChange,
  tabs,
  hideTabBar = false,
  variant = "segmented",
  children,
  className,
}: {
  value: string;
  onValueChange: (value: string) => void;
  tabs: DeploymentConsoleTab[];
  hideTabBar?: boolean;
  variant?: DeploymentConsoleTabsVariant;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Tabs
      value={value}
      onValueChange={onValueChange}
      className={cn("flex min-h-0 flex-1 flex-col", className)}
    >
      {!hideTabBar && (
        <DeploymentConsoleTabList tabs={tabs} variant={variant} />
      )}
      {children}
    </Tabs>
  );
}

/** Tab list that can live in a deployment console header or above its content. */
export function DeploymentConsoleTabList({
  tabs,
  variant = "segmented",
  className,
}: {
  tabs: DeploymentConsoleTab[];
  variant?: DeploymentConsoleTabsVariant;
  className?: string;
}) {
  return (
    <TabsList
      className={cn(
        "w-fit flex-shrink-0",
        variant === "segmented" && "h-9 border bg-muted p-1",
        variant === "underline" &&
          "h-9 gap-1 rounded-none border-0 bg-transparent p-0",
        variant === "compact" && "h-7 rounded-md bg-muted/60 p-0.5",
        className,
      )}
    >
      {tabs.map((tab) => {
        const trigger = (
          <TabsTrigger
            key={tab.value}
            value={tab.value}
            disabled={tab.disabled}
            className={cn(
              variant === "segmented" && "px-6",
              variant === "underline" &&
                "h-9 rounded-none border-x-0 border-b-2 border-t-0 border-transparent bg-transparent px-3 shadow-none data-[state=active]:border-b-foreground data-[state=active]:bg-transparent data-[state=active]:shadow-none dark:data-[state=active]:border-b-foreground dark:data-[state=active]:bg-transparent",
              variant === "compact" &&
                "h-6 rounded-[5px] px-2 text-xs font-medium text-muted-foreground shadow-none data-[state=active]:text-foreground data-[state=active]:shadow-sm",
            )}
            data-testid={tab.testId}
          >
            {tab.icon}
            {tab.label}
          </TabsTrigger>
        );
        if (!tab.disabled || !tab.disabledReason) return trigger;
        return (
          <Tooltip key={tab.value}>
            <TooltipTrigger asChild>
              <span>{trigger}</span>
            </TooltipTrigger>
            <TooltipContent>{tab.disabledReason}</TooltipContent>
          </Tooltip>
        );
      })}
    </TabsList>
  );
}

/** Shared deployment-log surface used by MCP servers and Agent runs. */
export function DeploymentLogPanel({
  title,
  detail,
  content,
  error,
  placeholder,
  emptyMessage,
  emptyHint,
  emptyIcon,
  status,
  scrollAreaRef,
  showScrollToBottom = false,
  onScrollToBottom,
  actions,
  className,
  contentTestId,
  errorTestId,
  contentRenderer,
  footer,
}: {
  title?: string;
  detail?: string | null;
  content: string | null | undefined;
  error?: string | null;
  placeholder?: ReactNode;
  emptyMessage?: string;
  emptyHint?: string;
  emptyIcon?: LucideIcon;
  status?: ReactNode;
  scrollAreaRef?: Ref<HTMLDivElement>;
  showScrollToBottom?: boolean;
  onScrollToBottom?: () => void;
  actions?: ReactNode;
  className?: string;
  contentTestId?: string;
  errorTestId?: string;
  contentRenderer?: (content: string) => ReactNode;
  footer?: boolean;
}) {
  return (
    <div className={cn("flex min-h-0 flex-1 flex-col gap-2", className)}>
      {(title ||
        detail ||
        actions ||
        (showScrollToBottom && onScrollToBottom)) && (
        <div className="flex flex-shrink-0 items-center justify-between gap-3">
          <h3 className="min-w-0 truncate text-sm font-semibold">
            {title}
            {detail && (
              <span className="font-normal text-muted-foreground">
                {title ? <span> for </span> : null}
                {detail}
              </span>
            )}
          </h3>
          <div className="flex items-center gap-2">
            {showScrollToBottom && onScrollToBottom && (
              <Button
                variant="outline"
                size="sm"
                onClick={onScrollToBottom}
                className="h-7 gap-1.5 px-2 text-xs text-muted-foreground has-[>svg]:px-2"
              >
                <ArrowDown className="size-3" />
                <span>Scroll to Bottom</span>
              </Button>
            )}
            {actions}
          </div>
        </div>
      )}
      <LogConsole
        className="flex-1"
        scrollAreaRef={scrollAreaRef}
        content={content}
        error={error}
        placeholder={placeholder}
        emptyMessage={emptyMessage}
        emptyHint={emptyHint}
        emptyIcon={emptyIcon}
        status={status}
        contentTestId={contentTestId}
        errorTestId={errorTestId}
        contentRenderer={contentRenderer}
        footer={footer}
      />
    </div>
  );
}

function getScrollViewport(root: HTMLDivElement | null): HTMLElement | null {
  return root?.querySelector('[data-slot="scroll-area-viewport"]') ?? null;
}
