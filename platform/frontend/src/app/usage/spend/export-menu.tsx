"use client";

import { ChevronDown, Download, FileJson, FileSpreadsheet } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/** The Export menu above a usage table: CSV, JSON or Parquet. */
export function ExportMenu({
  disabled,
  className,
  variant = "ghost",
  size = "xs",
  onCsv,
  onJson,
  onParquet,
}: {
  disabled?: boolean;
  className?: string;
  /** In a filter bar, pass `outline` and `sm` to match the filters' height. */
  variant?: "ghost" | "outline";
  size?: "xs" | "sm";
  onCsv: () => void;
  onJson: () => void;
  onParquet: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant={variant}
          size={size}
          className={className}
          disabled={disabled}
        >
          <Download />
          Export
          <ChevronDown />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={onCsv}>
          <FileSpreadsheet /> CSV
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onJson}>
          <FileJson /> JSON
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onParquet}>
          <Download /> Parquet
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
