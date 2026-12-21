import { ClientRedirect } from "@/components/client-redirect";

/** Importing starts on the New page, with the import dialog open. */
export default function NextImportPluginRedirect() {
  return <ClientRedirect to="/next/plugins/new?source=marketplace" />;
}
