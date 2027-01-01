"use client";

import { useMemo } from "react";
import { NewMcpServerBody } from "@/app/mcp/registry/new/page.client";
import { useMyAi } from "@/app/my-ai/_parts/my-ai.query";
import { listBackLink } from "@/app/next/_parts/my-list";
import {
  PAGE_COLUMN_CLASS,
  PageBar,
  PageTitle,
} from "@/components/kit/page-header";
import { useSearchParams } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import { deviceServerToFormValues } from "../_parts/device-server-form";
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
  const searchParams = useSearchParams();
  const source = searchParams.get("source");
  const deviceId = searchParams.get("device");
  const myAi = useMyAi({ enabled: !!deviceId });
  // One object for the form: a new one would reset what was typed.
  const deviceValues = useMemo(() => {
    const server = myAi.data?.servers.find(({ id }) => id === deviceId);
    return server && deviceServerToFormValues(server);
  }, [myAi.data, deviceId]);
  return (
    <>
      <PageBar back={listBackLink("mcp")} />
      <div className={cn(WIDE_COLUMN_CLASS, "pt-8 pb-16")}>
        <PageTitle title="New MCP server" />
        <div className="pt-8">
          {deviceId && myAi.isPending ? null : (
            <NewMcpServerBody
              // Each way in starts afresh.
              key={searchParams.toString()}
              basePath={REGISTRY_HREF}
              source={
                source === "catalog"
                  ? "catalog"
                  : source === "custom" || deviceId
                    ? "custom"
                    : undefined
              }
              initialValues={deviceValues}
            />
          )}
        </div>
      </div>
    </>
  );
}
