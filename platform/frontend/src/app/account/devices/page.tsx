import { ClientRedirect } from "@/components/client-redirect";

/**
 * The devices moved to the Connect page, with the rest of what the app does
 * on a computer. This address stays for the links that an installed app
 * still opens.
 */
export default function AccountDevicesPageRedirect() {
  return <ClientRedirect to="/connection" />;
}
