"use client";

import { AlertTriangle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { WithPermissions } from "@/components/roles/with-permissions";
import {
  SettingsSaveBar,
  SettingsSectionStack,
} from "@/components/settings/settings-block";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Switch } from "@/components/ui/switch";
import { useAppName } from "@/lib/hooks/use-app-name";
import {
  useOrganization,
  useUpdateSecuritySettings,
} from "@/lib/organization.query";
import {
  FILE_STORAGE_DATABASE,
  FileStorageSection,
} from "./_parts/file-storage-section";

/**
 * Files across the organization: whether people can upload them in chat, and
 * where uploaded, knowledge base and room files are stored.
 */
export default function FileSettingsPage() {
  const appName = useAppName();
  const { data: organization } = useOrganization();
  const updateMutation = useUpdateSecuritySettings(
    "File settings updated",
    "Failed to update file settings",
  );

  const savedUploads = organization?.allowChatFileUploads ?? true;
  const savedStorage =
    organization?.fileStorageBlobProviderId ?? FILE_STORAGE_DATABASE;

  const [uploads, setUploads] = useState(savedUploads);
  const [storage, setStorage] = useState(savedStorage);

  // Adopt what the server holds once the organization arrives, and again
  // after a save replaces it.
  const savedKey = `${savedUploads}:${savedStorage}`;
  const lastSavedKey = useRef(savedKey);
  useEffect(() => {
    if (lastSavedKey.current === savedKey) return;
    lastSavedKey.current = savedKey;
    setUploads(savedUploads);
    setStorage(savedStorage);
  }, [savedKey, savedUploads, savedStorage]);

  const hasChanges = uploads !== savedUploads || storage !== savedStorage;
  const isSaving = updateMutation.isPending;

  const handleSave = async () => {
    await updateMutation.mutateAsync({
      ...(uploads !== savedUploads ? { allowChatFileUploads: uploads } : {}),
      ...(storage !== savedStorage
        ? {
            fileStorageBlobProviderId:
              storage === FILE_STORAGE_DATABASE ? null : storage,
          }
        : {}),
    });
  };

  const handleCancel = () => {
    setUploads(savedUploads);
    setStorage(savedStorage);
  };

  return (
    <SettingsSectionStack>
      <section className="space-y-3" aria-labelledby="chat-file-uploads-title">
        <h2
          id="chat-file-uploads-title"
          className="text-sm font-medium leading-5"
        >
          Chat File Uploads
        </h2>
        <InlineNotice variant="warning">
          <AlertTriangle />
          <span className="font-medium">
            Uploads may contain sensitive information.
          </span>
          <InlineNoticeText>
            Files and extracted content may be sent to the chat's AI provider.
            Enable uploads only if your organization's data policies allow it.
          </InlineNoticeText>
        </InlineNotice>
        <div className="flex items-center justify-between gap-4">
          <p
            id="chat-file-uploads-description"
            className="text-sm leading-5 text-muted-foreground"
          >{`Allow users to upload files in the ${appName} chat UI.`}</p>
          <WithPermissions
            permissions={{ organizationSettings: ["update"] }}
            noPermissionHandle="tooltip"
          >
            {({ hasPermission }) => (
              <Switch
                aria-label="Chat File Uploads"
                aria-describedby="chat-file-uploads-description"
                checked={uploads}
                onCheckedChange={setUploads}
                disabled={isSaving || !hasPermission}
              />
            )}
          </WithPermissions>
        </div>
      </section>
      <FileStorageSection
        value={storage}
        onValueChange={setStorage}
        disabled={isSaving}
      />
      <SettingsSaveBar
        hasChanges={hasChanges}
        isSaving={isSaving}
        permissions={{ organizationSettings: ["update"] }}
        onSave={handleSave}
        onCancel={handleCancel}
      />
    </SettingsSectionStack>
  );
}
