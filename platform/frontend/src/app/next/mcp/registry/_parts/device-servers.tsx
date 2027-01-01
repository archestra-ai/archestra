"use client";

import { Laptop } from "lucide-react";
import { HarnessIcons } from "@/app/my-ai/_parts/harness-icons";
import { type MyAiServer, useMyAi } from "@/app/my-ai/_parts/my-ai.query";
import { harnessesOf } from "@/app/my-ai/_parts/my-ai.utils";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { TableRowSelect, Td, Tr } from "@/components/kit/table";
import Link from "@/components/link";
import { AddControl } from "./add-control";
import { newDeviceServerHref, serverHref } from "./registry-links";
import type { AddProgress } from "./use-add-progress";

/**
 * The servers found in the coding tools on the reader's computer that are not
 * among their own here yet. Only the reader sees them.
 */
export function useDeviceServers(options: { enabled: boolean }): MyAiServer[] {
  const { data } = useMyAi({ enabled: options.enabled });
  return options.enabled
    ? (data?.servers ?? []).filter((server) => !server.registry?.inList)
    : [];
}

export function DeviceServerRow({
  server,
  progress,
  refusal,
  canCreate,
  statusClassName,
  toolsClassName,
  onAdd,
}: {
  server: MyAiServer;
  progress: AddProgress;
  refusal?: string;
  /** May bring a server into the registry that isn't there yet. */
  canCreate: boolean;
  statusClassName: string;
  toolsClassName: string;
  /** Installs the registry's own entry for it. */
  onAdd: (catalogId: string) => void;
}) {
  const { registry } = server;
  return (
    <Tr>
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <TableRowSelect
            icon={<Laptop />}
            label={server.name}
            checked={false}
            anySelected={false}
          />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <span className="truncate font-medium" title={server.name}>
                {server.name}
              </span>
              <HarnessIcons ids={harnessesOf(server.sources)} />
            </div>
            <div className="truncate text-xs text-muted-foreground @xl:hidden">
              {DEVICE_STATUS}
            </div>
          </div>
        </div>
      </Td>
      <Td className={statusClassName}>
        {progress === "failed" ? (
          <Chip dot tone="destructive">
            Couldn't install
          </Chip>
        ) : (
          <Chip>{DEVICE_STATUS}</Chip>
        )}
      </Td>
      <Td className={toolsClassName} />
      <Td>
        {registry ? (
          <AddControl
            name={server.name}
            progress={progress}
            refusal={refusal}
            openHref={serverHref(registry.id)}
            onAdd={() => onAdd(registry.id)}
          />
        ) : canCreate ? (
          <div className="flex justify-end">
            <Button asChild>
              <Link
                href={newDeviceServerHref(server.id)}
                aria-label={`Add ${server.name}`}
              >
                Add
              </Link>
            </Button>
          </div>
        ) : null}
      </Td>
    </Tr>
  );
}

const DEVICE_STATUS = "Only on your device";
