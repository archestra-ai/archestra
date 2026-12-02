import { ClientRedirect } from "@/components/client-redirect";

/** Agent Usage's earlier address; Usage covers it by source and client. */
export default function AgentUsageRedirect() {
  return (
    <ClientRedirect to="/usage?timeframe=30d&metric=sessions&group=agent&split=person&chart=bars&view=summary&columns=split&sort=total&direction=desc&rows=15" />
  );
}
