"use client";

import * as RadioGroupPrimitive from "@radix-ui/react-radio-group";
import { CheckIcon } from "lucide-react";
import type * as React from "react";

import { PlainButton } from "@/components/kit/button";
import Link from "@/components/link";
import { cn } from "@/lib/utils/tailwind";

const CARD_CLASS =
  "flex min-w-0 items-start gap-3 rounded-lg border bg-card p-4 text-left text-sm transition-colors outline-none hover:bg-muted/50 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 [&_svg:not([class*='size-'])]:size-4";

function CardBody({
  icon,
  title,
  description,
  meta,
}: {
  icon?: React.ReactNode;
  title: React.ReactNode;
  description?: React.ReactNode;
  meta?: React.ReactNode;
}) {
  return (
    <>
      {icon && (
        <span
          aria-hidden
          className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-foreground/70"
        >
          {icon}
        </span>
      )}
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="font-medium text-strong">{title}</span>
        {description && (
          <span className="text-muted-foreground">{description}</span>
        )}
        {meta && <span className="text-xs text-muted-foreground">{meta}</span>}
      </span>
    </>
  );
}

/**
 * A big choice that starts something: "Git repository" or "Blank template"
 * on a New page. An icon tile, a title and one line; the whole card is the
 * button, or a link with `href`. Put several in a `ChoiceGrid`.
 */
function ChoiceCard({
  icon,
  title,
  description,
  href,
  onClick,
  disabled,
  className,
}: {
  icon?: React.ReactNode;
  title: React.ReactNode;
  description?: React.ReactNode;
  href?: string;
  onClick?: () => void;
  disabled?: boolean;
  className?: string;
}) {
  const body = <CardBody icon={icon} title={title} description={description} />;
  if (href && !disabled) {
    return (
      <Link
        href={href}
        data-kit
        data-slot="choice-card"
        className={cn(CARD_CLASS, className)}
      >
        {body}
      </Link>
    );
  }
  return (
    <PlainButton
      data-kit
      data-slot="choice-card"
      disabled={disabled}
      onClick={onClick}
      className={cn(CARD_CLASS, className)}
    >
      {body}
    </PlainButton>
  );
}

/** Lays choice cards side by side, wrapping to one column when narrow. */
function ChoiceGrid({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-kit
      data-slot="choice-grid"
      className={cn(
        "grid grid-cols-[repeat(auto-fit,minmax(min(100%,240px),1fr))] gap-4",
        className,
      )}
      {...props}
    />
  );
}

type ChoiceOption<T extends string> = {
  value: T;
  title: string;
  description?: React.ReactNode;
  icon?: React.ReactNode;
  /** A muted third line, such as a count ("12 tools"). */
  meta?: React.ReactNode;
  disabled?: boolean;
};

type ChoiceCardsProps<T extends string> = {
  options: ChoiceOption<T>[];
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
} & (
  | {
      multiple?: false;
      value: T | undefined;
      onValueChange: (value: T) => void;
    }
  | {
      /** Any number of the choices (the APIs a client reaches): checkboxes. */
      multiple: true;
      value: T[];
      onValueChange: (value: T[]) => void;
    }
);

/**
 * One of a few choices that each need a sentence to explain: All or Manual
 * access, an auth method. Cards side by side (one column when narrow), with
 * radio semantics: arrows move, the choice takes effect at once. The chosen
 * card has the selected border. For short labels use a `SegmentedControl`.
 * `multiple` lets any number be chosen: each card is a checkbox, with a box
 * in its corner so it reads as one.
 */
function ChoiceCards<T extends string>(props: ChoiceCardsProps<T>) {
  const {
    options,
    disabled,
    className,
    "aria-label": ariaLabel,
    "aria-labelledby": ariaLabelledBy,
  } = props;
  const gridClass = cn(
    "grid grid-cols-[repeat(auto-fit,minmax(min(100%,200px),1fr))] gap-2",
    className,
  );
  const checkedClass =
    "data-[state=checked]:border-selected data-[state=checked]:bg-card data-[state=checked]:ring-1 data-[state=checked]:ring-selected";
  if (props.multiple) {
    const chosen = props.value;
    return (
      <fieldset
        data-kit
        data-slot="choice-cards"
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        className={cn(gridClass, "m-0 min-w-0 border-0 p-0")}
      >
        {options.map((option) => {
          const checked = chosen.includes(option.value);
          return (
            <PlainButton
              key={option.value}
              role="checkbox"
              aria-checked={checked}
              data-state={checked ? "checked" : "unchecked"}
              disabled={disabled || option.disabled}
              onClick={() =>
                props.onValueChange(
                  checked
                    ? chosen.filter((value) => value !== option.value)
                    : [...chosen, option.value],
                )
              }
              className={cn(CARD_CLASS, checkedClass)}
            >
              <CardBody
                icon={option.icon}
                title={option.title}
                description={option.description}
                meta={option.meta}
              />
              <span
                aria-hidden
                className={cn(
                  "flex size-4 shrink-0 items-center justify-center rounded-[4px] border",
                  checked
                    ? "border-selected bg-selected text-selected-foreground"
                    : "border-input",
                )}
              >
                {checked && <CheckIcon className="size-3.5" />}
              </span>
            </PlainButton>
          );
        })}
      </fieldset>
    );
  }
  const { value, onValueChange } = props;
  return (
    <RadioGroupPrimitive.Root
      data-kit
      data-slot="choice-cards"
      value={value}
      onValueChange={(next) => onValueChange(next as T)}
      disabled={disabled}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      className={gridClass}
    >
      {options.map((option) => (
        <RadioGroupPrimitive.Item
          key={option.value}
          value={option.value}
          disabled={option.disabled}
          className={cn(CARD_CLASS, checkedClass)}
        >
          <CardBody
            icon={option.icon}
            title={option.title}
            description={option.description}
            meta={option.meta}
          />
        </RadioGroupPrimitive.Item>
      ))}
    </RadioGroupPrimitive.Root>
  );
}

export { ChoiceCard, ChoiceCards, ChoiceGrid, type ChoiceOption };
