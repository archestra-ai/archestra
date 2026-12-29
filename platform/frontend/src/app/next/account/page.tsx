"use client";

import { useEffect, useRef, useState } from "react";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { SaveBar } from "@/components/kit/save-bar";
import { SectionStack } from "@/components/kit/section";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import { useUpdateAccountNameMutation } from "@/lib/auth/account.query";
import { useSession } from "@/lib/auth/auth.query";
import dynamic from "@/lib/dynamic";
import { useRouter } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import { AccessSection } from "./_parts/access-section";
import {
  ACCOUNT_CREDENTIALS_HREF,
  ACCOUNT_TITLE,
  useAccountPageTabs,
} from "./_parts/account-tabs";
import { ProfileSection } from "./_parts/profile-section";
import { SecuritySection } from "./_parts/security-section";

const DelegationsSection = dynamic(() =>
  // oxlint-disable-next-line no-restricted-imports -- dual-licensed at request time
  import("./_parts/delegations-section.ee").then((m) => ({
    default: m.DelegationsSection,
  })),
);

/**
 * Personal Settings' Overview: who you are, how you sign in, what you can
 * do, and the service accounts that ask to act as you. The name is the one
 * setting here; it is typed into in place and saved with the save bar.
 */
export default function NextAccountPage() {
  const router = useRouter();
  const tabs = useAccountPageTabs("overview");
  const { data: session, isPending } = useSession();
  const savedName = session?.user?.name ?? "";
  const updateName = useUpdateAccountNameMutation();
  // The typed name; null while it is the saved one.
  const [draft, setDraft] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const name = draft ?? savedName;
  const changes = draft !== null && draft.trim() !== savedName ? ["Name"] : [];
  const problem = name.trim() ? null : "Enter a name.";

  // Credentials used to be a section here at `#credentials`. Old links, and
  // GitHub sign-ins started before the move, still arrive there.
  useEffect(() => {
    const forward = () => {
      if (window.location.hash === "#credentials") {
        router.replace(`${ACCOUNT_CREDENTIALS_HREF}${window.location.search}`);
      }
    };
    forward();
    window.addEventListener("hashchange", forward);
    return () => window.removeEventListener("hashchange", forward);
  }, [router]);

  const discard = () => {
    setDraft(null);
    setTried(false);
  };
  const save = async () => {
    setTried(true);
    if (problem) {
      nameInput.current?.focus();
      return;
    }
    if (changes.length === 0) return;
    const saved = await updateName.mutateAsync(name.trim());
    if (saved) discard();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar title={ACCOUNT_TITLE} tabs={tabs} />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        <UnsavedPageGuard changes={changes} onSave={() => void save()} />
        <SectionStack>
          <ProfileSection
            pending={isPending}
            name={name}
            savedName={savedName}
            email={session?.user?.email ?? ""}
            image={session?.user?.image ?? null}
            error={tried ? problem : null}
            nameRef={nameInput}
            onNameChange={setDraft}
          />
          <SecuritySection />
          <AccessSection />
          <DelegationsSection />
        </SectionStack>
        <SaveBar
          changes={changes}
          problem={tried ? problem : null}
          saving={updateName.isPending}
          onDiscard={discard}
          onSave={() => void save()}
        />
      </div>
    </div>
  );
}
