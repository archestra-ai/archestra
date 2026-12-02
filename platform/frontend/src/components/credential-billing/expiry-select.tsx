"use client";

import { CalendarIcon, ChevronDown } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { DateTimeCalendar } from "@/components/ui/date-time-calendar";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";

/** Presets and a custom date share one control, without moving the form. */
export function ExpirySelect({
  id,
  value,
  onChange,
  disabledDate,
}: {
  id?: string;
  value: Date | null;
  onChange: (value: Date | null) => void;
  disabledDate?: (date: Date) => boolean;
}) {
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState(false);
  const preset =
    value && !custom
      ? EXPIRY_PRESETS.find(
          (p) =>
            Math.abs(value.getTime() - Date.now() - p.days * DAY_MS) <
            DAY_MS / 2,
        )
      : undefined;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          id={id}
          type="button"
          variant="outline"
          className="w-full min-w-0 justify-between font-normal"
          aria-label="Expires"
        >
          <span className="flex min-w-0 items-center gap-2">
            <CalendarIcon className="size-4 shrink-0 text-muted-foreground" />
            {/* A preset's name never shrinks; the date beside it gives way. */}
            <span className={preset ? "shrink-0" : "truncate"}>
              {!value
                ? "Never"
                : preset
                  ? `${preset.days} days`
                  : formatExpiry(value)}
            </span>
            {preset && value && (
              <span className="truncate text-muted-foreground">
                · {formatExpiryDate(value)}
              </span>
            )}
          </span>
          <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-auto p-0">
        <div className="flex items-center gap-1 border-b p-2">
          {EXPIRY_PRESETS.map((p) => (
            <Button
              key={p.days}
              type="button"
              size="xs"
              variant={preset?.days === p.days ? "secondary" : "ghost"}
              onClick={() => {
                setCustom(false);
                onChange(new Date(Date.now() + p.days * DAY_MS));
                setOpen(false);
              }}
            >
              <span>{p.days} days</span>
            </Button>
          ))}
          <Button
            type="button"
            size="xs"
            variant={!value ? "secondary" : "ghost"}
            onClick={() => {
              setCustom(false);
              onChange(null);
              setOpen(false);
            }}
          >
            <span>Never</span>
          </Button>
        </div>
        <DateTimeCalendar
          day={value ?? undefined}
          time={value ? [value.getHours(), value.getMinutes()] : nextFullHour()}
          disabledDate={
            disabledDate ??
            ((date) => date < new Date(new Date().toDateString()))
          }
          onChange={(date) => {
            setCustom(true);
            onChange(date);
          }}
          onDone={() => setOpen(false)}
        />
      </PopoverContent>
    </Popover>
  );
}

/**
 * The time a first picked day starts with: the next full hour, so picking
 * today is still ahead. In the last hour of the day that is the day's end.
 */
function nextFullHour(): [number, number] {
  const hour = new Date().getHours();
  return hour < 23 ? [hour + 1, 0] : [23, 59];
}

/**
 * A chosen expiry as text. A screen that names the same expiry outside the
 * picker (a list row, a summary line) uses this too, so one moment is not
 * written two ways on one page.
 */
export function formatExpiry(value: Date, locale?: string): string {
  const date = formatExpiryDate(value, locale);
  const time = value.toLocaleTimeString(locale, {
    hour: "2-digit",
    minute: "2-digit",
  });
  return `${date} · ${time}`;
}

/** The day part of {@link formatExpiry}, for where the time is noise. */
function formatExpiryDate(value: Date, locale?: string): string {
  return value.toLocaleDateString(locale, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

const DAY_MS = 24 * 60 * 60 * 1000;
const EXPIRY_PRESETS = [{ days: 7 }, { days: 30 }, { days: 90 }] as const;
