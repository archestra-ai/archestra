"use client";

import * as MenuPrimitive from "@radix-ui/react-dropdown-menu";
import { CheckIcon } from "lucide-react";
import * as React from "react";

import { cn } from "@/lib/utils/tailwind";

/**
 * The kit's dropdown menu: a trigger (usually a kit `Button` via `asChild`),
 * then items, checkbox items, labels and separators. Rows are 32px; an item
 * with a description grows to fit its second line.
 *
 * The look is the app's current dropdown menu; the surface (border, shadow,
 * motion) changes here and nowhere else.
 */
function Menu(props: React.ComponentProps<typeof MenuPrimitive.Root>) {
  return <MenuPrimitive.Root data-kit data-slot="menu" {...props} />;
}

function MenuTrigger(
  props: React.ComponentProps<typeof MenuPrimitive.Trigger>,
) {
  return <MenuPrimitive.Trigger data-kit data-slot="menu-trigger" {...props} />;
}

function MenuContent({
  className,
  sideOffset = 4,
  ...props
}: React.ComponentProps<typeof MenuPrimitive.Content>) {
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Content
        data-kit
        data-slot="menu-content"
        sideOffset={sideOffset}
        className={cn(
          "z-50 max-h-(--radix-dropdown-menu-content-available-height) min-w-[8rem] origin-(--radix-dropdown-menu-content-transform-origin) overflow-x-hidden overflow-y-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-md data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95",
          className,
        )}
        {...props}
      />
    </MenuPrimitive.Portal>
  );
}

const itemClass =
  "relative flex min-h-8 cursor-pointer items-center gap-2 rounded-sm px-2 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground";

type MenuItemProps = Omit<
  React.ComponentProps<typeof MenuPrimitive.Item>,
  "children"
> & {
  /** Leading icon, muted unless the item is destructive. */
  icon?: React.ReactNode;
  /** Keyboard hint on the right, such as `⌘K`. */
  shortcut?: string;
  /** A second, muted line under the label. */
  description?: React.ReactNode;
  /** Red text and icon, for removals. */
  destructive?: boolean;
  /**
   * Why the action can't be taken here ("Built-in gateways can't be
   * deleted"). The item stays in the menu and reachable by keyboard, looks
   * disabled, does nothing when chosen, and shows the reason as its second
   * line, in place of `description`. Not for an `asChild` link, which
   * would still navigate.
   */
  reason?: string | null;
  /**
   * The label. With `asChild`, one element (a `Link`) that becomes the row;
   * the icon, description and shortcut go inside it.
   */
  children: React.ReactNode;
};

function MenuItem({
  className,
  icon,
  shortcut,
  description,
  destructive = false,
  reason,
  asChild = false,
  children,
  onSelect,
  ...props
}: MenuItemProps) {
  const refused = !!reason;
  const detail = refused ? reason : description;
  const withDescription = (text: React.ReactNode) =>
    detail ? (
      <span className="flex min-w-0 flex-col">
        <span>{text}</span>
        <span
          className={cn(
            "text-xs text-muted-foreground",
            // A reason is a sentence: it wraps rather than widen the menu.
            refused && "max-w-48 text-balance [overflow-wrap:anywhere]",
          )}
        >
          {detail}
        </span>
      </span>
    ) : (
      text
    );
  // A two-line row keeps its icon on the first line's 20px.
  const lead =
    icon && detail ? (
      <span className="flex h-5 items-center">{icon}</span>
    ) : (
      icon
    );
  return (
    <MenuPrimitive.Item
      data-kit
      data-slot="menu-item"
      data-variant={destructive ? "destructive" : "default"}
      data-refused={refused || undefined}
      aria-disabled={refused || undefined}
      asChild={asChild}
      onSelect={(event) => {
        if (refused) {
          event.preventDefault();
          return;
        }
        onSelect?.(event);
      }}
      className={cn(
        itemClass,
        detail && "items-start py-2",
        refused && "cursor-default text-muted-foreground",
        destructive &&
          !refused &&
          "text-destructive focus:bg-destructive/10 focus:text-destructive dark:focus:bg-destructive/20 [&_svg]:!text-destructive",
        className,
      )}
      {...props}
    >
      {asChild &&
      React.isValidElement<{ children?: React.ReactNode }>(children) ? (
        // The one child becomes the row, so the parts go inside it.
        React.cloneElement(
          children,
          undefined,
          lead,
          withDescription(children.props.children),
          shortcut && <Shortcut>{shortcut}</Shortcut>,
        )
      ) : (
        <>
          {lead}
          {withDescription(children)}
          {shortcut && <Shortcut>{shortcut}</Shortcut>}
        </>
      )}
    </MenuPrimitive.Item>
  );
}

function Shortcut({ children }: { children: string }) {
  return (
    <span
      data-kit
      data-slot="menu-shortcut"
      className="ml-auto text-xs tracking-widest text-muted-foreground"
    >
      {children}
    </span>
  );
}

/**
 * A toggle row with a check on the left. Selecting it closes the menu, as
 * Radix does; call `event.preventDefault()` in `onSelect` to keep it open.
 */
function MenuCheckboxItem({
  className,
  children,
  ...props
}: React.ComponentProps<typeof MenuPrimitive.CheckboxItem>) {
  return (
    <MenuPrimitive.CheckboxItem
      data-kit
      data-slot="menu-checkbox-item"
      className={cn(itemClass, "pl-8", className)}
      {...props}
    >
      <span className="pointer-events-none absolute left-2 flex size-4 items-center justify-center">
        <MenuPrimitive.ItemIndicator>
          <CheckIcon className="size-3.5 text-foreground" />
        </MenuPrimitive.ItemIndicator>
      </span>
      {children}
    </MenuPrimitive.CheckboxItem>
  );
}

/** A heading over a group of items. */
function MenuLabel({
  className,
  ...props
}: React.ComponentProps<typeof MenuPrimitive.Label>) {
  return (
    <MenuPrimitive.Label
      data-kit
      data-slot="menu-label"
      className={cn(
        "flex h-8 items-center px-2 text-sm font-medium",
        className,
      )}
      {...props}
    />
  );
}

function MenuSeparator({
  className,
  ...props
}: React.ComponentProps<typeof MenuPrimitive.Separator>) {
  return (
    <MenuPrimitive.Separator
      data-kit
      data-slot="menu-separator"
      className={cn("-mx-1 my-1 h-px bg-border", className)}
      {...props}
    />
  );
}

export {
  Menu,
  MenuCheckboxItem,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuTrigger,
};
