import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";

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
 * Composition is icon, then a `font-medium` title span, then
 * `<InlineNoticeText>` for the explanation, then an optional trailing action
 * (`className="ml-auto"`). A title always sits above its explanation, never
 * beside it: the explanation takes a full row below, in line with the title.
 * A notice without a title keeps its explanation beside the icon.
 *
 * Wrapping the title and text in `<InlineNoticeBody>` gives the same stack,
 * with the icon and action centred on the pair instead of on the title's row.
 *
 * The variant carries every colour, including the explanation's: never hand a
 * child its own amber/red class, or the two drift apart the next time a
 * palette moves.
 */
const inlineNoticeVariants = cva(
  // With an `<InlineNoticeDetails>` inside, the strip becomes a three-column
  // grid (icon, text, action) so the action can centre on the message and its
  // toggle while the opened details take a row of their own.
  //
  // Below `sm` the icon is hidden on boxed notices: on a phone it takes a
  // column the message needs, and the variant's colour already says what kind
  // of notice it is. The grid drops the icon column with it, so the text,
  // toggle, details and action each move one column left.
  "flex flex-wrap items-center gap-x-2 max-sm:flex-wrap gap-y-1 [&>svg]:shrink-0 has-[>[data-slot=inline-notice-details-toggle]]:grid has-[>[data-slot=inline-notice-details-toggle]]:grid-cols-[minmax(0,1fr)_auto] sm:has-[>[data-slot=inline-notice-details-toggle]]:grid-cols-[auto_minmax(0,1fr)_auto] has-[>[data-slot=inline-notice-details-toggle]]:[&>[data-slot=inline-notice-action]]:col-start-2 sm:has-[>[data-slot=inline-notice-details-toggle]]:[&>[data-slot=inline-notice-action]]:col-start-3 has-[>[data-slot=inline-notice-details-toggle]]:[&>[data-slot=inline-notice-action]]:row-span-2 has-[>[data-slot=inline-notice-details-toggle]]:[&>[data-slot=inline-notice-action]]:row-start-1",
  {
    variants: {
      size: {
        xs: "text-xs [&>svg]:size-3.5",
        sm: "text-sm [&>svg]:size-4",
      },
      variant: {
        warning: "",
        error:
          "border-destructive/40 bg-destructive/5 text-destructive [&>svg]:text-destructive **:data-[slot=inline-notice-text]:text-destructive/90",
        success:
          "border-emerald-500/40 bg-emerald-50 text-emerald-900 dark:border-emerald-500/30 dark:bg-emerald-950/50 dark:text-emerald-200 [&>svg]:text-emerald-600 dark:[&>svg]:text-emerald-400 **:data-[slot=inline-notice-text]:text-emerald-800 dark:**:data-[slot=inline-notice-text]:text-emerald-300",
        info: "border-blue-500/50 bg-blue-50 text-blue-900 dark:border-blue-500/30 dark:bg-blue-950/50 dark:text-blue-200 [&>svg]:text-blue-600 dark:[&>svg]:text-blue-400 **:data-[slot=inline-notice-text]:text-blue-800 dark:**:data-[slot=inline-notice-text]:text-blue-300",
        neutral:
          "bg-muted/40 text-foreground [&>svg]:text-muted-foreground **:data-[slot=inline-notice-text]:text-muted-foreground",
      },
      /**
       * Borderless, lower-contrast note for inside cards and forms: keeps only
       * the pictogram highlighted in the variant's colour while text stays muted.
       */
      plain: {
        // The long selector is an explanation that follows a title, rather
        // than the icon or another explanation: it drops to a row of its own.
        // Written out in full each time so Tailwind can see the class.
        false:
          "rounded-md border px-2.5 py-1.5 max-sm:[&>svg]:hidden [&>:not(svg):not([data-slot=inline-notice-text])+[data-slot=inline-notice-text]]:w-full [&>:not(svg):not([data-slot=inline-notice-text])+[data-slot=inline-notice-text]]:flex-none",
        true: "flex-nowrap items-start gap-x-1.5 **:data-[slot=inline-notice-text]:w-auto **:data-[slot=inline-notice-text]:flex-1",
      },
      mobileLayout: {
        stacked:
          "max-sm:has-[>[data-slot=inline-notice-details-toggle]]:grid-cols-1 max-sm:[&>[data-slot=inline-notice-action]]:ml-0 max-sm:has-[>[data-slot=inline-notice-details-toggle]]:[&>[data-slot=inline-notice-action]]:col-start-1 max-sm:has-[>[data-slot=inline-notice-details-toggle]]:[&>[data-slot=inline-notice-action]]:row-start-2 max-sm:has-[>[data-slot=inline-notice-details-toggle]]:[&>[data-slot=inline-notice-action]]:row-span-1",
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
      // Under the title, not under the icon: indent by the icon and the gap.
      // Below `sm` a boxed notice has no icon, so nothing to step past.
      {
        plain: false,
        size: "xs",
        class:
          "sm:has-[>svg]:[&>:not(svg):not([data-slot=inline-notice-text])+[data-slot=inline-notice-text]]:pl-5.5",
      },
      {
        plain: false,
        size: "sm",
        class:
          "sm:has-[>svg]:[&>:not(svg):not([data-slot=inline-notice-text])+[data-slot=inline-notice-text]]:pl-6",
      },
      {
        variant: "warning",
        plain: false,
        class:
          "border-[#EBCB8B] bg-[#FFFAEE] text-[#6A3E0E] dark:border-amber-500/30 dark:bg-amber-950/50 dark:text-amber-200 [&>svg]:text-[#A25E07] dark:[&>svg]:text-amber-400 **:data-[slot=inline-notice-text]:text-[#8A5A1C] dark:**:data-[slot=inline-notice-text]:text-amber-300",
      },
      {
        variant: "warning",
        plain: true,
        class:
          "text-muted-foreground [&>svg]:text-[#A25E07] dark:[&>svg]:text-amber-400 **:data-[slot=inline-notice-text]:text-muted-foreground",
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
  },
);

export function InlineNotice({
  className,
  size,
  variant,
  plain,
  mobileLayout,
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof inlineNoticeVariants>) {
  return (
    <div
      role="alert"
      data-slot="inline-notice"
      className={cn(
        inlineNoticeVariants({ size, variant, plain, mobileLayout }),
        className,
      )}
      {...props}
    />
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
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="inline-notice-text"
      className={cn("min-w-0 w-full flex-none sm:w-auto sm:flex-1", className)}
      {...props}
    />
  );
}

/**
 * A title over its explanation, for notices longer than a phrase. The strip
 * keeps icon and action centred beside it.
 */
export function InlineNoticeBody({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="inline-notice-body"
      className={cn("flex min-w-0 flex-1 flex-col gap-0.5", className)}
      {...props}
    />
  );
}
