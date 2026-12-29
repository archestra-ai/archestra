import { ClientRedirect } from "@/components/client-redirect";

/**
 * The devices are on the Connect page. This address stays for the links
 * that an installed app still opens.
 */
export default function DevicesPageRedirect() {
  return <ClientRedirect to="/connection" />;
}
