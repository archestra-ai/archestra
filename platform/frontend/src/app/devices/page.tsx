import { ClientRedirect } from "@/components/client-redirect";

/**
 * The devices moved to Personal Settings. This address stays for the links
 * that an installed MCP bridge still opens.
 */
export default function DevicesPageRedirect() {
  return <ClientRedirect to="/account/devices" />;
}
