import { ClientRedirect } from "@/components/client-redirect";

/** Spend moved under Usage; earlier links and bookmarks still open it. */
export default function LegacyCostsPage() {
  return <ClientRedirect to="/usage" keepQuery />;
}
