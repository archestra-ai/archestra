"use client";

import { ChevronDown, Plus } from "lucide-react";
import { Button } from "@/components/kit/button";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "@/components/kit/menu";
import Link from "@/components/link";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useOrganization } from "@/lib/organization.query";
import { newServerHref } from "./registry-links";

/**
 * Two ways to bring a server into the company's registry, for those who may:
 * from the public catalog, unless the organization turned it off, or by its
 * address or command.
 */
export function NewServerButton() {
  const { data: canCreate } = useHasPermissions({ mcpRegistry: ["create"] });
  const { data: organization } = useOrganization();
  if (!canCreate) return null;
  if (!organization?.onlineMcpCatalogEnabled) {
    return (
      <Button variant="primary" asChild>
        <Link href={newServerHref("custom")}>
          <Plus />
          <span>New MCP server</span>
        </Link>
      </Button>
    );
  }
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button variant="primary" type="button">
          <span>New MCP server</span>
          <ChevronDown />
        </Button>
      </MenuTrigger>
      <MenuContent align="end">
        <MenuItem asChild>
          <Link href={newServerHref("custom")}>Start from scratch</Link>
        </MenuItem>
        <MenuItem asChild>
          <Link href={newServerHref("catalog")}>
            Select from online catalog
          </Link>
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}
