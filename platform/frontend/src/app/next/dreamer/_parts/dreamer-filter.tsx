"use client";

import { ChevronDown } from "lucide-react";
import { useId } from "react";
import { Button } from "@/components/kit/button";
import { Field } from "@/components/kit/field";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/kit/popover";
import { Select, type SelectOption } from "@/components/kit/select";
import { Truncate } from "@/components/kit/truncate";

/**
 * The dashboard's one filter beside the run: whose items to show and, on
 * the proposals, which type of change. The button names what is picked
 * ("Mine, New skill"), or "All proposals" with nothing picked.
 */
export function DreamerFilter({
  noun,
  owner,
  type,
}: {
  /** What the list holds, for the button with nothing picked: "proposals". */
  noun: string;
  owner: Choice;
  /** The proposals' type of change; left out on the other lists. */
  type?: Choice;
}) {
  const picked = [owner, type]
    .filter((choice): choice is Choice => !!choice && choice.value !== ALL)
    .map(
      (choice) =>
        choice.options.find((option) => option.value === choice.value)?.label,
    )
    .filter(Boolean);
  const id = useId();
  const name = picked.length > 0 ? picked.join(", ") : `All ${noun}`;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="secondary"
          aria-label={`Filter: ${name}`}
          className="max-w-40 sm:max-w-64"
        >
          <Truncate>{name}</Truncate>
          <ChevronDown aria-hidden className="text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label="Filter"
        className="flex w-72 max-w-[calc(100vw-2rem)] flex-col gap-4"
      >
        <Field label="Whose" id={`${id}-owner`}>
          <Select
            id={`${id}-owner`}
            value={owner.value}
            onValueChange={owner.onChange}
            options={owner.options}
            searchPlaceholder="Search people…"
          />
        </Field>
        {type && (
          <Field label="Type" id={`${id}-type`}>
            <Select
              id={`${id}-type`}
              value={type.value}
              onValueChange={type.onChange}
              options={type.options}
            />
          </Field>
        )}
      </PopoverContent>
    </Popover>
  );
}

/** The value every select starts on, which the URL leaves out. */
const ALL = "all";

type Choice = {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
};
