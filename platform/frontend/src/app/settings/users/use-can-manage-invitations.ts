import { useHasPermissions } from "@/lib/auth/auth.query";
import { useDisableInvitations } from "@/lib/config/config.query";

export function useCanManageInvitations() {
  const disabled = useDisableInvitations();
  const { data: canInvite } = useHasPermissions({ invitation: ["create"] });
  return disabled === false && canInvite;
}
