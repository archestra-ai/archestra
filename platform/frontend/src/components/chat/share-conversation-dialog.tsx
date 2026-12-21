// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import { ShareLink } from "@/components/chat/share-link";
import { ResourcePermissionsDialog } from "@/components/kit/access/resource-permissions";
import { Notice } from "@/components/kit/notice";

export function ShareConversationDialog({
  conversationId,
  appIds = [],
  open,
  onOpenChange,
}: {
  conversationId: string;
  appIds?: string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <ResourcePermissionsDialog
      resource="conversation"
      scope={conversationId}
      title="Share chat"
      description="Share a read-only view of this chat. Only its owner can continue the conversation."
      open={open}
      onOpenChange={onOpenChange}
      lead={
        <ShareLink
          path={`/chat/${conversationId}`}
          label="Chat link"
          toastMessage="Chat link copied"
        />
      }
    >
      {appIds.length > 0 && (
        <Notice tone="info">
          Apps in this chat have their own permissions. Sharing the chat does
          not give access to those apps.
        </Notice>
      )}
    </ResourcePermissionsDialog>
  );
}
