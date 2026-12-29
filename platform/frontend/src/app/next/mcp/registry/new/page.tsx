"use client";

import { NewMcpServerBody } from "@/app/mcp/registry/new/page.client";
import {
  PAGE_COLUMN_CLASS,
  PageBar,
  PageTitle,
} from "@/components/kit/page-header";
import { cn } from "@/lib/utils/tailwind";
import { REGISTRY_HREF } from "../_parts/registry-links";

/**
 * The old sections inside are laid out for the old pages' 1024px column, so
 * this page keeps that width until they are redesigned.
 */
const WIDE_COLUMN_CLASS = cn(PAGE_COLUMN_CLASS, "max-w-[66rem]");

/**
 * /next: add an MCP server. Where it comes from (scratch or the online
 * catalog), then its configuration: the old form inside the kit's frame
 * until it is redesigned. Saving opens the new server's connection test.
 */
export default function NextNewMcpServerPage() {
  return (
    <>
      <PageBar back={{ label: "MCP Registry", href: REGISTRY_HREF }} />
      <div className={cn(WIDE_COLUMN_CLASS, "pt-8 pb-16")}>
        <PageTitle title="New MCP server" />
        <div className="pt-12">
          <NewMcpServerBody basePath={REGISTRY_HREF} />
        </div>
      </div>
    </>
  );
}
