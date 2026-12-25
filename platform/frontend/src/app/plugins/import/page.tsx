import { ClientRedirect } from "@/components/client-redirect";

export default function ImportPluginPage() {
  return <ClientRedirect to="/plugins/new?source=marketplace" />;
}
