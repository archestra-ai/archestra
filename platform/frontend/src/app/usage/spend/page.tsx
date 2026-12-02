import { ClientRedirect } from "@/components/client-redirect";

/** LLM Spend's earlier address; it is the Usage page now. */
export default function SpendRedirect() {
  return <ClientRedirect to="/usage" keepQuery />;
}
