"use client";

import { cva, type VariantProps } from "class-variance-authority";
import {
  Children,
  type ComponentProps,
  Fragment,
  isValidElement,
  type ReactElement,
  type ReactNode,
  useId,
  useState,
} from "react";

import {
  InlineNoticeDetails,
  type InlineNoticeDetailsProps,
} from "@/components/ui/inline-notice-details";
import { cn } from "@/lib/utils/tailwind";

/**
 * The one inline notice: a slim strip that tells the user something about the
 * surface it sits on — a form that could not reach a repository, a composer
 * whose agent is missing a connection, a panel that is read-only.
 *
 * Deliberately slimmer than `<Alert>`. These sit inside forms, dialogs and
 * directly under the chat composer, where a full padded alert block dwarfs the
 * controls it is talking about. `<Alert>` remains the right thing for a
 * page-level banner that is the content of its own row.
 *
 * ```tsx
 * <InlineNotice action={<Button size="xs" variant="outline">Reconnect</Button>}>
 *   <KeyRound />
 *   <span className="font-medium">Copilot needs reconnecting</span>
 *   <InlineNoticeText>Sign in again to continue.</InlineNoticeText>
 * </InlineNotice>
 * ```
 *
 * The notice lays itself out; call sites pass content, never layout:
 *
 * - A leading icon (a childless component element, such as a lucide icon)
 *   takes the first column.
 * - Every other child stacks in the body column: a `font-medium` title over
 *   `<InlineNoticeText>`, or the text alone.
 * - `action` holds the buttons or links that act on the notice. They sit on
 *   the right, centred against the body. When the strip is too narrow to keep
 *   the body readable beside them, they move under the body, in line with
 *   its text. Never pass an action as a child: a lint rule rejects it.
 * - An `<InlineNoticeDetails>` child adds a "Show details" toggle under the
 *   text and opens the details on a row of their own.
 *
 * The variant carries every colour, including the explanation's: never hand a
 * child its own amber/red class, or the two drift apart the next time a
 * palette moves.
 */
const inlineNoticeVariants = cva("flex flex-col gap-y-1.5", {
  variants: {
    size: {
      xs: "text-xs",
      sm: "text-sm",
    },
    variant: {
      warning: "",
      error:
        "border-destructive/40 bg-destructive/5 text-destructive **:data-[slot=inline-notice-icon]:text-destructive **:data-[slot=inline-notice-text]:text-destructive/90",
      success:
        "border-emerald-500/40 bg-emerald-50 text-emerald-900 dark:border-emerald-500/30 dark:bg-emerald-950/50 dark:text-emerald-200 **:data-[slot=inline-notice-icon]:text-emerald-600 dark:**:data-[slot=inline-notice-icon]:text-emerald-400 **:data-[slot=inline-notice-text]:text-emerald-800 dark:**:data-[slot=inline-notice-text]:text-emerald-300",
      info: "border-blue-500/50 bg-blue-50 text-blue-900 dark:border-blue-500/30 dark:bg-blue-950/50 dark:text-blue-200 **:data-[slot=inline-notice-icon]:text-blue-600 dark:**:data-[slot=inline-notice-icon]:text-blue-400 **:data-[slot=inline-notice-text]:text-blue-800 dark:**:data-[slot=inline-notice-text]:text-blue-300",
      neutral:
        "bg-muted/40 text-foreground **:data-[slot=inline-notice-icon]:text-muted-foreground **:data-[slot=inline-notice-text]:text-muted-foreground",
    },
    /**
     * Borderless, lower-contrast note for inside cards and forms: keeps only
     * the pictogram highlighted in the variant's colour while text stays muted.
     */
    plain: {
      false: "rounded-md border px-2.5 py-1.5",
      true: "",
    },
    /**
     * The notice sits over content that scrolls under it, such as a sticky
     * form footer. It needs a backdrop of its own so the page does not read
     * through it. Here rather than at the call site: a screen that needs
     * this would otherwise paste its own `bg-amber-50/90`, and the next
     * palette change would move the variant and leave the copy behind.
     */
    floating: {
      true: "shadow-sm backdrop-blur-md",
      false: "",
    },
  },
  compoundVariants: [
    {
      variant: "warning",
      plain: false,
      class:
        "border-[#EBCB8B] bg-[#FFFAEE] text-[#6A3E0E] dark:border-amber-500/30 dark:bg-amber-950/50 dark:text-amber-200 **:data-[slot=inline-notice-icon]:text-[#A25E07] dark:**:data-[slot=inline-notice-icon]:text-amber-400 **:data-[slot=inline-notice-text]:text-[#8A5A1C] dark:**:data-[slot=inline-notice-text]:text-amber-300",
    },
    {
      variant: "warning",
      plain: true,
      class:
        "text-muted-foreground **:data-[slot=inline-notice-icon]:text-[#A25E07] dark:**:data-[slot=inline-notice-icon]:text-amber-400 **:data-[slot=inline-notice-text]:text-muted-foreground",
    },
    {
      variant: "warning",
      floating: true,
      class: "bg-[#FFFAEE]/90 dark:bg-amber-950/60",
    },
    // Borderless under a field: the text carries the colour, with no tint
    // behind it to draw a second box.
    { variant: "error", plain: true, class: "bg-transparent" },
    { variant: "error", floating: true, class: "bg-destructive/10" },
    {
      variant: "success",
      floating: true,
      class: "bg-emerald-50/90 dark:bg-emerald-950/60",
    },
    {
      variant: "info",
      floating: true,
      class: "bg-blue-50/90 dark:bg-blue-950/60",
    },
    { variant: "neutral", floating: true, class: "bg-muted/80" },
  ],
  defaultVariants: {
    size: "xs",
    variant: "warning",
    plain: false,
    floating: false,
  },
});

type InlineNoticeSize = "xs" | "sm";

const ICON_SIZE: Record<InlineNoticeSize, string> = {
  xs: "[&>svg]:size-3.5",
  sm: "[&>svg]:size-4",
};

// The body and the actions start this far right of the strip's edge: the
// icon's width plus the gap after it. Keeps actions that wrap under the body,
// and opened details, in line with the text rather than the icon.
const TEXT_INDENT: Record<`${InlineNoticeSize}-${"boxed" | "plain"}`, string> =
  {
    // Below `sm` a boxed notice hides its icon, so there is nothing to step past.
    "xs-boxed": "sm:pl-5.5",
    "sm-boxed": "sm:pl-6",
    "xs-plain": "pl-5",
    "sm-plain": "pl-5.5",
  };

export function InlineNotice({
  className,
  size,
  variant,
  plain,
  floating,
  action,
  actionBeside = false,
  children,
  ...props
}: ComponentProps<"div"> &
  VariantProps<typeof inlineNoticeVariants> & {
    /**
     * The buttons or links that act on this notice. Rendered on the right,
     * centred against the text, or under the text when the strip is narrow.
     */
    action?: ReactNode;
    /**
     * Keep the actions beside the text even on a narrow strip, where the
     * text truncates instead. For a notice whose actions are the point of
     * it, such as a question to answer.
     */
    actionBeside?: boolean;
  }) {
  const detailsId = useId();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const resolvedSize: InlineNoticeSize = size ?? "xs";
  const isPlain = plain ?? false;
  const { icon, body, detailsElement } = partitionChildren(children);
  const details = detailsElement
    ? {
        props: detailsElement.props,
        id: detailsId,
        open: detailsOpen,
        toggle: () => setDetailsOpen((value) => !value),
      }
    : null;
  const indent = icon
    ? TEXT_INDENT[`${resolvedSize}-${isPlain ? "plain" : "boxed"}`]
    : undefined;
  const hasAction = action !== undefined && action !== null && action !== false;

  return (
    <div
      role="alert"
      data-slot="inline-notice"
      className={cn(
        inlineNoticeVariants({ size, variant, plain, floating }),
        className,
      )}
      {...props}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <div
          className={cn(
            // With actions beside it, wide enough to keep a title readable
            // before the actions give way and wrap under it.
            "flex min-w-0",
            !hasAction
              ? "flex-1"
              : actionBeside
                ? "flex-[1_1_0%]"
                : "flex-[1_1_16rem]",
            isPlain ? "gap-x-1.5" : "gap-x-2",
            isPlain ? "items-start" : "items-center",
          )}
        >
          {icon && (
            <span
              data-slot="inline-notice-icon"
              className={cn(
                "flex shrink-0 items-center [&>svg]:shrink-0",
                ICON_SIZE[resolvedSize],
                // On the first line of text rather than the top of the box.
                isPlain && "h-[1lh]",
                // On a phone the icon takes a column the message needs, and
                // the variant's colour already says what kind of notice it is.
                !isPlain && "max-sm:hidden",
              )}
            >
              {icon}
            </span>
          )}
          <div
            data-slot="inline-notice-body"
            className="flex min-w-0 flex-1 flex-col gap-0.5"
          >
            {body}
            {details && (
              <DetailsToggle
                label={details.props.label ?? "details"}
                expandOnMobile={details.props.expandOnMobile ?? false}
                id={details.id}
                open={details.open}
                onToggle={details.toggle}
              />
            )}
          </div>
        </div>
        {hasAction && (
          <div
            data-slot="inline-notice-action"
            className={cn(
              // An action component that renders nothing leaves no gap.
              "flex min-w-0 flex-[0_1_auto] flex-wrap items-center gap-2 empty:hidden",
              !actionBeside && indent,
            )}
          >
            {action}
          </div>
        )}
      </div>
      {details && (details.open || details.props.expandOnMobile) && (
        <div className={indent}>
          <pre
            id={details.id}
            data-slot="inline-notice-details"
            className={cn(
              "max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-sm bg-background/60 px-2 py-1.5 font-mono text-[11px] leading-relaxed",
              !details.open && "sm:hidden",
              details.props.className,
            )}
          >
            {details.props.children}
          </pre>
        </div>
      )}
    </div>
  );
}

/**
 * The explanation under the title, or beside the icon when there is no
 * title. Its colour comes from the variant.
 *
 * A `div`, not a `span`: some notices explain themselves with a list of
 * validation failures, and a `<ul>` inside a `<span>` is invalid HTML.
 */
export function InlineNoticeText({
  className,
  ...props
}: ComponentProps<"div">) {
  return (
    <div
      data-slot="inline-notice-text"
      className={cn("min-w-0", className)}
      {...props}
    />
  );
}

// --- internals ---------------------------------------------------------------

function partitionChildren(nodes: ReactNode) {
  const flat = flattenChildren(nodes);
  const [first, ...rest] = flat;
  // A lone element is the message, not an icon with nothing beside it.
  const icon = rest.length > 0 && isIconElement(first) ? first : null;
  const contents = icon ? rest : flat;
  const detailsElement = contents.find(isDetailsElement);
  return {
    icon,
    body: contents.filter((node) => node !== detailsElement),
    detailsElement,
  };
}

function DetailsToggle({
  label,
  expandOnMobile,
  id,
  open,
  onToggle,
}: {
  label: string;
  expandOnMobile: boolean;
  id: string;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      data-slot="inline-notice-details-toggle"
      className={cn(
        "self-start underline underline-offset-2 opacity-80 hover:opacity-100",
        expandOnMobile && "max-sm:hidden",
      )}
      aria-expanded={open}
      aria-controls={id}
      onClick={onToggle}
    >
      {open ? `Hide ${label}` : `Show ${label}`}
    </button>
  );
}

function flattenChildren(nodes: ReactNode): ReactNode[] {
  return Children.toArray(nodes).flatMap((node) =>
    isValidElement<{ children?: ReactNode }>(node) && node.type === Fragment
      ? flattenChildren(node.props.children)
      : [node],
  );
}

/**
 * A leading icon is an element with no children of its own that is not one
 * of the notice's own parts: a lucide icon, an `<svg>`, or a component that
 * renders one. Text, titles and the notice's parts all carry children.
 */
function isIconElement(node: ReactNode): node is ReactElement {
  if (!isValidElement<{ children?: ReactNode }>(node)) return false;
  if (node.props.children !== undefined && node.props.children !== null) {
    return false;
  }
  if (typeof node.type === "string") return node.type === "svg";
  return node.type !== InlineNoticeText && node.type !== InlineNoticeDetails;
}

function isDetailsElement(
  node: ReactNode,
): node is ReactElement<InlineNoticeDetailsProps> {
  return isValidElement(node) && node.type === InlineNoticeDetails;
}
