import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import {
  Children,
  type ComponentProps,
  cloneElement,
  Fragment,
  isValidElement,
  type ReactNode,
} from "react";

import { cn } from "@/lib/utils/tailwind";

/**
 * `aria-disabled` renders the disabled *look* without the disabled *behaviour*:
 * the control keeps pointer events, so it can be its own tooltip trigger and
 * show a not-allowed cursor, and it stays focusable so keyboard users reach the
 * reason. Because it still hovers, every variant restates its resting
 * appearance under `aria-disabled:hover:` to cancel its own hover rule.
 */
const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 rounded-md text-sm font-medium transition-all disabled:pointer-events-none disabled:opacity-50 aria-disabled:opacity-50 aria-disabled:cursor-not-allowed [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 shrink-0 [&_svg]:shrink-0 outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px] aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive",
  {
    variants: {
      variant: {
        default:
          "bg-primary text-primary-foreground hover:bg-primary/90 aria-disabled:hover:bg-primary",
        destructive:
          "bg-destructive text-white hover:bg-destructive/90 focus-visible:ring-destructive/20 dark:focus-visible:ring-destructive/40 dark:bg-destructive/60 aria-disabled:hover:bg-destructive dark:aria-disabled:hover:bg-destructive/60",
        // A combobox trigger is a form field, so its edge takes the 3:1
        // `--input` boundary; a plain outline button is identified by its
        // label and keeps the soft decorative `--border`.
        // The field edge and the dark edge are as specific as the base
        // `aria-invalid` rule and come after it, so an invalid combobox
        // trigger restates its red edge here to keep it.
        outline:
          "border bg-background [&[role=combobox]]:border-input [&[role=combobox]]:aria-invalid:border-destructive dark:aria-invalid:border-destructive hover:bg-accent hover:text-accent-foreground dark:bg-input/30 dark:border-input dark:hover:bg-input/50 aria-disabled:hover:bg-background aria-disabled:hover:text-inherit dark:aria-disabled:hover:bg-input/30",
        "outline-transparent":
          "border bg-transparent hover:bg-accent/50 hover:text-accent-foreground aria-disabled:hover:bg-transparent aria-disabled:hover:text-inherit",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-secondary/80 aria-disabled:hover:bg-secondary",
        ghost:
          "hover:bg-accent hover:text-accent-foreground dark:hover:bg-accent/50 aria-disabled:hover:bg-transparent aria-disabled:hover:text-inherit dark:aria-disabled:hover:bg-transparent",
        link: "text-primary underline-offset-4 hover:underline aria-disabled:hover:no-underline",
      },
      // Pick the size by where the button sits, never by className overrides:
      // - `sm` / `icon-sm` (32px): the app's standard action size — page and
      //   detail headers, card and section actions, toolbars, filter bars,
      //   empty states, table row actions, pagination.
      // - `default` / `icon` (36px): dialog and sheet footers, and buttons
      //   sharing a row with form inputs (which are 36px tall).
      // - `xs` / `icon-xs` (28px): dense controls inside content — table cells,
      //   list items, chat messages, code blocks, notices.
      // `lg` / `icon-lg` are for rare standalone hero actions (auth, wizards).
      size: {
        default:
          "h-9 px-4 py-2 has-[>svg]:gap-1.5 has-[>svg:first-child]:pl-3 has-[>svg:last-child,>svg+.sr-only:last-child]:pr-3",
        sm: "h-8 rounded-md gap-1.5 px-3 has-[>svg]:gap-1.25 has-[>svg:first-child]:pl-2.25 has-[>svg:last-child,>svg+.sr-only:last-child]:pr-2.25",
        xs: "h-7 rounded-md gap-1 px-2 text-xs has-[>svg:first-child]:pl-1.5 has-[>svg:last-child,>svg+.sr-only:last-child]:pr-1.5",
        lg: "h-10 rounded-md px-6 has-[>svg:first-child]:pl-4.5 has-[>svg:last-child,>svg+.sr-only:last-child]:pr-4.5",
        icon: "size-9",
        "icon-sm": "size-8",
        "icon-xs": "size-7",
        "icon-lg": "size-10",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

/**
 * Wraps bare string/number runs in a `<span data-slot="button-label">` so CSS
 * `text-box: trim-both cap alphabetic` (`precise-text-alignment`) applies
 * directly to the text box rather than failing to inherit into anonymous inline
 * flex items alongside SVG icons.
 */
function wrapTextRuns(children: ReactNode): ReactNode {
  const flat: ReactNode[] = [];
  const pushNodes = (nodes: ReactNode) => {
    Children.forEach(nodes, (child) => {
      if (
        isValidElement<{ children?: ReactNode }>(child) &&
        child.type === Fragment
      ) {
        pushNodes(child.props.children);
      } else {
        flat.push(child);
      }
    });
  };
  pushNodes(children);

  const hasRawText = flat.some(
    (node) =>
      (typeof node === "string" && node.trim().length > 0) ||
      typeof node === "number",
  );
  if (!hasRawText) return children;

  const result: ReactNode[] = [];
  let textBuffer: Array<string | number> = [];
  const flush = () => {
    if (textBuffer.length === 0) return;
    const text = textBuffer.join("");
    textBuffer = [];
    if (text.trim().length > 0) {
      result.push(
        <span key={`label-${result.length}`} data-slot="button-label">
          {text}
        </span>,
      );
    }
  };

  for (const node of flat) {
    if (typeof node === "string" || typeof node === "number") {
      textBuffer.push(node);
    } else {
      flush();
      result.push(node);
    }
  }
  flush();
  return result;
}

function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  children,
  ...props
}: ButtonProps) {
  const Comp = asChild ? Slot : "button";
  const resolvedChildren = asChild
    ? isValidElement<{ children?: ReactNode }>(children) &&
      children.props.children !== undefined
      ? (() => {
          const inner = wrapTextRuns(children.props.children);
          return inner === children.props.children
            ? children
            : cloneElement(children, undefined, inner);
        })()
      : children
    : wrapTextRuns(children);

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    >
      {resolvedChildren}
    </Comp>
  );
}

type ButtonProps = ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
  };

export { Button, buttonVariants, type ButtonProps };
